import { test } from "node:test";
import assert from "node:assert/strict";
import { APP_ACTIVATION_TIMEOUT_MS, appActivation, appActivator, appBundlePath, runProcess } from "../tray/appActivation.js";

test("the application bundle is the nearest ancestor of the app root named *.app", () => {
  assert.equal(appBundlePath("/Applications/Visual Studio Code.app/Contents/Resources/app"), "/Applications/Visual Studio Code.app");
  assert.equal(appBundlePath("/Users/u/My Apps/Visual Studio Code 2.app/Contents/Resources/app"), "/Users/u/My Apps/Visual Studio Code 2.app");
  assert.equal(appBundlePath("/Applications/Visual Studio Code - Insiders.app/Contents/Resources/app"), "/Applications/Visual Studio Code - Insiders.app");
  assert.equal(appBundlePath("/Applications/VSCodium.app/Contents/Resources/app"), "/Applications/VSCodium.app");
  assert.equal(appBundlePath("/Applications/Cursor.app/Contents/Resources/app/"), "/Applications/Cursor.app");
  // A bundle inside another one: the inner one is the application that runs.
  assert.equal(appBundlePath("/Applications/Wrapper.app/Contents/Resources/Code.app/Contents/Resources/app"), "/Applications/Wrapper.app/Contents/Resources/Code.app");
});

test("an app root with no bundle above it has no application bundle", () => {
  assert.equal(appBundlePath("/Users/u/vscode/Contents/Resources/app"), undefined);
  assert.equal(appBundlePath("/usr/share/code/resources/app"), undefined);
  assert.equal(appBundlePath("/opt/tools/.app/resources/app"), undefined);
  assert.equal(appBundlePath("/Applications/Code.app"), undefined);
  assert.equal(appBundlePath("Code.app/Contents/Resources/app"), undefined);
  assert.equal(appBundlePath("C:\\Programs\\Code.app\\resources\\app"), undefined);
  assert.equal(appBundlePath(""), undefined);
});

test("VS Code is made active through open on macOS only, and not in a remote window", () => {
  const mac = "/Applications/Visual Studio Code.app/Contents/Resources/app";
  assert.deepEqual(appActivation(mac, "darwin", undefined), { command: "/usr/bin/open", args: ["-a", "/Applications/Visual Studio Code.app"] });
  assert.equal(appActivation(mac, "darwin", "ssh-remote"), undefined);
  assert.equal(appActivation("/Users/u/vscode/out", "darwin", undefined), undefined);
  assert.equal(appActivation("/usr/share/code/resources/app", "linux", undefined), undefined);
  // Not even with a folder on Linux that looks like a bundle.
  assert.equal(appActivation("/home/u/Code.app/resources/app", "linux", undefined), undefined);
  assert.equal(appActivation(mac, "win32", undefined), undefined);
});

test("the activator runs the command with a timeout and waits for it", async () => {
  const runs: unknown[][] = [];
  let finish = () => {};
  const activate = appActivator({ command: "/usr/bin/open", args: ["-a", "/Applications/Cursor.app"] }, () => assert.fail("nothing to log"), (command, args, timeoutMs) => {
    runs.push([command, args, timeoutMs]);
    return new Promise<void>((resolve) => { finish = resolve; });
  });
  let done = false;
  const activated = activate().then(() => { done = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(done, false);
  finish();
  await activated;
  assert.deepEqual(runs, [["/usr/bin/open", ["-a", "/Applications/Cursor.app"], APP_ACTIVATION_TIMEOUT_MS]]);
});

test("a failing activation never rejects and is logged once", async () => {
  const lines: string[] = [];
  let runs = 0;
  const activate = appActivator({ command: "/usr/bin/open", args: ["-a", "/Applications/Cursor.app"] }, (line) => lines.push(line), async () => {
    runs++;
    throw new Error("no answer in 2000 ms");
  });
  await activate();
  await activate();
  assert.equal(runs, 2);
  assert.deepEqual(lines, ["[uri] bringing VS Code in front of other applications failed: no answer in 2000 ms"]);
});

test("without a command the activator runs nothing", async () => {
  const activate = appActivator(appActivation("/usr/share/code/resources/app", "linux", undefined), () => assert.fail("nothing to log"), () => assert.fail("nothing to run"));
  await activate();
});

test("a command that fails, hangs or does not exist is reported, not waited for", async () => {
  await runProcess(process.execPath, ["-e", ""], 10_000);
  await assert.rejects(runProcess(process.execPath, ["-e", "console.error('Unable to find application'); process.exit(1)"], 10_000), /^Error: Unable to find application$/);
  await assert.rejects(runProcess(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], 200), /^Error: no answer in 200 ms$/);
  await assert.rejects(runProcess("/nonexistent/open", ["-a", "/Applications/Cursor.app"], 10_000), /ENOENT/);
});
