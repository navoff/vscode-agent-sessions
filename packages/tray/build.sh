#!/bin/sh
# Builds the tray helper for every supported Linux architecture into the
# extension's dist folder, where esbuild output lives too. The macOS helper
# is built by build-darwin.sh, on macOS only.
set -eu
cd "$(dirname "$0")"
. ./build-stamp.sh
out="../extension/dist/tray"
for arch in amd64 arm64; do
  mkdir -p "$out/linux-$arch"
  CGO_ENABLED=0 GOOS=linux GOARCH="$arch" go build -buildvcs=false -trimpath -ldflags="-s -w $stamp_ldflags" -o "$out/linux-$arch/agent-sessions-tray" .
done
write_build_json "$out/build.json"
