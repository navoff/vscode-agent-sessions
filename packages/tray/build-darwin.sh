#!/bin/sh
# Builds the tray helper for macOS as an application bundle in the
# extension's dist folder: a universal binary (arm64 and x86_64), the icon
# and an ad-hoc signature. macOS shows notifications only for a bundle with
# a stable identifier, and the menu bar and notification code needs cgo with
# the Cocoa and UserNotifications frameworks, so this runs only on macOS
# (Xcode command line tools: clang, lipo, sips, iconutil, codesign).
set -eu
cd "$(dirname "$0")"
if [ "$(uname -s)" != Darwin ]; then
  echo "build-darwin.sh: the macOS tray helper can only be built on macOS" >&2
  exit 1
fi
. ./build-stamp.sh

out="../extension/dist/tray/darwin"
app="$out/AgentSessions.app"
exe="agent-sessions-tray"
version=$(sed -n 's/^  "version": "\([0-9][0-9A-Za-z.+-]*\)",\{0,1\}$/\1/p' ../extension/package.json | head -n 1)
if [ -z "$version" ]; then
  echo "build-darwin.sh: no version in ../extension/package.json" >&2
  exit 1
fi

# The oldest macOS the helper runs on; Info.plist says the same.
export MACOSX_DEPLOYMENT_TARGET=11.0

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

for arch in arm64 amd64; do
  CGO_ENABLED=1 GOOS=darwin GOARCH="$arch" go build -buildvcs=false -trimpath -ldflags="-s -w $stamp_ldflags" -o "$work/$exe-$arch" .
done

# A bundle from an earlier build would leave files the signature does not cover.
rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
lipo -create -output "$app/Contents/MacOS/$exe" "$work/$exe-arm64" "$work/$exe-amd64"
chmod 755 "$app/Contents/MacOS/$exe"

# The icon macOS shows beside the notifications and in its settings. The
# source is 256 px, so the larger sizes of an icon set are left out.
iconset="$work/AppIcon.iconset"
mkdir "$iconset"
icon="../extension/resources/icon.png"
sips -z 16 16 "$icon" --out "$iconset/icon_16x16.png" >/dev/null
sips -z 32 32 "$icon" --out "$iconset/icon_16x16@2x.png" >/dev/null
sips -z 32 32 "$icon" --out "$iconset/icon_32x32.png" >/dev/null
sips -z 64 64 "$icon" --out "$iconset/icon_32x32@2x.png" >/dev/null
sips -z 128 128 "$icon" --out "$iconset/icon_128x128.png" >/dev/null
sips -z 256 256 "$icon" --out "$iconset/icon_128x128@2x.png" >/dev/null
sips -z 256 256 "$icon" --out "$iconset/icon_256x256.png" >/dev/null
iconutil -c icns -o "$app/Contents/Resources/AppIcon.icns" "$iconset"

# LSUIElement keeps the helper out of the Dock and the application switcher.
cat > "$app/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleDevelopmentRegion</key>
	<string>en</string>
	<key>CFBundleDisplayName</key>
	<string>Agent Sessions</string>
	<key>CFBundleExecutable</key>
	<string>$exe</string>
	<key>CFBundleIconFile</key>
	<string>AppIcon</string>
	<key>CFBundleIdentifier</key>
	<string>io.github.navoff.agent-sessions-tray</string>
	<key>CFBundleInfoDictionaryVersion</key>
	<string>6.0</string>
	<key>CFBundleName</key>
	<string>Agent Sessions</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
	<key>CFBundleShortVersionString</key>
	<string>$version</string>
	<key>CFBundleVersion</key>
	<string>$version</string>
	<key>LSMinimumSystemVersion</key>
	<string>11.0</string>
	<key>LSUIElement</key>
	<true/>
	<key>NSHighResolutionCapable</key>
	<true/>
</dict>
</plist>
PLIST
plutil -lint "$app/Contents/Info.plist" >/dev/null

# Ad hoc: there is no Apple developer certificate. The hardened runtime is
# asked for because one report has macOS allow notifications only with it.
codesign --force --options runtime --sign - "$app"
codesign --verify --strict "$app"

write_build_json "$out/build.json"
