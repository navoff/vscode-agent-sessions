package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestCheckPrivateDir(t *testing.T) {
	root := t.TempDir()
	private := filepath.Join(root, "private")
	if err := os.Mkdir(private, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := checkPrivateDir(private); err != nil {
		t.Fatalf("0700 dir refused: %v", err)
	}
	open := filepath.Join(root, "open")
	if err := os.Mkdir(open, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(open, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := checkPrivateDir(open); err == nil {
		t.Fatal("0755 dir accepted")
	}
	link := filepath.Join(root, "link")
	if err := os.Symlink(private, link); err != nil {
		t.Fatal(err)
	}
	if err := checkPrivateDir(link); err == nil {
		t.Fatal("symlink accepted")
	}
	file := filepath.Join(root, "file")
	if err := os.WriteFile(file, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := checkPrivateDir(file); err == nil {
		t.Fatal("file accepted")
	}
}

func TestListenRefusesSharedDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "agent-sessions")
	if err := os.Mkdir(dir, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o777); err != nil {
		t.Fatal(err)
	}
	if _, err := listen(filepath.Join(dir, "tray.sock")); err == nil {
		t.Fatal("listen accepted a world-writable directory")
	}
}

func TestStoreStateReportsChanges(t *testing.T) {
	a := &app{scheme: "vscode"}
	s := []Session{{Machine: "local", MachineName: "This machine", Agent: "claude", ID: "a", Title: "A"}}
	if a.storeState("vscode", "", nil) {
		t.Fatal("empty state over the initial one counts as a change")
	}
	if !a.storeState("vscode", "", s) {
		t.Fatal("new session not seen")
	}
	if a.storeState("vscode", "", append([]Session(nil), s...)) {
		t.Fatal("same sessions count as a change")
	}
	if !a.storeState("vscode-insiders", "", s) {
		t.Fatal("scheme change not seen")
	}
	if !a.storeState("vscode-insiders", "/usr/share/code/bin/code", s) {
		t.Fatal("cli change not seen")
	}
	changed := append([]Session(nil), s...)
	changed[0].Title = "B"
	if !a.storeState("vscode-insiders", "/usr/share/code/bin/code", changed) {
		t.Fatal("title change not seen")
	}
}

var takesActions = Message{Type: "state", Actions: true}

// pipeWindow is a connected window; the returned reader is the window's end.
func pipeWindow(t *testing.T) (*window, *bufio.Reader, net.Conn) {
	t.Helper()
	helperEnd, windowEnd := net.Pipe()
	t.Cleanup(func() { helperEnd.Close(); windowEnd.Close() })
	return &window{conn: helperEnd}, bufio.NewReader(windowEnd), windowEnd
}

func TestActGoesToTheWindowHeardFromLast(t *testing.T) {
	var opened []string
	a := &app{scheme: "vscode", openURI: func(_, uri string) { opened = append(opened, uri) }}
	first, firstR, _ := pipeWindow(t)
	second, secondR, _ := pipeWindow(t)
	old, oldR, _ := pipeWindow(t)
	a.heard(first, takesActions)
	a.heard(second, takesActions)
	a.heard(old, Message{Type: "state"})
	a.heard(first, Message{Type: "notify", Title: "A"})
	a.heard(old, Message{Type: "notify", Title: "A"})
	go a.act(Action{Type: "open", Session: &SessionRef{Machine: "local", Agent: "claude", ID: "a1"}}, "vscode://x/open")
	line, err := firstR.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if line != `{"type":"open","session":{"machine":"local","agent":"claude","id":"a1"}}`+"\n" {
		t.Fatalf("line = %q", line)
	}
	go a.act(Action{Type: "show"}, "vscode://x/show")
	if line, _ := firstR.ReadString('\n'); line != `{"type":"show"}`+"\n" {
		t.Fatalf("line = %q", line)
	}
	if secondR.Buffered() != 0 || oldR.Buffered() != 0 || len(opened) != 0 {
		t.Fatalf("another window or the URI used: buffered %d, %d, opened %v", secondR.Buffered(), oldR.Buffered(), opened)
	}
}

func TestActSkipsAGoneWindowAndFallsBackToTheURI(t *testing.T) {
	var opened []string
	a := &app{scheme: "vscode", cli: "/usr/bin/code", openURI: func(cli, uri string) { opened = append(opened, cli+" "+uri) }}
	alive, aliveR, _ := pipeWindow(t)
	gone, _, goneEnd := pipeWindow(t)
	goneEnd.Close()
	a.heard(alive, takesActions)
	a.heard(gone, takesActions)
	go a.act(Action{Type: "readAll"}, "vscode://x/read-all")
	if line, err := aliveR.ReadString('\n'); err != nil || line != `{"type":"readAll"}`+"\n" {
		t.Fatalf("line = %q, %v", line, err)
	}
	a.windows = []*window{gone}
	a.act(Action{Type: "readAll"}, "vscode://x/read-all")
	if len(opened) != 1 || opened[0] != "/usr/bin/code vscode://x/read-all" {
		t.Fatalf("opened = %v", opened)
	}
	a.windows = nil
	a.act(Action{Type: "show"}, "vscode://x/show")
	if len(opened) != 2 {
		t.Fatalf("opened = %v", opened)
	}
}

// fakeNotifier takes every notification and answers with err at once.
type fakeNotifier struct {
	shown []notification
	err   error
}

func (f *fakeNotifier) show(n notification, done func(error)) {
	f.shown = append(f.shown, n)
	done(f.err)
}

func (f *fakeNotifier) close() {}

// served is a window whose lines the helper reads, as serve starts it; quits
// counts the calls of app.quit.
func served(t *testing.T, a *app) (r *bufio.Reader, windowEnd net.Conn, quits *atomic.Int32) {
	t.Helper()
	quits = new(atomic.Int32)
	a.quit = func() { quits.Add(1) }
	a.clients++
	w, r, windowEnd := pipeWindow(t)
	w.id = 1
	go a.handle(w)
	return r, windowEnd, quits
}

func readLine[T any](t *testing.T, r *bufio.Reader) T {
	t.Helper()
	var v T
	line, err := r.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(line), &v); err != nil {
		t.Fatalf("%q: %v", line, err)
	}
	return v
}

func writeLine(t *testing.T, c net.Conn, line string) {
	t.Helper()
	if _, err := c.Write([]byte(line + "\n")); err != nil {
		t.Fatal(err)
	}
}

func TestWindowIsGreetedFirst(t *testing.T) {
	saved, savedCommit := buildStamp, buildCommit
	defer func() { buildStamp, buildCommit = saved, savedCommit }()
	buildStamp, buildCommit = "1766000000", "abc1234"
	r, _, _ := served(t, &app{scheme: "vscode"})
	if hello := readLine[Hello](t, r); hello != (Hello{Type: "hello", Build: 1766000000, Commit: "abc1234"}) {
		t.Fatalf("first line %+v", hello)
	}
}

func TestNotifyWithAnIDIsAnswered(t *testing.T) {
	n := &fakeNotifier{}
	a := &app{scheme: "vscode-insiders", notify: n}
	r, c, _ := served(t, a)
	readLine[Hello](t, r)
	writeLine(t, c, `{"type":"state","actions":true,"scheme":"vscode-insiders","sessions":[]}`)
	writeLine(t, c, `{"type":"notify","id":"1","title":"Fix tests","body":"This machine · /w","icon":"/x/claude.svg","session":{"machine":"local","agent":"claude","id":"a1"}}`)
	if got := readLine[Shown](t, r); got != (Shown{Type: "shown", ID: "1", OK: true}) {
		t.Fatalf("answer %+v", got)
	}
	if len(n.shown) != 1 {
		t.Fatalf("shown %d notifications", len(n.shown))
	}
	got := n.shown[0]
	if got.title != "Fix tests" || got.body != "This machine · /w" || got.icon != "/x/claude.svg" || got.entry != "code-insiders" {
		t.Fatalf("notification %+v", got)
	}
	wantURI := sessionURI("vscode-insiders", Session{Machine: "local", Agent: "claude", ID: "a1"})
	if got.click.Action.Type != "open" || *got.click.Action.Session != (SessionRef{Machine: "local", Agent: "claude", ID: "a1"}) || got.click.URI != wantURI {
		t.Fatalf("click %+v", got.click)
	}
	// The session it is about, for the next one about it to take its place.
	if got.session == nil || *got.session != (SessionRef{Machine: "local", Agent: "claude", ID: "a1"}) {
		t.Fatalf("session %+v", got.session)
	}

	// A summary has no session: its click shows the view.
	writeLine(t, c, `{"type":"notify","id":"2","title":"4 sessions need attention","body":""}`)
	readLine[Shown](t, r)
	if got := n.shown[1].click; got.Action.Type != "show" || got.Action.Session != nil || got.URI != showURI("vscode-insiders") {
		t.Fatalf("summary click %+v", got)
	}
	if n.shown[1].session != nil {
		t.Fatalf("summary is about session %+v", n.shown[1].session)
	}

	// A refusal of the system goes back in its own words.
	n.err = &notifyError{reasonDenied, "notifications are turned off"}
	writeLine(t, c, `{"type":"notify","id":"3","title":"Fix tests","body":""}`)
	if got := readLine[Shown](t, r); got != (Shown{Type: "shown", ID: "3", OK: false, Error: "notifications are turned off", Reason: reasonDenied}) {
		t.Fatalf("refusal %+v", got)
	}
	n.err = errors.New("org.freedesktop.DBus.Error.ServiceUnknown")
	writeLine(t, c, `{"type":"notify","id":"4","title":"Fix tests","body":""}`)
	if got := readLine[Shown](t, r); got.OK || got.Reason != reasonFailed || got.Error != "org.freedesktop.DBus.Error.ServiceUnknown" {
		t.Fatalf("failure %+v", got)
	}
}

// A window of an older extension sends no id and reads no answers.
func TestNotifyWithoutAnIDIsNotAnswered(t *testing.T) {
	n := &fakeNotifier{}
	r, c, _ := served(t, &app{scheme: "vscode", notify: n})
	readLine[Hello](t, r)
	writeLine(t, c, `{"type":"notify","title":"Old window","body":""}`)
	writeLine(t, c, `{"type":"notify","id":"next","title":"New window","body":""}`)
	if got := readLine[Shown](t, r); got.ID != "next" {
		t.Fatalf("answer %+v", got)
	}
	if len(n.shown) != 2 {
		t.Fatalf("shown %d notifications", len(n.shown))
	}
}

func TestNotifyWithoutAServiceIsRefused(t *testing.T) {
	r, c, _ := served(t, &app{scheme: "vscode"})
	readLine[Hello](t, r)
	writeLine(t, c, `{"type":"notify","id":"1","title":"Fix tests","body":""}`)
	if got := readLine[Shown](t, r); got.OK || got.Reason != reasonUnavailable || got.Error == "" {
		t.Fatalf("answer %+v", got)
	}
}

func TestQuitEndsTheHelperAndLeavesTheConnectionOpen(t *testing.T) {
	r, c, quits := served(t, &app{scheme: "vscode"})
	readLine[Hello](t, r)
	writeLine(t, c, `{"type":"bogus"}`)
	if quits.Load() != 0 {
		t.Fatal("quit on an unknown line")
	}
	writeLine(t, c, `{"type":"quit"}`)
	// The next line is taken only after the quit was handled.
	writeLine(t, c, `{"type":"state","sessions":[]}`)
	if quits.Load() != 1 {
		t.Fatalf("quit called %d times", quits.Load())
	}
	// The window tells the end of the helper by the socket closing, so the
	// helper must not close it before it is gone.
	_ = c.SetReadDeadline(time.Now().Add(50 * time.Millisecond))
	if _, err := r.ReadByte(); !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("connection closed or written to after quit: %v", err)
	}
}

func TestClickOfANotificationGoesThroughAct(t *testing.T) {
	var opened []string
	a := &app{scheme: "vscode", openURI: func(_, uri string) { opened = append(opened, uri) }}
	c := click{Action: Action{Type: "show"}, URI: showURI("vscode")}
	// No window: the URI, as after a click that started the helper on macOS.
	a.act(c.Action, c.URI)
	if len(opened) != 1 || opened[0] != "vscode://navoff.vscode-agent-sessions/show" {
		t.Fatalf("opened %v", opened)
	}
}
