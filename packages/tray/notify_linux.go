package main

import (
	"strings"
	"sync"

	"github.com/godbus/dbus/v5"
)

const (
	notifyDest  = "org.freedesktop.Notifications"
	notifyPath  = "/org/freedesktop/Notifications"
	notifyIface = "org.freedesktop.Notifications"
)

const maxSummaryRunes = 120

// bodyEscaper escapes the body for servers with body-markup (Cinnamon, GNOME,
// KDE), "&" first. Only these three: Cinnamon re-escapes any other entity,
// such as the &#39; html.EscapeString writes for an apostrophe.
var bodyEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

func notifyBody(body string) string {
	return bodyEscaper.Replace(body)
}

// notifySummary shortens the summary. It is plain text by the specification
// and the servers escape it themselves, so it is not escaped here.
func notifySummary(summary string) string {
	r := []rune(summary)
	if len(r) > maxSummaryRunes {
		return string(append(r[:maxSummaryRunes-1], '…'))
	}
	return summary
}

// notifyService is what the notifier asks of the notification server: the
// D-Bus calls in the helper, a fake that records them in the tests.
type notifyService interface {
	// notify shows a new notification and returns the id the server gave it.
	notify(icon, summary, body string, hints map[string]dbus.Variant) (uint32, error)
	closeNotification(id uint32) error
}

type dbusService struct {
	obj dbus.BusObject
}

// The icon goes only as app_icon: the image-path hint would show it a second
// time, large, in the body. replaces_id is always 0, see lastShown.
func (s dbusService) notify(icon, summary, body string, hints map[string]dbus.Variant) (uint32, error) {
	var id uint32
	call := s.obj.Call(notifyIface+".Notify", 0, "Agent Sessions", uint32(0), icon, summary, body, []string{"default", "Open"}, hints, int32(-1))
	err := call.Store(&id)
	return id, err
}

func (s dbusService) closeNotification(id uint32) error {
	return s.obj.Call(notifyIface+".CloseNotification", 0, id).Err
}

// dbusNotifier shows desktop notifications through the session bus and
// passes on the click on one.
type dbusNotifier struct {
	conn    *dbus.Conn // nil in the tests
	service notifyService
	onClick func(click)
	mu      sync.Mutex
	pending map[uint32]click  // notification id -> its click
	last    lastShown[uint32] // session -> the id of its notification; has a lock of its own
}

func newNotifier(onClick func(click)) (notifier, error) {
	// A private connection: the shared one also feeds systray, whose
	// re-registration loop exits on any 2-element signal.
	conn, err := dbus.ConnectSessionBus()
	if err != nil {
		return nil, err
	}
	if err := conn.AddMatchSignal(dbus.WithMatchInterface(notifyIface), dbus.WithMatchMember("ActionInvoked")); err != nil {
		return nil, err
	}
	if err := conn.AddMatchSignal(dbus.WithMatchInterface(notifyIface), dbus.WithMatchMember("NotificationClosed")); err != nil {
		return nil, err
	}
	n := &dbusNotifier{conn: conn, service: dbusService{conn.Object(notifyDest, dbus.ObjectPath(notifyPath))}, onClick: onClick, pending: map[uint32]click{}}
	ch := make(chan *dbus.Signal, 16)
	conn.Signal(ch)
	go n.loop(ch)
	return n, nil
}

func (n *dbusNotifier) loop(ch chan *dbus.Signal) {
	for sig := range ch {
		n.signal(sig)
	}
}

// signal takes ActionInvoked, a click on a notification, or
// NotificationClosed: after either the notification is no longer shown.
func (n *dbusNotifier) signal(sig *dbus.Signal) {
	if len(sig.Body) < 1 {
		return
	}
	id, ok := sig.Body[0].(uint32)
	if !ok {
		return
	}
	n.mu.Lock()
	c, known := n.pending[id]
	delete(n.pending, id)
	n.mu.Unlock()
	n.last.drop(id)
	if known && sig.Name == notifyIface+".ActionInvoked" {
		n.onClick(c)
	}
}

// show displays a notification; a click on it is the default action. One
// still shown about the same session is closed first. Its NotificationClosed
// comes later and may find the new one recorded already, which it leaves.
func (n *dbusNotifier) show(nt notification, done func(error)) {
	hints := map[string]dbus.Variant{}
	if nt.entry != "" {
		hints["desktop-entry"] = dbus.MakeVariant(nt.entry)
	}
	if old, ok := n.last.of(nt.session); ok {
		logf("notification %q takes the place of notification %d about the same session", nt.title, old)
		// It may be gone already, which the server answers with an error.
		_ = n.service.closeNotification(old)
	}
	id, err := n.service.notify(nt.icon, notifySummary(nt.title), notifyBody(nt.body), hints)
	if err != nil {
		done(err)
		return
	}
	n.mu.Lock()
	n.pending[id] = nt.click
	n.mu.Unlock()
	n.last.set(nt.session, id)
	done(nil)
}

func (n *dbusNotifier) close() {
	_ = n.conn.Close()
}
