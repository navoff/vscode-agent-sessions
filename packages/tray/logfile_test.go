package main

import (
	"bytes"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestDefaultSocketPath(t *testing.T) {
	// The extension's traySocketPath gives the same path on macOS.
	if got := defaultSocketPath("darwin", "/Users/u"); got != "/Users/u/.local/share/agent-sessions/tray.sock" {
		t.Fatalf("darwin: %q", got)
	}
	if got := defaultSocketPath("linux", "/home/u"); got != "" {
		t.Fatalf("linux has a default: %q", got)
	}
	if got := defaultSocketPath("darwin", ""); got != "" {
		t.Fatalf("a default without a home directory: %q", got)
	}
}

func TestLaunchArgs(t *testing.T) {
	got := launchArgs([]string{"-psn_0_12345", "--socket", "/tmp/t.sock"})
	if !slices.Equal(got, []string{"--socket", "/tmp/t.sock"}) {
		t.Fatalf("got %v", got)
	}
	if got := launchArgs(nil); len(got) != 0 {
		t.Fatalf("got %v", got)
	}
}

func TestOpenLogAppendsPrivately(t *testing.T) {
	path := filepath.Join(t.TempDir(), logName)
	for _, line := range []string{"one\n", "two\n"} {
		f, err := openLog(path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.WriteString(line); err != nil {
			t.Fatal(err)
		}
		f.Close()
	}
	data, err := os.ReadFile(path)
	if err != nil || string(data) != "one\ntwo\n" {
		t.Fatalf("log = %q, %v", data, err)
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm()&0o077 != 0 {
		t.Fatalf("log readable by others: %v, %v", fi.Mode(), err)
	}
}

func TestTrimLogKeepsTheNewestLines(t *testing.T) {
	path := filepath.Join(t.TempDir(), logName)
	var all bytes.Buffer
	for i := 0; all.Len() <= 2000; i++ {
		all.WriteString(strings.Repeat("x", i%40) + " line\n")
	}
	all.WriteString("the last line\n")
	if err := os.WriteFile(path, all.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
	// A helper that has the log open goes on writing at the new end.
	open, err := openLog(path)
	if err != nil {
		t.Fatal(err)
	}
	defer open.Close()
	if err := trimLog(path, 1000); err != nil {
		t.Fatal(err)
	}
	if _, err := open.WriteString("written after the trim\n"); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(data) > 500+len("written after the trim\n") {
		t.Fatalf("%d bytes left", len(data))
	}
	if !bytes.HasSuffix(data, []byte("the last line\nwritten after the trim\n")) {
		t.Fatalf("the end is lost: %q", data[len(data)-60:])
	}
	if bytes.IndexByte(data, 0) >= 0 {
		t.Fatal("a hole in the trimmed log")
	}
	// It starts at the start of a line: every line left is a whole one.
	for _, line := range strings.Split(strings.TrimSuffix(string(data), "\n"), "\n") {
		if line != "the last line" && line != "written after the trim" && strings.TrimLeft(line, "x") != " line" {
			t.Fatalf("a cut line: %q", line)
		}
	}
}

func TestTrimLogLeavesASmallLog(t *testing.T) {
	path := filepath.Join(t.TempDir(), logName)
	if err := os.WriteFile(path, []byte("one\ntwo\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := trimLog(path, 8); err != nil {
		t.Fatal(err)
	}
	if data, _ := os.ReadFile(path); string(data) != "one\ntwo\n" {
		t.Fatalf("log = %q", data)
	}
	if err := trimLog(filepath.Join(t.TempDir(), "missing.log"), 8); err == nil {
		t.Fatal("no error for a missing log")
	}
}

func TestStartupLine(t *testing.T) {
	saved, savedCommit := buildStamp, buildCommit
	defer func() { buildStamp, buildCommit = saved, savedCommit }()
	buildStamp, buildCommit = "1766000000", "abc1234"
	got := startupLine("macOS 15.1 (24B83)", "/x/AgentSessions.app/Contents/MacOS/agent-sessions-tray", "/Users/u/.local/share/agent-sessions/tray.sock")
	for _, part := range []string{"build 1766000000 (abc1234)", "macOS 15.1 (24B83)", "executable /x/AgentSessions.app/Contents/MacOS/agent-sessions-tray", "socket /Users/u/.local/share/agent-sessions/tray.sock"} {
		if !strings.Contains(got, part) {
			t.Errorf("%q lacks %q", got, part)
		}
	}
}

func TestBuildNumber(t *testing.T) {
	saved := buildStamp
	defer func() { buildStamp = saved }()
	for stamp, want := range map[string]int64{"1766000000": 1766000000, "0": 0, "": 0, "soon": 0, "-5": 0} {
		buildStamp = stamp
		if got := buildNumber(); got != want {
			t.Errorf("buildNumber() with %q = %d, want %d", stamp, got, want)
		}
	}
}
