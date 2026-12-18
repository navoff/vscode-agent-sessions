package main

import (
	"errors"
	"testing"
)

func TestDecodeState(t *testing.T) {
	m, err := decodeMessage([]byte(`{"type":"state","scheme":"vscode-insiders","sessions":[{"machine":"local","machineName":"This machine","agent":"claude","id":"a1","title":"Fix tests"}]}`))
	if err != nil {
		t.Fatal(err)
	}
	if m.Type != "state" || m.Scheme != "vscode-insiders" || len(m.Sessions) != 1 || m.Sessions[0].Title != "Fix tests" {
		t.Fatalf("unexpected %+v", m)
	}
}

func TestDecodeNotify(t *testing.T) {
	m, err := decodeMessage([]byte(`{"type":"notify","title":"Fix tests","body":"This machine · /w","session":{"machine":"local","agent":"codex","id":"b2"}}`))
	if err != nil {
		t.Fatal(err)
	}
	if m.Type != "notify" || m.Session == nil || m.Session.Agent != "codex" {
		t.Fatalf("unexpected %+v", m)
	}
}

func TestDecodeSummaryNotifyWithoutSession(t *testing.T) {
	m, err := decodeMessage([]byte(`{"type":"notify","title":"4 sessions need attention","body":""}`))
	if err != nil {
		t.Fatal(err)
	}
	if m.Session != nil || m.Title != "4 sessions need attention" {
		t.Fatalf("unexpected %+v", m)
	}
}

func TestDecodeRejectsGarbage(t *testing.T) {
	for _, line := range []string{"", "{", `{"type":"bogus"}`, `{"type":"notify"}`, `{"type":"notify","session":{"machine":"local","agent":"claude","id":"a"}}`, `{"type":"state"}`} {
		if _, err := decodeMessage([]byte(line)); err == nil {
			t.Errorf("accepted %q", line)
		}
	}
}

func TestDecodeStateCli(t *testing.T) {
	m, err := decodeMessage([]byte(`{"type":"state","scheme":"vscode","cli":"/usr/share/code/bin/code","sessions":[]}`))
	if err != nil {
		t.Fatal(err)
	}
	if m.Cli != "/usr/share/code/bin/code" {
		t.Fatalf("cli = %q", m.Cli)
	}
}

func TestDecodeStateActions(t *testing.T) {
	m, err := decodeMessage([]byte(`{"type":"state","actions":true,"scheme":"vscode","sessions":[]}`))
	if err != nil || !m.Actions {
		t.Fatalf("actions not seen: %+v, %v", m, err)
	}
	m, err = decodeMessage([]byte(`{"type":"state","scheme":"vscode","sessions":[]}`))
	if err != nil || m.Actions {
		t.Fatalf("actions seen in an old state: %+v, %v", m, err)
	}
}

func TestEncodeAction(t *testing.T) {
	got := string(encodeAction(Action{Type: "read", Session: refOf(Session{Machine: "local", MachineName: "This machine", Agent: "codex", ID: "t1", Title: "T"})}))
	if got != `{"type":"read","session":{"machine":"local","agent":"codex","id":"t1"}}`+"\n" {
		t.Fatalf("got %q", got)
	}
}

func TestDecodeNotifyID(t *testing.T) {
	m, err := decodeMessage([]byte(`{"type":"notify","id":"7","title":"Fix tests","body":""}`))
	if err != nil || m.ID != "7" {
		t.Fatalf("id not seen: %+v, %v", m, err)
	}
	// A window of an older extension sends none.
	m, err = decodeMessage([]byte(`{"type":"notify","title":"Fix tests","body":""}`))
	if err != nil || m.ID != "" {
		t.Fatalf("id seen in an old notify: %+v, %v", m, err)
	}
}

func TestDecodeQuit(t *testing.T) {
	m, err := decodeMessage([]byte(`{"type":"quit"}`))
	if err != nil || m.Type != "quit" {
		t.Fatalf("quit refused: %+v, %v", m, err)
	}
}

func TestEncodeHello(t *testing.T) {
	// The extension's trayClient.test.ts parses this exact string.
	if got := string(encodeHello(1766000000, "abc1234")); got != `{"type":"hello","build":1766000000,"commit":"abc1234"}`+"\n" {
		t.Fatalf("got %q", got)
	}
}

func TestEncodeShown(t *testing.T) {
	// The extension's trayClient.test.ts parses these exact strings.
	if got := string(encodeShown("7", nil)); got != `{"type":"shown","id":"7","ok":true}`+"\n" {
		t.Fatalf("shown: %q", got)
	}
	denied := &notifyError{reasonDenied, "notifications are turned off"}
	if got := string(encodeShown("8", denied)); got != `{"type":"shown","id":"8","ok":false,"error":"notifications are turned off","reason":"denied"}`+"\n" {
		t.Fatalf("denied: %q", got)
	}
	// An error of the system that is not a refusal of ours.
	if got := string(encodeShown("9", errors.New("org.freedesktop.DBus.Error.ServiceUnknown"))); got != `{"type":"shown","id":"9","ok":false,"error":"org.freedesktop.DBus.Error.ServiceUnknown","reason":"failed"}`+"\n" {
		t.Fatalf("failed: %q", got)
	}
}
