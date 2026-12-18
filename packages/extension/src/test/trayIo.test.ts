import { test } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executableTray, trayLaunch } from "../tray/trayIo.js";

test("the helper is started directly on Linux and through open on macOS", () => {
  assert.deepEqual(trayLaunch("/ext/dist/tray/linux-amd64/agent-sessions-tray", "/run/user/1000/agent-sessions/tray.sock", "linux"), {
    command: "/ext/dist/tray/linux-amd64/agent-sessions-tray",
    args: ["--socket", "/run/user/1000/agent-sessions/tray.sock"],
  });
  assert.deepEqual(trayLaunch("/ext/dist/tray/darwin/AgentSessions.app", "/Users/u/.local/share/agent-sessions/tray.sock", "darwin"), {
    command: "/usr/bin/open",
    args: ["-n", "-g", "-a", "/ext/dist/tray/darwin/AgentSessions.app", "--args", "--socket", "/Users/u/.local/share/agent-sessions/tray.sock"],
  });
});

async function fakeBundle(root: string): Promise<string> {
  const bundle = join(root, "AgentSessions.app");
  await mkdir(join(bundle, "Contents", "MacOS"), { recursive: true });
  await mkdir(join(bundle, "Contents", "_CodeSignature"), { recursive: true });
  await writeFile(join(bundle, "Contents", "Info.plist"), "plist");
  await writeFile(join(bundle, "Contents", "_CodeSignature", "CodeResources"), "seal");
  await writeFile(join(bundle, "Contents", "MacOS", "agent-sessions-tray"), "binary", { mode: 0o644 });
  return bundle;
}

const mode = async (path: string) => (await stat(path)).mode & 0o777;

test("a Linux helper is made executable in place", async () => {
  const dir = await mkdtemp(join(tmpdir(), "as-tray-"));
  const binary = join(dir, "agent-sessions-tray");
  await writeFile(binary, "binary", { mode: 0o644 });
  assert.equal(await executableTray(binary, join(dir, "fallback"), "linux"), binary);
  assert.equal(await mode(binary), 0o755);
});

test("a Linux helper that cannot be made executable is copied", async () => {
  const dir = await mkdtemp(join(tmpdir(), "as-tray-"));
  const binary = join(dir, "ext", "agent-sessions-tray");
  await mkdir(join(dir, "ext"));
  await writeFile(binary, "binary", { mode: 0o644 });
  const readOnly = async (path: string, m: number) => {
    if (path.startsWith(join(dir, "ext"))) throw new Error("EROFS");
    await chmod(path, m);
  };
  const copy = await executableTray(binary, join(dir, "fallback"), "linux", readOnly);
  assert.equal(copy, join(dir, "fallback", "agent-sessions-tray"));
  assert.equal(await readFile(copy, "utf8"), "binary");
  assert.equal(await mode(copy), 0o755);
});

test("on macOS the executable inside the bundle gets the bit and the bundle is what runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "as-tray-"));
  const bundle = await fakeBundle(join(dir, "ext"));
  assert.equal(await executableTray(bundle, join(dir, "fallback"), "darwin"), bundle);
  assert.equal(await mode(join(bundle, "Contents", "MacOS", "agent-sessions-tray")), 0o755);
});

test("on macOS a bundle in a read-only folder is copied whole, over an older copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "as-tray-"));
  const bundle = await fakeBundle(join(dir, "ext"));
  // The copy of an earlier version, with a file the new bundle does not have.
  const stale = await fakeBundle(join(dir, "fallback"));
  await writeFile(join(stale, "Contents", "stale"), "old");
  await writeFile(join(stale, "Contents", "Info.plist"), "old plist");
  const readOnly = async (path: string, m: number) => {
    if (path.startsWith(join(dir, "ext"))) throw new Error("EROFS");
    await chmod(path, m);
  };
  const copy = await executableTray(bundle, join(dir, "fallback"), "darwin", readOnly);
  assert.equal(copy, stale);
  assert.equal(await readFile(join(copy, "Contents", "Info.plist"), "utf8"), "plist");
  assert.equal(await readFile(join(copy, "Contents", "_CodeSignature", "CodeResources"), "utf8"), "seal");
  assert.equal(await mode(join(copy, "Contents", "MacOS", "agent-sessions-tray")), 0o755);
  await assert.rejects(stat(join(copy, "Contents", "stale")));
});
