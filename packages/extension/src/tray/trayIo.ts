import { execFile, spawn as spawnProcess } from "node:child_process";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { chmod, copyFile, cp, mkdir, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { ensurePrivateDir } from "../connection/sharedDaemon.js";
import { DARWIN_TRAY_EXECUTABLE, type TrayClientOptions, type TraySocket } from "./trayClient.js";

/**
 * Makes the helper executable in place, or as a copy under `fallbackDir`
 * when the extension's folder cannot be written to; returns the path to
 * run. On macOS `helper` is the application bundle: the executable inside
 * gets the bit, and it is the whole bundle that is copied, with its
 * signature.
 */
export async function executableTray(
  helper: string,
  fallbackDir: string,
  platform: string = process.platform,
  setMode: (path: string, mode: number) => Promise<void> = chmod,
): Promise<string> {
  const executable = (path: string) => (platform === "darwin" ? join(path, DARWIN_TRAY_EXECUTABLE) : path);
  try {
    await setMode(executable(helper), 0o755);
    return helper;
  } catch {
    const copy = join(fallbackDir, basename(helper));
    await mkdir(fallbackDir, { recursive: true });
    if (platform === "darwin") {
      // A file left from the bundle of an earlier version would break the signature.
      await rm(copy, { recursive: true, force: true });
      await cp(helper, copy, { recursive: true });
    } else {
      await copyFile(helper, copy);
    }
    await setMode(executable(copy), 0o755);
    return copy;
  }
}

/**
 * The command that starts the helper. On macOS it goes through `open`:
 * macOS gives notifications only to an application it started itself from
 * its bundle. `-g` keeps VS Code in front; `-n` starts a new instance even
 * when macOS still lists the one that has just quit to be replaced (a second
 * helper finds the socket taken and leaves at once).
 */
export function trayLaunch(helper: string, socketPath: string, platform: string): { command: string; args: string[] } {
  if (platform === "darwin") return { command: "/usr/bin/open", args: ["-n", "-g", "-a", helper, "--args", "--socket", socketPath] };
  return { command: helper, args: ["--socket", socketPath] };
}

export function nodeTrayIo(fallbackDir: string, log: (line: string) => void, platform: string = process.platform): Pick<TrayClientOptions, "connect" | "spawn"> {
  let spawnErrorLogged = false;
  const spawnFailed = (reason: string) => {
    if (spawnErrorLogged) return;
    spawnErrorLogged = true;
    log(`[tray] helper failed to start: ${reason}`);
  };
  return {
    connect: (path) =>
      new Promise<TraySocket>((resolve, reject) => {
        const sock = createConnection(path);
        sock.once("connect", () => {
          sock.removeListener("error", reject);
          sock.setEncoding("utf8");
          sock.on("error", (err) => log(`[tray] socket error: ${String(err)}`));
          const closeCbs: (() => void)[] = [];
          const lineCbs: ((line: string) => void)[] = [];
          const rl = createInterface({ input: sock });
          // readline re-emits socket errors; the socket's own handler logs them.
          rl.on("error", () => {});
          rl.on("line", (line) => {
            if (line.trim()) lineCbs.forEach((cb) => cb(line));
          });
          sock.on("close", () => closeCbs.forEach((cb) => cb()));
          resolve({
            write: (line) => void sock.write(line),
            onLine: (cb) => void lineCbs.push(cb),
            onClose: (cb) => void closeCbs.push(cb),
            end: () => sock.end(),
          });
        });
        sock.once("error", reject);
      }),
    spawn: async (binary, socketPath) => {
      const exe = await executableTray(binary, fallbackDir, platform);
      // The helper refuses a directory that other users could write to as well.
      await ensurePrivateDir(dirname(socketPath));
      const { command, args } = trayLaunch(exe, socketPath, platform);
      if (platform === "darwin") {
        // `open` returns as soon as macOS took the request; what it says when
        // it refuses is the only trace of a bundle macOS would not start.
        execFile(command, args, { timeout: 10_000 }, (err, _stdout, stderr) => {
          if (err) spawnFailed(`${String(stderr).trim() || String(err)}`);
        });
        return;
      }
      const child = spawnProcess(command, args, { detached: true, stdio: "ignore" });
      child.on("error", (err) => spawnFailed(String(err)));
      child.unref();
    },
  };
}
