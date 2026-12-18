package main

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"sync"
	"time"
)

// notification is one system notification, as every platform takes it.
type notification struct {
	title string
	body  string
	icon  string // absolute path of an image shown beside the title, or empty; where the system takes one
	entry string // desktop file name of the VS Code build, or empty; Linux only
	// The session it is about; nil for a summary of several or a test. A
	// notification about a session takes the place of the one before it
	// about the same session, see lastShown.
	session *SessionRef
	click   click
}

// notifier shows system notifications. A click on one comes back through the
// function the platform's newNotifier was given.
type notifier interface {
	// show asks the system for n and reports the outcome through done exactly
	// once, possibly later and from another goroutine: the window is told
	// whether to show its own message instead.
	show(n notification, done func(error))
	close()
}

// Why a notification was not shown, for the window to act on (Shown.Reason).
const (
	reasonDenied        = "denied"         // turned off for the helper in the system settings
	reasonNotDetermined = "not-determined" // the user has not been asked yet; the system asks now
	reasonUnavailable   = "unavailable"    // no notification service to talk to
	reasonFailed        = "failed"         // the service refused or did not answer
)

// notifyError is a notification the system did not show.
type notifyError struct {
	reason string
	text   string
}

func (e *notifyError) Error() string { return e.text }

var errNoNotifier = &notifyError{reasonUnavailable, "no notification service"}

// What the macOS side reports about one notification; the AS_STATUS_* values
// of notify_darwin.h are the same numbers.
const (
	statusShown = iota
	statusDenied
	statusNotDetermined
	statusUnavailable
	statusFailed
)

// statusError turns a status of the macOS side and the system's own words
// into the outcome for the window; nil when the notification was taken.
func statusError(status int, text string) error {
	reason := reasonFailed
	switch status {
	case statusShown:
		return nil
	case statusDenied:
		reason = reasonDenied
	case statusNotDetermined:
		reason = reasonNotDetermined
	case statusUnavailable:
		reason = reasonUnavailable
	}
	if text == "" {
		text = "the notification was not shown"
	}
	return &notifyError{reason, text}
}

// click is what a click on a notification does: the action for a window and
// the URI opened when no window takes it. On macOS it travels in the
// notification itself, because the click may come after this helper is gone
// and start another one.
type click struct {
	Action Action `json:"action"`
	URI    string `json:"uri"`
}

func encodeClick(c click) string {
	payload, _ := json.Marshal(c)
	return string(payload)
}

var errBadClick = errors.New("bad click payload")

// decodeClick reads what encodeClick wrote. The payload comes back from the
// system, possibly written by another version of the helper, so it is taken
// only when it asks for what a notification can ask: to open one session or
// to show the view, through a URI of this extension.
func decodeClick(payload string) (click, error) {
	var c click
	if err := json.Unmarshal([]byte(payload), &c); err != nil {
		return click{}, err
	}
	switch c.Action.Type {
	case "open":
		s := c.Action.Session
		if s == nil || s.Machine == "" || s.Agent == "" || s.ID == "" {
			return click{}, errBadClick
		}
	case "show":
		c.Action.Session = nil
	default:
		return click{}, errBadClick
	}
	scheme, rest, found := strings.Cut(c.URI, "://")
	if !found || !schemeRe.MatchString(scheme) || !strings.HasPrefix(rest, extensionID+"/") {
		return click{}, errBadClick
	}
	return c, nil
}

// resultWaiters holds the done functions of notifications whose outcome the
// system reports later, by number: the macOS notification center answers
// from its own threads. An answer that never comes is given for it after a
// timeout, so that every done runs exactly once.
type resultWaiters struct {
	mu      sync.Mutex
	last    int
	waiting map[int]func(error)
}

func (r *resultWaiters) add(done func(error), timeout time.Duration) int {
	r.mu.Lock()
	r.last++
	id := r.last
	if r.waiting == nil {
		r.waiting = map[int]func(error){}
	}
	r.waiting[id] = done
	r.mu.Unlock()
	time.AfterFunc(timeout, func() {
		r.finish(id, &notifyError{reasonFailed, "the notification service did not answer"})
	})
	return id
}

// finish runs the done function of id with err; false when it has run already.
func (r *resultWaiters) finish(id int, err error) bool {
	r.mu.Lock()
	done, ok := r.waiting[id]
	delete(r.waiting, id)
	r.mu.Unlock()
	if ok {
		done(err)
	}
	return ok
}

// lastShown remembers the notification shown last about each session, by the
// handle its platform withdraws it with: the next one about the same session
// withdraws it first, so that the list of the system never holds two about
// one session. The new one is always a fresh notification of its own.
// Replacing in place (replaces_id on D-Bus, a reused request identifier on
// macOS) is not used: some notification servers then change the old one
// silently, without showing it again, and a lost notification is worse than
// a stale one. Notifications about no session are not kept.
type lastShown[H comparable] struct {
	mu        sync.Mutex
	bySession map[SessionRef]H
}

// of is the notification shown last about session s, which may still be on
// screen or in the list; false when there is none or s is nil.
func (l *lastShown[H]) of(s *SessionRef) (handle H, ok bool) {
	if s == nil {
		return handle, false
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	handle, ok = l.bySession[*s]
	return handle, ok
}

// set records handle as the notification shown last about session s.
func (l *lastShown[H]) set(s *SessionRef, handle H) {
	if s == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.bySession == nil {
		l.bySession = map[SessionRef]H{}
	}
	l.bySession[*s] = handle
}

// drop forgets handle once the system said that its notification is gone. A
// session whose last notification is another one by now keeps that one.
func (l *lastShown[H]) drop(handle H) {
	l.mu.Lock()
	defer l.mu.Unlock()
	for s, h := range l.bySession {
		if h == handle {
			delete(l.bySession, s)
		}
	}
}

// newNotificationID is an identifier for one notification request on macOS,
// different from every other, those of earlier runs of the helper included:
// their notifications may still be in the list, and a request that reuses
// an identifier changes the old notification in place.
func newNotificationID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "t" + strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return hex.EncodeToString(b[:])
}
