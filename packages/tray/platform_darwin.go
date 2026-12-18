package main

import (
	"syscall"

	"fyne.io/systray"
)

// opener hands a URI or a web address to macOS.
const opener = "open"

// NSMenu shows "_" as it is.
const menuMnemonics = false

// setTrayIcon shows how many sessions wait as a number beside the icon. The
// icon is a template image, which macOS draws in the colour the menu bar
// needs over the current wallpaper; it has one colour, so it cannot carry
// the green dot of the Linux icon.
func setTrayIcon(waiting int) {
	icon := templateIconPNG()
	systray.SetTemplateIcon(icon, icon)
	systray.SetTitle(trayTitle(waiting))
}

// osVersion is the macOS version and build for the log.
func osVersion() string {
	version, err := syscall.Sysctl("kern.osproductversion")
	if err != nil || version == "" {
		return "macOS"
	}
	if build, err := syscall.Sysctl("kern.osversion"); err == nil && build != "" {
		return "macOS " + version + " (" + build + ")"
	}
	return "macOS " + version
}

// platformLines are further records of the startup log: the bundle the
// helper runs from, which is what macOS ties the notification permission to.
func platformLines() []string {
	id := bundleIdentifier()
	if id == "" {
		return []string{"not running from an application bundle: macOS shows no notifications for a bare executable"}
	}
	return []string{"bundle identifier " + id}
}
