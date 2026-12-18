// Notifications through UNUserNotificationCenter, for notify_darwin.go.
//
// Everything here may run on any thread: the notification center calls its
// completion handlers and its delegate on queues of its own. Every call into
// the center sits in @try: an Objective-C exception that leaves this file
// unwinds into Go and kills the process. Built with ARC.

#import <Cocoa/Cocoa.h>
#import <UserNotifications/UserNotifications.h>

#include <stdarg.h>
#include <stdlib.h>
#include <string.h>

#include "notify_darwin.h"

// The key of the click payload in the userInfo of a notification.
static NSString *const ASClickKey = @"click";

// A copy for Go, which frees it.
static char *asCopy(NSString *string) {
  const char *utf8 = [string UTF8String];
  return strdup(utf8 != NULL ? utf8 : "");
}

static NSString *asString(const char *utf8) {
  NSString *string = utf8 != NULL ? [NSString stringWithUTF8String:utf8] : nil;
  return string != nil ? string : @"";
}

static void asLog(NSString *format, ...) NS_FORMAT_FUNCTION(1, 2);

static void asLog(NSString *format, ...) {
  va_list arguments;
  va_start(arguments, format);
  NSString *line = [[NSString alloc] initWithFormat:format arguments:arguments];
  va_end(arguments);
  goNotificationLog(asCopy(line));
}

static NSString *asExceptionText(NSException *exception) {
  return [NSString stringWithFormat:@"%@: %@", exception.name, exception.reason];
}

// The notification center of this process, nil when there is none. Outside
// an application bundle currentNotificationCenter throws, so the bundle is
// checked first and the call is guarded all the same.
static UNUserNotificationCenter *asCenter(void) {
  if ([[NSBundle mainBundle] bundleIdentifier] == nil) {
    return nil;
  }
  @try {
    return [UNUserNotificationCenter currentNotificationCenter];
  } @catch (NSException *exception) {
    asLog(@"no notification center: %@", asExceptionText(exception));
    return nil;
  }
}

static NSString *asAuthorizationName(UNAuthorizationStatus status) {
  switch (status) {
    case UNAuthorizationStatusNotDetermined:
      return @"not determined";
    case UNAuthorizationStatusDenied:
      return @"denied";
    case UNAuthorizationStatusAuthorized:
      return @"authorized";
    case UNAuthorizationStatusProvisional:
      return @"provisional";
    default:
      return [NSString stringWithFormat:@"status %ld", (long)status];
  }
}

@interface ASNotificationDelegate : NSObject <UNUserNotificationCenterDelegate>
@end

@implementation ASNotificationDelegate

// The helper has no window, yet macOS may count it as the application in
// front; without this a notification posted then is not shown.
- (void)userNotificationCenter:(UNUserNotificationCenter *)center
       willPresentNotification:(UNNotification *)notification
         withCompletionHandler:(void (^)(UNNotificationPresentationOptions options))completionHandler {
  completionHandler(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionList | UNNotificationPresentationOptionSound);
}

- (void)userNotificationCenter:(UNUserNotificationCenter *)center
didReceiveNotificationResponse:(UNNotificationResponse *)response
         withCompletionHandler:(void (^)(void))completionHandler {
  @try {
    NSString *action = response.actionIdentifier;
    id click = response.notification.request.content.userInfo[ASClickKey];
    if (![action isEqualToString:UNNotificationDefaultActionIdentifier]) {
      asLog(@"notification response %@ ignored", action);
    } else if ([click isKindOfClass:[NSString class]]) {
      goNotificationClicked(asCopy((NSString *)click));
    } else {
      asLog(@"clicked notification carries no click payload");
    }
  } @catch (NSException *exception) {
    asLog(@"notification click: %@", asExceptionText(exception));
  }
  completionHandler();
}

@end

// Kept for the life of the process: the center holds its delegate weakly.
static ASNotificationDelegate *asDelegate;

// What macOS said to the last request for permission that it refused; told
// to the windows, whose notifications meanwhile find the permission
// undetermined. Guarded by @synchronized on the delegate class.
static NSString *asRequestFailure;

static NSString *asLastRequestFailure(void) {
  @synchronized([ASNotificationDelegate class]) {
    return asRequestFailure;
  }
}

static void asSetRequestFailure(NSString *failure) {
  @synchronized([ASNotificationDelegate class]) {
    asRequestFailure = failure;
  }
}

// Asks the user for the permission; macOS shows its own prompt, once. The
// answer is only logged: the notification that led here has been refused
// already, and the next one reads the settings again.
static void asRequestAuthorization(UNUserNotificationCenter *center) {
  [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound)
                        completionHandler:^(BOOL granted, NSError *error) {
                          if (error != nil) {
                            asSetRequestFailure([error description]);
                            asLog(@"notification permission request failed, granted=%d: %@", (int)granted, error);
                          } else {
                            asSetRequestFailure(nil);
                            asLog(@"notification permission request answered, granted=%d", (int)granted);
                          }
                        }];
}

