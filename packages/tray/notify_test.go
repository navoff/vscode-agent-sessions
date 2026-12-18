package main

import (
	"errors"
	"sync"
	"testing"
	"time"
)

func TestClickRoundTrip(t *testing.T) {
	s := Session{Machine: "my box", MachineName: "Box", Agent: "claude", ID: "a&b", Title: "T"}
	open := click{Action: Action{Type: "open", Session: refOf(s)}, URI: sessionURI("vscode-insiders", s)}
	got, err := decodeClick(encodeClick(open))
	if err != nil {
		t.Fatal(err)
	}
	if got.Action.Type != "open" || *got.Action.Session != *open.Action.Session || got.URI != open.URI {
		t.Fatalf("open: %+v", got)
	}
	show := click{Action: Action{Type: "show"}, URI: showURI("vscode")}
	got, err = decodeClick(encodeClick(show))
	if err != nil || got.Action.Type != "show" || got.Action.Session != nil || got.URI != show.URI {
		t.Fatalf("show: %+v, %v", got, err)
	}
}

func TestEncodeClickFormat(t *testing.T) {
	// The format stays readable by later versions: a notification outlives the helper that posted it.
	got := encodeClick(click{Action: Action{Type: "open", Session: &SessionRef{Machine: "local", Agent: "codex", ID: "t1"}}, URI: "vscode://navoff.vscode-agent-sessions/open?s=x"})
	want := `{"action":{"type":"open","session":{"machine":"local","agent":"codex","id":"t1"}},"uri":"vscode://navoff.vscode-agent-sessions/open?s=x"}`
	if got != want {
		t.Fatalf("got %s", got)
	}
}

func TestDecodeClickRejects(t *testing.T) {
	for _, payload := range []string{
		"",
		"{",
		`{"action":{"type":"show"}}`,
		`{"action":{"type":"show"},"uri":"https://example.com/"}`,
		`{"action":{"type":"show"},"uri":"vscode://another.extension/show"}`,
		`{"action":{"type":"show"},"uri":"file:///etc/passwd"}`,
		`{"action":{"type":"show"},"uri":"bad scheme://navoff.vscode-agent-sessions/show"}`,
		`{"action":{"type":"open"},"uri":"vscode://navoff.vscode-agent-sessions/open?s=x"}`,
		`{"action":{"type":"open","session":{"machine":"local","agent":"","id":"a"}},"uri":"vscode://navoff.vscode-agent-sessions/open?s=x"}`,
		`{"action":{"type":"readAll"},"uri":"vscode://navoff.vscode-agent-sessions/read-all"}`,
		`{"action":{"type":"bogus"},"uri":"vscode://navoff.vscode-agent-sessions/show"}`,
	} {
		if c, err := decodeClick(payload); err == nil {
			t.Errorf("accepted %q as %+v", payload, c)
		}
	}
}

func TestStatusError(t *testing.T) {
	if err := statusError(statusShown, "ignored"); err != nil {
		t.Fatalf("shown is an error: %v", err)
	}
	for status, reason := range map[int]string{
		statusDenied:        reasonDenied,
		statusNotDetermined: reasonNotDetermined,
		statusUnavailable:   reasonUnavailable,
		statusFailed:        reasonFailed,
		99:                  reasonFailed,
	} {
		var refusal *notifyError
		if err := statusError(status, "the system's words"); !errors.As(err, &refusal) || refusal.reason != reason || err.Error() != "the system's words" {
			t.Errorf("status %d: %v, want reason %q", status, err, reason)
		}
	}
	if err := statusError(statusFailed, ""); err == nil || err.Error() == "" {
		t.Fatalf("no text for an empty error: %v", err)
	}
	// The numbers are shared with notify_darwin.h.
	if statusShown != 0 || statusDenied != 1 || statusNotDetermined != 2 || statusUnavailable != 3 || statusFailed != 4 {
		t.Fatal("status numbers changed; notify_darwin.h has the same ones")
	}
}

