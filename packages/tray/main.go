package main

import (
	"bufio"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"syscall"
	"time"

	"fyne.io/systray"
)

const (
	idleExitDelay  = 5 * time.Second
	startupTimeout = 10 * time.Second
	maxLineBytes   = 1 << 20
	writeTimeout   = time.Second
)

// socketLock is kept for the process lifetime; closing it would drop the flock.
var socketLock *os.File

var errBusy = errors.New("another helper owns the socket")

func logf(format string, args ...any) {
	log.Printf(format, args...)
}

// checkPrivateDir refuses dir unless it is a real directory (not a symlink)
// owned by us that nobody else can enter: otherwise another user could
// replace the socket and feed the menu and notifications.
func checkPrivateDir(dir string) error {
	fi, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !fi.IsDir() || !ok || int(st.Uid) != os.Getuid() || fi.Mode().Perm()&0o077 != 0 {
		return fmt.Errorf("unsafe socket directory %s: it must be a directory owned by the current user with mode 0700", dir)
	}
	return nil
}

// privateDir creates dir when it is missing and checks that it is ours
// alone. The socket, its lock and the log all live in it.
func privateDir(dir string) error {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return checkPrivateDir(dir)
}

// listen takes the socket, removing a stale file; a socket that answers
// belongs to a running helper.
func listen(path string) (net.Listener, error) {
	if err := privateDir(filepath.Dir(path)); err != nil {
		return nil, err
	}
	// The lock is held for the helper's lifetime, so two helpers starting at
	// once cannot both remove and bind the socket.
	lock, err := os.OpenFile(path+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, errBusy
		}
		return nil, err
	}
	socketLock = lock
	if c, err := net.DialTimeout("unix", path, time.Second); err == nil {
		c.Close()
		return nil, errBusy
	}
	_ = os.Remove(path)
	ln, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	_ = os.Chmod(path, 0o600)
	return ln, nil
}

// window is the connection of one local VS Code window.
type window struct {
	conn    net.Conn
	id      int        // tells the windows apart in the log
	actions bool       // it said it takes Action lines; guarded by app.mu
	mu      sync.Mutex // one line at a time
}

func (w *window) send(line []byte) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	_ = w.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
	_, err := w.conn.Write(line)
	return err
}

type app struct {
	mu       sync.Mutex
	ready    bool
	scheme   string
	cli      string // VS Code CLI used to open URIs; empty means xdg-open
	sessions []Session
	clients  int
	lastID   int       // of the windows connected so far
	windows  []*window // those that take clicks, the one heard from last first
	idle     *time.Timer
	notify   notifier // nil when the system has no notification service
	openURI  func(cli, uri string)
	quit     func()     // ends the tray loop, and with it the helper
	renderMu sync.Mutex // serializes render: the menu rebuild is not atomic
}

// exit ends the helper and says why in the log.
func (a *app) exit(reason string) {
	logf("exiting: %s", reason)
	a.quit()
}

func (a *app) serve(ln net.Listener) {
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		a.mu.Lock()
		a.clients++
		a.lastID++
		w := &window{conn: c, id: a.lastID}
		clients := a.clients
		if a.idle != nil {
			a.idle.Stop()
			a.idle = nil
		}
		a.mu.Unlock()
		logf("window %d connected, %d in all", w.id, clients)
		go a.handle(w)
	}
}

func (a *app) handle(w *window) {
	c := w.conn
	defer func() {
		c.Close()
		a.mu.Lock()
		a.windows = slices.DeleteFunc(a.windows, func(x *window) bool { return x == w })
		a.clients--
		clients := a.clients
		if a.clients == 0 {
			a.idle = time.AfterFunc(idleExitDelay, func() { a.exit("no window is connected") })
		}
		a.mu.Unlock()
		logf("window %d disconnected, %d left", w.id, clients)
	}()
	// A window of an older extension does not know the line and logs it.
	if err := w.send(encodeHello(buildNumber(), buildCommit)); err != nil {
		logf("greeting window %d: %v", w.id, err)
	}
	sc := bufio.NewScanner(c)
	sc.Buffer(make([]byte, 64*1024), maxLineBytes)
	for sc.Scan() {
		m, err := decodeMessage(sc.Bytes())
		if err != nil {
			logf("ignoring line: %v", err)
			continue
		}
		a.heard(w, m)
		switch m.Type {
		case "state":
			a.setState(m.Scheme, m.Cli, m.Sessions)
		case "notify":
			a.showNotification(w, m)
		case "quit":
			// The connections are left to the exit of the process: a window
			// that waits for its socket to close before it starts the newer
			// helper then knows that the socket lock is free as well.
			a.exit(fmt.Sprintf("window %d brings a newer helper", w.id))
		}
	}
	if err := sc.Err(); err != nil {
		logf("window %d: %v", w.id, err)
	}
}

