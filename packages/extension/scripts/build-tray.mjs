import { spawnSync } from "node:child_process";

// The tray helper is optional at build time: without Go the extension builds
// without a tray, and says so.
const probe = spawnSync("go", ["version"], { stdio: "ignore" });
if (probe.status !== 0) {
  console.warn("build-tray: go not found, the tray helper is not built; the extension will have no tray icon and no system notifications");
  process.exit(0);
}
// The Linux helpers are plain Go and build anywhere. The macOS one needs cgo
// with Apple's frameworks, so it is built only on macOS; a build on Linux
// keeps a bundle already in dist/tray/darwin (CI puts the one from its macOS
// job there) and otherwise makes an extension without a helper for macOS.
const scripts = ["../tray/build.sh"];
if (process.platform === "darwin") scripts.push("../tray/build-darwin.sh");
for (const script of scripts) {
  const result = spawnSync("sh", [script], { stdio: "inherit" });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
