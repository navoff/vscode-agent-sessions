// The C face of notify_darwin.m for notify_darwin.go. Plain C on purpose:
// cgo reads it, and a Go file that exports functions may only declare, not
// define, in its preamble.
#ifndef AGENT_SESSIONS_NOTIFY_DARWIN_H
#define AGENT_SESSIONS_NOTIFY_DARWIN_H

// What became of one notification; the status* constants of notify.go are
// the same numbers.
enum {
  AS_STATUS_SHOWN = 0,
  AS_STATUS_DENIED = 1,
  AS_STATUS_NOT_DETERMINED = 2,
  AS_STATUS_UNAVAILABLE = 3,
  AS_STATUS_FAILED = 4,
};

// Makes this process the one that takes the clicks on its notifications.
// Returns 0 when there is no notification center to talk to (the helper does
// not run from an application bundle), 1 otherwise. To be called before the
// application loop starts.
int asInstallNotificationDelegate(void);

// Writes the state of the notification permission to the log, later, from
// another thread.
void asLogNotificationSettings(void);

// Asks macOS for one notification. The outcome comes through
// goNotificationShown with the same request number, exactly once per call
// unless the system never answers, possibly before this returns. The strings
// are UTF-8 and stay the caller's. identifier names the notification to
// macOS and must not have been used before. replaces is the identifier of an
// earlier notification to take out of the list before this one is added, or
// "" for none; one that is gone already is no error. click is handed back to
// goNotificationClicked when the notification is clicked, also by a later
// run of the helper.
void asShowNotification(int request, const char *identifier, const char *replaces, const char *title, const char *body, const char *click);

// The identifier of the bundle the helper runs from, to be freed by the
// caller; NULL outside a bundle.
char *asBundleIdentifier(void);

// Implemented in notify_darwin.go, called from any thread. The strings are
// allocated with malloc here and freed there.
extern void goNotificationShown(int request, int status, char *text);
extern void goNotificationClicked(char *click);
extern void goNotificationLog(char *line);

#endif