// heard puts w first among the windows that clicks go to, once its state
// said it takes them: a window still running an older extension would drop
// the line.
func (a *app) heard(w *window, m Message) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if m.Type == "state" && m.Actions {
		w.actions = true
	}
	if !w.actions || (len(a.windows) > 0 && a.windows[0] == w) {
		return
	}
	a.windows = append([]*window{w}, slices.DeleteFunc(a.windows, func(x *window) bool { return x == w })...)
}

// act hands a click to the window heard from last. Every connected window is
// a local one with the whole list, so it can open any session of this
// machine, handing it over to the window on its folder. The vscode:// URI
// is only the fallback when no window takes the line: VS Code gives it to
// the window focused last, and in a Remote window "This machine" is the
// remote host, which does not have the session.
func (a *app) act(act Action, uri string) {
	line := encodeAction(act)
	a.mu.Lock()
	windows := slices.Clone(a.windows)
	cli := a.cli
	a.mu.Unlock()
	for _, w := range windows {
		err := w.send(line)
		if err == nil {
			logf("click %q: handed to window %d", act.Type, w.id)
			return
		}
		logf("click %q: window %d did not take it: %v", act.Type, w.id, err)
	}
	logf("click %q: no window takes it, opening %s", act.Type, uri)
	a.openURI(cli, uri)
}

// storeState keeps the state; true when it differs from the previous one.
// Every window sends the full state after each of its refreshes, mostly
// unchanged, and a menu rebuild is visible in some panels.
func (a *app) storeState(scheme, cli string, sessions []Session) bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	if scheme == a.scheme && cli == a.cli && slices.Equal(sessions, a.sessions) {
		return false
	}
	a.scheme = scheme
	a.cli = cli
	a.sessions = sessions
	return true
}

func (a *app) setState(scheme, cli string, sessions []Session) {
	if !a.storeState(scheme, cli, sessions) {
		return
	}
	a.mu.Lock()
	ready := a.ready
	a.mu.Unlock()
	if ready {
		a.render()
	}
}

// showNotification shows what window w asked for and, when the request has
// an ID, tells w how it went: on a refusal the window shows its own message.
func (a *app) showNotification(w *window, m Message) {
	a.mu.Lock()
	scheme := a.scheme
	a.mu.Unlock()
	// A summary of several sessions has none; its click shows the view.
	c := click{Action: Action{Type: "show"}, URI: showURI(scheme)}
	var session *SessionRef
	if m.Session != nil {
		session = refOf(*m.Session)
		c = click{Action: Action{Type: "open", Session: session}, URI: sessionURI(scheme, *m.Session)}
	}
	done := func(err error) {
		if err != nil {
			logf("notification %q of window %d not shown: %v", m.Title, w.id, err)
		} else {
			logf("notification %q of window %d shown", m.Title, w.id)
		}
		// A window of an older extension sends no ID and waits for no answer.
		if m.ID == "" {
			return
		}
		if sendErr := w.send(encodeShown(m.ID, err)); sendErr != nil {
			logf("answering window %d: %v", w.id, sendErr)
		}
	}
	if a.notify == nil {
		done(errNoNotifier)
		return
	}
	a.notify.show(notification{title: m.Title, body: m.Body, icon: m.Icon, entry: desktopEntry(scheme), session: session, click: c}, done)
}

