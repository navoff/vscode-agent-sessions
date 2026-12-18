package main

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/godbus/dbus/v5"
)

func TestNotifyBody(t *testing.T) {
	for in, want := range map[string]string{
		"box · /w":           "box · /w",
		"a & b":              "a &amp; b",
		"<b>bold</b>":        "&lt;b&gt;bold&lt;/b&gt;",
		"&lt; stays literal": "&amp;lt; stays literal",
		`don't "quote"`:      `don't "quote"`,
	} {
		if got := notifyBody(in); got != want {
			t.Errorf("notifyBody(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestNotifySummary(t *testing.T) {
	if got := notifySummary("Fix <b> & 'tests'"); got != "Fix <b> & 'tests'" {
		t.Fatalf("summary changed: %q", got)
	}
	got := []rune(notifySummary(strings.Repeat("x", 200)))
	if len(got) != maxSummaryRunes || got[len(got)-1] != '…' {
		t.Fatalf("long summary: %d runes, %q", len(got), string(got))
	}
	if s := strings.Repeat("y", maxSummaryRunes); notifySummary(s) != s {
		t.Fatal("summary at the limit shortened")
	}
}

// fakeService is a notification server that records what it is asked and
// numbers the notifications from 1.
type fakeService struct {
	calls     []string
	last      uint32
	notifyErr error
	closeErr  error
}

func (f *fakeService) notify(_, summary, _ string, _ map[string]dbus.Variant) (uint32, error) {
	f.calls = append(f.calls, "notify "+summary)
	if f.notifyErr != nil {
		return 0, f.notifyErr
	}
	f.last++
	return f.last, nil
}

func (f *fakeService) closeNotification(id uint32) error {
	f.calls = append(f.calls, fmt.Sprintf("close %d", id))
	return f.closeErr
}

// took checks the calls since the last check.
func (f *fakeService) took(t *testing.T, want ...string) {
	t.Helper()
	if !slices.Equal(f.calls, want) {
		t.Fatalf("calls %q, want %q", f.calls, want)
	}
	f.calls = nil
}

func testNotifier(onClick func(click)) (*dbusNotifier, *fakeService) {
	service := &fakeService{}
	return &dbusNotifier{service: service, onClick: onClick, pending: map[uint32]click{}}, service
}

func showOK(t *testing.T, n *dbusNotifier, nt notification) {
	t.Helper()
	answers := 0
	n.show(nt, func(err error) {
		answers++
		if err != nil {
			t.Fatalf("%q not shown: %v", nt.title, err)
		}
	})
	if answers != 1 {
		t.Fatalf("%q answered %d times", nt.title, answers)
	}
}

func closed(id uint32) *dbus.Signal {
	return &dbus.Signal{Name: notifyIface + ".NotificationClosed", Body: []interface{}{id, uint32(3)}}
}

func invoked(id uint32) *dbus.Signal {
	return &dbus.Signal{Name: notifyIface + ".ActionInvoked", Body: []interface{}{id, "default"}}
}

func TestANotificationTakesThePlaceOfTheOneAboutTheSameSession(t *testing.T) {
	n, service := testNotifier(func(click) {})
	a := &SessionRef{Machine: "local", Agent: "claude", ID: "a"}
	b := &SessionRef{Machine: "box", Agent: "claude", ID: "a"}
	showOK(t, n, notification{title: "a1", session: a})
	service.took(t, "notify a1")
	// Another session, same id on another machine: nothing to withdraw.
	showOK(t, n, notification{title: "b1", session: b})
	service.took(t, "notify b1")
	// The old one is closed first, the new one is a notification of its own.
	showOK(t, n, notification{title: "a2", session: a})
	service.took(t, "close 1", "notify a2")
	// The server reports the end of the old one after the new one is there.
	n.signal(closed(1))
	showOK(t, n, notification{title: "a3", session: a})
	service.took(t, "close 3", "notify a3")
	showOK(t, n, notification{title: "b2", session: b})
	service.took(t, "close 2", "notify b2")
}

func TestANotificationThatIsGoneIsNotClosedAgain(t *testing.T) {
	var clicks []click
	n, service := testNotifier(func(c click) { clicks = append(clicks, c) })
	a := &SessionRef{Machine: "local", Agent: "claude", ID: "a"}
	open := click{Action: Action{Type: "open", Session: a}, URI: "vscode://x/open"}
	// Dismissed by the user.
	showOK(t, n, notification{title: "a1", session: a, click: open})
	n.signal(closed(1))
	showOK(t, n, notification{title: "a2", session: a, click: open})
	service.took(t, "notify a1", "notify a2")
	// Clicked: the click is passed on once, and the notification is forgotten.
	n.signal(invoked(2))
	n.signal(closed(2))
	if len(clicks) != 1 || clicks[0].URI != open.URI {
		t.Fatalf("clicks %+v", clicks)
	}
	showOK(t, n, notification{title: "a3", session: a, click: open})
	service.took(t, "notify a3")
	if len(n.pending) != 1 {
		t.Fatalf("%d clicks kept, want that of the one notification shown", len(n.pending))
	}
}

func TestNotificationsAboutNoSessionStay(t *testing.T) {
	n, service := testNotifier(func(click) {})
	showOK(t, n, notification{title: "4 sessions need attention"})
	showOK(t, n, notification{title: "5 sessions need attention"})
	showOK(t, n, notification{title: "a1", session: &SessionRef{Machine: "local", Agent: "claude", ID: "a"}})
	showOK(t, n, notification{title: "test"})
	service.took(t, "notify 4 sessions need attention", "notify 5 sessions need attention", "notify a1", "notify test")
}

func TestAFailedCloseDoesNotStopTheNewNotification(t *testing.T) {
	n, service := testNotifier(func(click) {})
	a := &SessionRef{Machine: "local", Agent: "claude", ID: "a"}
	showOK(t, n, notification{title: "a1", session: a})
	service.closeErr = errors.New("no such notification")
	showOK(t, n, notification{title: "a2", session: a})
	service.took(t, "notify a1", "close 1", "notify a2")
}

func TestANotificationTheServerRefusesIsReported(t *testing.T) {
	n, service := testNotifier(func(click) {})
	a := &SessionRef{Machine: "local", Agent: "claude", ID: "a"}
	showOK(t, n, notification{title: "a1", session: a})
	service.notifyErr = errors.New("org.freedesktop.DBus.Error.ServiceUnknown")
	var got []error
	n.show(notification{title: "a2", session: a}, func(err error) { got = append(got, err) })
	if len(got) != 1 || got[0] != service.notifyErr {
		t.Fatalf("answers %v", got)
	}
	if len(n.pending) != 1 {
		t.Fatalf("%d clicks kept", len(n.pending))
	}
	// The next one goes on as ever.
	service.notifyErr = nil
	showOK(t, n, notification{title: "a3", session: a})
	service.took(t, "notify a1", "close 1", "notify a2", "close 1", "notify a3")
}
