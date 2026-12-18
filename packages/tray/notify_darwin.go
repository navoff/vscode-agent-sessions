package main

/*
#cgo darwin CFLAGS: -x objective-c -fobjc-arc
#cgo darwin LDFLAGS: -framework UserNotifications -framework Cocoa

#include <stdlib.h>
#include "notify_darwin.h"
*/
import "C"

import (
	"errors"
	"sync"
	"time"
	"unsafe"
)

// How long the notification center has to say what became of a notification
// before the window is told that it was not shown. The window itself gives
// up earlier; this only keeps the waiting list from growing.
const notifyAnswerTimeout = 5 * time.Second

// The calls back from Objective-C carry no context, so what they need is
// kept per process.
var (
	notifyWaiters resultWaiters
	shownNotes    lastShown[string] // session -> the identifier of its notification
	clickMu       sync.Mutex
	clickHandler  func(click)
)

// darwinNotifier shows notifications through UNUserNotificationCenter, see
// notify_darwin.m.
type darwinNotifier struct{}

// newNotifier makes this process the delegate of its notification center.
// It has to run before the application loop starts: macOS hands the click
// that started the helper to the delegate it finds at the end of the launch.
func newNotifier(onClick func(click)) (notifier, error) {
	clickMu.Lock()
	clickHandler = onClick
	clickMu.Unlock()
	if C.asInstallNotificationDelegate() == 0 {
		return nil, errors.New("macOS gives a notification center only to an application bundle")
	}
	C.asLogNotificationSettings()
	return darwinNotifier{}, nil
}

// show hands the notification to macOS; the outcome comes later through
// goNotificationShown. The icon is not used: macOS shows the one of the bundle.
// The notification shown last about the same session is taken out of the
// list first; this one becomes the last once macOS took it.
func (darwinNotifier) show(n notification, done func(error)) {
	id := newNotificationID()
	session := n.session
	old, replacing := shownNotes.of(session)
	if replacing {
		logf("notification %q takes the place of notification %s about the same session", n.title, old)
	}
	request := notifyWaiters.add(func(err error) {
		if err == nil {
			shownNotes.set(session, id)
		}
		done(err)
	}, notifyAnswerTimeout)
	identifier := C.CString(id)
	replaces := C.CString(old)
	title := C.CString(n.title)
	body := C.CString(n.body)
	payload := C.CString(encodeClick(n.click))
	defer C.free(unsafe.Pointer(identifier))
	defer C.free(unsafe.Pointer(replaces))
	defer C.free(unsafe.Pointer(title))
	defer C.free(unsafe.Pointer(body))
	defer C.free(unsafe.Pointer(payload))
	C.asShowNotification(C.int(request), identifier, replaces, title, body, payload)
}

func (darwinNotifier) close() {}

// bundleIdentifier is the identifier of the application bundle the helper
// runs from, "" for a bare executable.
func bundleIdentifier() string {
	id := C.asBundleIdentifier()
	if id == nil {
		return ""
	}
	defer C.free(unsafe.Pointer(id))
	return C.GoString(id)
}

//export goNotificationShown
func goNotificationShown(request C.int, status C.int, text *C.char) {
	defer C.free(unsafe.Pointer(text))
	notifyWaiters.finish(int(request), statusError(int(status), C.GoString(text)))
}

//export goNotificationClicked
func goNotificationClicked(payload *C.char) {
	defer C.free(unsafe.Pointer(payload))
	c, err := decodeClick(C.GoString(payload))
	if err != nil {
		logf("click on a notification ignored: %v", err)
		return
	}
	clickMu.Lock()
	handler := clickHandler
	clickMu.Unlock()
	if handler == nil {
		logf("click on a notification ignored: nothing takes it yet")
		return
	}
	// Not on the thread of the notification center, which waits for its
	// completion handler.
	go handler(c)
}

//export goNotificationLog
func goNotificationLog(line *C.char) {
	defer C.free(unsafe.Pointer(line))
	logf("%s", C.GoString(line))
}
