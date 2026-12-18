package main

import (
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

const (
	logName = "tray.log"
	// A log larger than this at startup is cut down to its newest half.
	maxLogBytes = 512 * 1024
)

// defaultSocketPath is where the helper listens when started without
// --socket. macOS starts it that way after a click on a notification that
// outlived it, so there the path is fixed and the extension uses the same
// one. Elsewhere there is no default: the window always names the socket.
func defaultSocketPath(goos, home string) string {
	if goos != "darwin" || home == "" {
		return ""
	}
	return filepath.Join(home, ".local", "share", "agent-sessions", "tray.sock")
}

// launchArgs drops the process serial number that older versions of macOS
// add to the arguments of an application they start; flag would refuse it.
func launchArgs(args []string) []string {
	kept := make([]string, 0, len(args))
	for _, a := range args {
		if !strings.HasPrefix(a, "-psn_") {
			kept = append(kept, a)
		}
	}
	return kept
}

// openLog opens the log for appending, private to the user. The directory is
// the socket's, which the caller has checked to be ours alone.
func openLog(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
}

// trimLog cuts the log at path down to its newest max/2 bytes, from the
// start of a line, once it is larger than max. It writes in place, so a file
// already open for appending goes on at the new end.
func trimLog(path string, max int64) error {
	fi, err := os.Stat(path)
	if err != nil || fi.Size() <= max {
		return err
	}
	f, err := os.OpenFile(path, os.O_RDWR, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	tail := make([]byte, max/2)
	n, err := f.ReadAt(tail, fi.Size()-int64(len(tail)))
	if err != nil && err != io.EOF {
		return err
	}
	tail = tail[:n]
	// The cut falls inside a line; drop its rest.
	if i := bytes.IndexByte(tail, '\n'); i >= 0 {
		tail = tail[i+1:]
	}
	if err := f.Truncate(0); err != nil {
		return err
	}
	_, err = f.WriteAt(tail, 0)
	return err
}

// startupLine is the first record of a run: what runs, built from what, on
// what, and where it listens.
func startupLine(osVersion, exe, socketPath string) string {
	return fmt.Sprintf("started: build %d (%s), %s/%s, %s, pid %d, executable %s, socket %s",
		buildNumber(), buildCommit, runtime.GOOS, runtime.GOARCH, osVersion, os.Getpid(), exe, socketPath)
}
