import { execFile } from "node:child_process";
import { posix } from "node:path";

/** `open` answers in a fraction of a second; a request must not wait longer for it than this. */
export const APP_ACTIVATION_TIMEOUT_MS = 2_000;

/**
 * The macOS application bundle that holds VS Code's `appRoot`
 * (`<bundle>.app/Contents/Resources/app`): the nearest ancestor directory
 * whose name ends in `.app`. Insiders, VSCodium, Cursor and the like differ
 * only in the name of the bundle. Undefined when no ancestor is a bundle, as
 * on Linux.
 */
export function appBundlePath(appRoot: string): string | undefined {
  // A macOS path is a POSIX one, whatever system this runs on.
  if (!posix.isAbsolute(appRoot)) return undefined;
  let dir = posix.dirname(appRoot);
  for (;;) {
    if (/.\.app$/i.test(posix.basename(dir))) return dir;
    const parent = posix.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The command that makes VS Code the active application, or undefined where
 * none is to be run. Only macOS needs one: there `open -a` on the bundle of
 * an application that already runs starts nothing and brings it in front of
 * the other applications. In a remote window the extension runs on the
 * remote host, whose `appRoot` is not the application on the user's screen.
 */
export function appActivation(appRoot: string, platform: string, remoteName: string | undefined): { command: string; args: string[] } | undefined {
  if (platform !== "darwin" || remoteName !== undefined) return undefined;
  const bundle = appBundlePath(appRoot);
  return bundle === undefined ? undefined : { command: "/usr/bin/open", args: ["-a", bundle] };
}

/** Runs a command to its end; rejects with what it wrote to stderr, or with why it did not end well. */
export function runProcess(command: string, args: string[], timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs }, (err, _stdout, stderr) => {
      if (!err) resolve();
      else reject(new Error(String(stderr).trim() || (err.killed ? `no answer in ${timeoutMs} ms` : String(err))));
    });
  });
}

/**
 * Runs `launch` each time it is called and waits for it to end; does nothing
 * without one. It never rejects: what it serves, opening a session, goes on
 * whether or not the application came to the front. Only the first failure
 * is logged, the next ones would say the same on every click.
 */
export function appActivator(
  launch: { command: string; args: string[] } | undefined,
  log: (line: string) => void,
  run: (command: string, args: string[], timeoutMs: number) => Promise<void> = runProcess,
): () => Promise<void> {
  let failureLogged = false;
  return async () => {
    if (!launch) return;
    try {
      await run(launch.command, launch.args, APP_ACTIVATION_TIMEOUT_MS);
    } catch (err) {
      if (failureLogged) return;
      failureLogged = true;
      log(`[uri] bringing VS Code in front of other applications failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}