// render rebuilds the icon, tooltip and menu from the current state. Menu
// items are replaced wholesale; ResetMenu removes the old ones, which closes
// their ClickedCh and ends the goroutines waiting on it.
func (a *app) render() {
	a.renderMu.Lock()
	defer a.renderMu.Unlock()
	a.mu.Lock()
	scheme := a.scheme
	sessions := append([]Session(nil), a.sessions...)
	a.mu.Unlock()

	setTrayIcon(len(sessions))
	systray.SetTooltip(tooltip(len(sessions)))
	systray.ResetMenu()
	shown, more := menuSessions(sessions)
	for _, s := range shown {
		a.addSessionMenu(scheme, s)
	}
	if more > 0 {
		systray.AddMenuItem(moreLabel(more), "").Disable()
	}
	if len(sessions) > 0 {
		systray.AddSeparator()
		all := systray.AddMenuItem("Mark all as read", "Mark every waiting session read without opening it")
		uri := readAllURI(scheme)
		go func() {
			for range all.ClickedCh {
				a.act(Action{Type: "readAll"}, uri)
			}
		}()
		systray.AddSeparator()
	}
	about := systray.AddMenuItem("About", "Agent Sessions on the VS Code Marketplace")
	go func() {
		for range about.ClickedCh {
			openWeb(marketplaceURL)
		}
	}()
}

// addSessionMenu adds session s as a submenu: "Open" opens it in VS Code,
// "Mark as read" clears it without opening.
func (a *app) addSessionMenu(scheme string, s Session) {
	item := systray.AddMenuItem(menuLabel(s, menuMnemonics), s.Title)
	if icon := agentIcon(s.Agent); icon != nil {
		item.SetIcon(icon)
	}
	open := item.AddSubMenuItem("Open", "Open the session in VS Code")
	read := item.AddSubMenuItem("Mark as read", "Mark the session read without opening it")
	openURL, readURL := sessionURI(scheme, s), readURI(scheme, s)
	go func() {
		for range open.ClickedCh {
			a.act(Action{Type: "open", Session: refOf(s)}, openURL)
		}
	}()
	go func() {
		for range read.ClickedCh {
			a.act(Action{Type: "read", Session: refOf(s)}, readURL)
		}
	}()
}

func (a *app) onReady() {
	a.mu.Lock()
	a.ready = true
	a.mu.Unlock()
	a.render()
}

func main() {
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	socketFlag := flag.String("socket", "", "unix socket to listen on")
	_ = flag.CommandLine.Parse(launchArgs(os.Args[1:]))
	socketPath := *socketFlag
	if socketPath == "" {
		home, _ := os.UserHomeDir()
		socketPath = defaultSocketPath(runtime.GOOS, home)
	}
	if socketPath == "" {
		fmt.Fprintln(os.Stderr, "usage: agent-sessions-tray --socket PATH")
		os.Exit(2)
	}
	dir := filepath.Dir(socketPath)
	if err := privateDir(dir); err != nil {
		log.Fatal(err)
	}
	// The window that starts the helper drops its output, and macOS starts it
	// with none, so the log file is the only record of what went wrong.
	logPath := filepath.Join(dir, logName)
	logFile, err := openLog(logPath)
	if err == nil {
		// The file first: a write to a closed stderr would end the chain.
		log.SetOutput(io.MultiWriter(logFile, os.Stderr))
	} else {
		logf("no log file: %v", err)
	}
	ln, err := listen(socketPath)
	if errors.Is(err, errBusy) {
		logf("another helper owns %s, leaving it to that one", socketPath)
		os.Exit(0)
	}
	if err != nil {
		log.Fatal(err)
	}
	// Only now, as the owner of the socket: the helper that owns it writes
	// to the same file.
	if logFile != nil {
		if err := trimLog(logPath, maxLogBytes); err != nil {
			logf("trimming %s: %v", logPath, err)
		}
	}
	exe, _ := os.Executable()
	logf("%s", startupLine(osVersion(), exe, socketPath))
	for _, line := range platformLines() {
		logf("%s", line)
	}
	a := &app{scheme: "vscode", openURI: openURI, quit: systray.Quit}
	// On macOS this installs the delegate that takes the click on a
	// notification, which has to be there before the application loop
	// starts: the click that started the helper is delivered right then.
	if n, err := newNotifier(func(c click) { a.act(c.Action, c.URI) }); err == nil {
		a.notify = n
	} else {
		logf("notifications unavailable: %v", err)
	}
	// Nobody connected: the window that started us gave up.
	a.idle = time.AfterFunc(startupTimeout, func() { a.exit("no window connected") })
	go a.serve(ln)
	var cleanup sync.Once
	stop := func() {
		cleanup.Do(func() {
			ln.Close()
			_ = os.Remove(socketPath)
			if a.notify != nil {
				a.notify.close()
			}
		})
	}
	// The tray loop runs stop on Linux; on macOS it returns without.
	systray.Run(a.onReady, stop)
	stop()
}
