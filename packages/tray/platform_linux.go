package main

import (
	"os"
	"strings"

	"fyne.io/systray"
)

// opener hands a URI or a web address to the desktop.
const opener = "xdg-open"

// DBusMenu takes "_" in a label for a mnemonic marker.
const menuMnemonics = true

// setTrayIcon shows whether sessions wait: a green dot on the icon.
func setTrayIcon(waiting int) {
	systray.SetIcon(iconPNG(waiting > 0))
}

// osVersion names the distribution and the kernel for the log.
func osVersion() string {
	name := "Linux"
	if data, err := os.ReadFile("/etc/os-release"); err == nil {
		if pretty := osReleaseName(string(data)); pretty != "" {
			name = pretty
		}
	}
	if kernel, err := os.ReadFile("/proc/sys/kernel/osrelease"); err == nil {
		name += ", kernel " + strings.TrimSpace(string(kernel))
	}
	return name
}

// osReleaseName is PRETTY_NAME of an os-release file, "" when it has none.
func osReleaseName(content string) string {
	for _, line := range strings.Split(content, "\n") {
		if value, ok := strings.CutPrefix(strings.TrimSpace(line), "PRETTY_NAME="); ok {
			return strings.Trim(value, `"'`)
		}
	}
	return ""
}

// platformLines are further records of the startup log; Linux has none.
func platformLines() []string {
	return nil
}
