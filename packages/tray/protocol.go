package main

import (
	"encoding/json"
	"errors"
)

// Session is one entry of the attention list, as the extension sends it.
type Session struct {
	Machine     string `json:"machine"`
	MachineName string `json:"machineName"`
	Agent       string `json:"agent"`
	ID          string `json:"id"`
	Title       string `json:"title"`
}

// Message is one JSON line from a VS Code window: the full state, one
// notification to show, about a session or (Session nil) about several, or
// "quit" from a window whose extension brings a newer helper. Clicks go back
// as Action lines; a notify with an ID is answered with a Shown line.
type Message struct {
	Type     string    `json:"type"`
	Actions  bool      `json:"actions,omitempty"` // state: the window takes Action lines
	Scheme   string    `json:"scheme,omitempty"`
	Cli      string    `json:"cli,omitempty"`
	Sessions []Session `json:"sessions,omitempty"`
	ID       string    `json:"id,omitempty"` // notify: echoed in the answer; empty from a window that waits for none
	Title    string    `json:"title,omitempty"`
	Body     string    `json:"body,omitempty"`
	Icon     string    `json:"icon,omitempty"`
	Session  *Session  `json:"session,omitempty"`
}

// Action is one JSON line to a VS Code window, a click on a notification or
// in the menu: "open" or "read" one session, "readAll", "show" the view. The
// window does what the vscode:// URI of the same click does (see
// uriRequest.ts in the extension).
type Action struct {
	Type    string      `json:"type"`
	Session *SessionRef `json:"session,omitempty"`
}

// SessionRef names a session for an Action.
type SessionRef struct {
	Machine string `json:"machine"`
	Agent   string `json:"agent"`
	ID      string `json:"id"`
}

func refOf(s Session) *SessionRef {
	return &SessionRef{Machine: s.Machine, Agent: s.Agent, ID: s.ID}
}

func encodeAction(act Action) []byte {
	line, _ := json.Marshal(act)
	return append(line, '\n')
}

// Hello is the first line every window gets. It tells the window that this
// helper answers notifications and understands "quit", and which build it
// is, so a window with a newer one can replace it. A window of an older
// extension logs the line and goes on.
type Hello struct {
	Type   string `json:"type"`
	Build  int64  `json:"build"`
	Commit string `json:"commit"`
}

func encodeHello(build int64, commit string) []byte {
	line, _ := json.Marshal(Hello{Type: "hello", Build: build, Commit: commit})
	return append(line, '\n')
}

// Shown answers a notify that carried an ID: whether the system took the
// notification. On a refusal the window shows a VS Code message instead;
// Reason is one of the reason* constants, Error the system's own words.
type Shown struct {
	Type   string `json:"type"`
	ID     string `json:"id"`
	OK     bool   `json:"ok"`
	Error  string `json:"error,omitempty"`
	Reason string `json:"reason,omitempty"`
}

func encodeShown(id string, err error) []byte {
	msg := Shown{Type: "shown", ID: id, OK: err == nil}
	if err != nil {
		msg.Error = err.Error()
		msg.Reason = reasonFailed
		var refusal *notifyError
		if errors.As(err, &refusal) {
			msg.Reason = refusal.reason
		}
	}
	line, _ := json.Marshal(msg)
	return append(line, '\n')
}

var errBadMessage = errors.New("bad message")

func decodeMessage(line []byte) (Message, error) {
	var m Message
	if err := json.Unmarshal(line, &m); err != nil {
		return m, err
	}
	switch m.Type {
	case "state":
		if m.Sessions == nil {
			return m, errBadMessage
		}
	case "notify":
		// Without a session the notification sums up several; a click shows the view.
		if m.Title == "" {
			return m, errBadMessage
		}
	case "quit":
	default:
		return m, errBadMessage
	}
	return m, nil
}