func TestResultWaitersFinishOnce(t *testing.T) {
	var r resultWaiters
	var got []error
	first := r.add(func(err error) { got = append(got, err) }, time.Hour)
	second := r.add(func(err error) { got = append(got, err) }, time.Hour)
	if first == second {
		t.Fatal("two notifications share a number")
	}
	boom := errors.New("boom")
	if !r.finish(second, boom) || !r.finish(first, nil) {
		t.Fatal("finish did not find a waiting notification")
	}
	if r.finish(first, boom) || r.finish(12345, nil) {
		t.Fatal("finish ran twice or for an unknown number")
	}
	if len(got) != 2 || got[0] != boom || got[1] != nil {
		t.Fatalf("got %v", got)
	}
}

func TestResultWaitersTimeOut(t *testing.T) {
	var r resultWaiters
	var mu sync.Mutex
	var got []error
	done := make(chan struct{})
	id := r.add(func(err error) {
		mu.Lock()
		got = append(got, err)
		mu.Unlock()
		close(done)
	}, 10*time.Millisecond)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("no outcome after the timeout")
	}
	// The late answer of the system changes nothing.
	if r.finish(id, nil) {
		t.Fatal("finish ran after the timeout")
	}
	mu.Lock()
	defer mu.Unlock()
	var refusal *notifyError
	if len(got) != 1 || !errors.As(got[0], &refusal) || refusal.reason != reasonFailed {
		t.Fatalf("got %v", got)
	}
}

func TestLastShownIsKeptPerSession(t *testing.T) {
	var l lastShown[string]
	a := &SessionRef{Machine: "local", Agent: "claude", ID: "a"}
	if got, ok := l.of(a); ok || got != "" {
		t.Fatalf("a session never shown has %q", got)
	}
	l.set(a, "n1")
	// Told by machine, agent and id, not by the pointer.
	if got, ok := l.of(&SessionRef{Machine: "local", Agent: "claude", ID: "a"}); !ok || got != "n1" {
		t.Fatalf("got %q, %v", got, ok)
	}
	for _, other := range []*SessionRef{
		{Machine: "box", Agent: "claude", ID: "a"},
		{Machine: "local", Agent: "codex", ID: "a"},
		{Machine: "local", Agent: "claude", ID: "b"},
	} {
		if got, ok := l.of(other); ok {
			t.Errorf("%+v shares %q with another session", *other, got)
		}
	}
	l.set(a, "n2")
	if got, _ := l.of(a); got != "n2" {
		t.Fatalf("the later notification is not the last one: %q", got)
	}
}

func TestLastShownDropsOnlyTheNotificationThatIsGone(t *testing.T) {
	var l lastShown[uint32]
	a := &SessionRef{Machine: "local", Agent: "claude", ID: "a"}
	b := &SessionRef{Machine: "local", Agent: "claude", ID: "b"}
	l.drop(1) // nothing kept yet
	l.set(a, 1)
	l.set(b, 2)
	l.set(a, 3)
	// The end of the notification that was replaced leaves its successor.
	l.drop(1)
	if got, ok := l.of(a); !ok || got != 3 {
		t.Fatalf("a: %d, %v", got, ok)
	}
	l.drop(3)
	if got, ok := l.of(a); ok {
		t.Fatalf("a still has %d", got)
	}
	if got, ok := l.of(b); !ok || got != 2 {
		t.Fatalf("b: %d, %v", got, ok)
	}
}

func TestLastShownKeepsNothingWithoutASession(t *testing.T) {
	var l lastShown[uint32]
	l.set(nil, 7)
	if got, ok := l.of(nil); ok {
		t.Fatalf("a notification about no session is kept: %d", got)
	}
	l.set(&SessionRef{Machine: "local", Agent: "claude", ID: "a"}, 8)
	if got, ok := l.of(nil); ok {
		t.Fatalf("no session gives the notification of some session: %d", got)
	}
}

func TestNewNotificationIDsDiffer(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 1000; i++ {
		id := newNotificationID()
		if id == "" || seen[id] {
			t.Fatalf("identifier %q is empty or was given before", id)
		}
		seen[id] = true
	}
}