// Takes an earlier notification out of the notification list and off the
// screen; one that is gone already is no error. A failure is only logged:
// the notification that takes its place is shown all the same.
static void asWithdraw(UNUserNotificationCenter *center, NSString *identifier) {
  if (identifier.length == 0) {
    return;
  }
  @try {
    [center removeDeliveredNotificationsWithIdentifiers:@[identifier]];
  } @catch (NSException *exception) {
    asLog(@"withdrawing notification %@: %@", identifier, asExceptionText(exception));
  }
}

// Posts the notification when the permission allows, asks for the permission
// when the user has not been asked, and reports the outcome either way.
static void asPostIfAllowed(UNUserNotificationCenter *center, UNAuthorizationStatus status, int request, NSString *identifier, NSString *replaces, NSString *title, NSString *body, NSString *click) {
  @try {
    if (status == UNAuthorizationStatusDenied) {
      goNotificationShown(request, AS_STATUS_DENIED, asCopy(@"notifications are turned off for Agent Sessions in the macOS settings"));
      return;
    }
    if (status == UNAuthorizationStatusNotDetermined) {
      NSString *failure = asLastRequestFailure();
      asRequestAuthorization(center);
      NSString *text = @"macOS has not been told whether Agent Sessions may show notifications; it was asked now";
      if (failure != nil) {
        text = [NSString stringWithFormat:@"%@; the request before this one failed: %@", text, failure];
      }
      goNotificationShown(request, AS_STATUS_NOT_DETERMINED, asCopy(text));
      return;
    }
    UNMutableNotificationContent *content = [[UNMutableNotificationContent alloc] init];
    content.title = title;
    content.body = body;
    content.sound = [UNNotificationSound defaultSound];
    content.userInfo = @{ASClickKey : click};
    // The earlier notification about the same session goes, and this one
    // comes as a new one under an identifier of its own: a request that
    // reuses an identifier may change the old notification in place without
    // showing it again, and the removal, done later on another thread,
    // could not take the new one with it either.
    asWithdraw(center, replaces);
    UNNotificationRequest *notification = [UNNotificationRequest requestWithIdentifier:(identifier.length > 0 ? identifier : [[NSUUID UUID] UUIDString]) content:content trigger:nil];
    [center addNotificationRequest:notification
             withCompletionHandler:^(NSError *error) {
               if (error == nil) {
                 goNotificationShown(request, AS_STATUS_SHOWN, asCopy(@""));
               } else if ([error.domain isEqualToString:UNErrorDomain] && error.code == UNErrorCodeNotificationsNotAllowed) {
                 goNotificationShown(request, AS_STATUS_DENIED, asCopy([error description]));
               } else {
                 goNotificationShown(request, AS_STATUS_FAILED, asCopy([error description]));
               }
             }];
  } @catch (NSException *exception) {
    goNotificationShown(request, AS_STATUS_FAILED, asCopy(asExceptionText(exception)));
  }
}

int asInstallNotificationDelegate(void) {
  @autoreleasepool {
    UNUserNotificationCenter *center = asCenter();
    if (center == nil) {
      return 0;
    }
    @try {
      asDelegate = [[ASNotificationDelegate alloc] init];
      center.delegate = asDelegate;
      return 1;
    } @catch (NSException *exception) {
      asLog(@"installing the notification delegate: %@", asExceptionText(exception));
      return 0;
    }
  }
}

void asLogNotificationSettings(void) {
  @autoreleasepool {
    UNUserNotificationCenter *center = asCenter();
    if (center == nil) {
      asLog(@"notification permission: unknown, no notification center");
      return;
    }
    @try {
      [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        asLog(@"notification permission: %@ (authorization %ld, alerts %ld, sound %ld, notification center %ld, alert style %ld)",
              asAuthorizationName(settings.authorizationStatus), (long)settings.authorizationStatus, (long)settings.alertSetting,
              (long)settings.soundSetting, (long)settings.notificationCenterSetting, (long)settings.alertStyle);
      }];
    } @catch (NSException *exception) {
      asLog(@"notification permission: %@", asExceptionText(exception));
    }
  }
}

void asShowNotification(int request, const char *cidentifier, const char *creplaces, const char *ctitle, const char *cbody, const char *cclick) {
  @autoreleasepool {
    // Copied now: the C strings are the caller's, and the rest runs after
    // this function has returned.
    NSString *identifier = asString(cidentifier);
    NSString *replaces = asString(creplaces);
    NSString *title = asString(ctitle);
    NSString *body = asString(cbody);
    NSString *click = asString(cclick);
    UNUserNotificationCenter *center = asCenter();
    if (center == nil) {
      goNotificationShown(request, AS_STATUS_UNAVAILABLE, asCopy(@"the helper does not run from an application bundle, macOS gives it no notification center"));
      return;
    }
    @try {
      [center getNotificationSettingsWithCompletionHandler:^(UNNotificationSettings *settings) {
        asPostIfAllowed(center, settings.authorizationStatus, request, identifier, replaces, title, body, click);
      }];
    } @catch (NSException *exception) {
      goNotificationShown(request, AS_STATUS_FAILED, asCopy(asExceptionText(exception)));
    }
  }
}

char *asBundleIdentifier(void) {
  @autoreleasepool {
    NSString *identifier = [[NSBundle mainBundle] bundleIdentifier];
    return identifier != nil ? asCopy(identifier) : NULL;
  }
}
