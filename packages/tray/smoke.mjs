// Starts a built tray helper on a socket of its own and talks to it the way
// a VS Code window does: waits for its hello, sends a state and a
// notification, waits for the answer (shown or refused, either is fine: on a
// build machine nobody grants the permission), checks that the helper is
// still there a few seconds later, and tells it to quit. Catches a helper
// that crashes on start or on its first notification, and leaves what the
// system said in the helper's log, which is printed at the end.
//
// When the answer is that the system has not been asked for the permission
// yet (macOS, first start of a bundle), the helper has asked for it just
// now. The window then stays connected and waits for the helper to log what
// became of that request, takes pictures of the screen meanwhile, and sends
// a second notification to learn what the state has become. Nothing the
// system does about the permission fails the test; a helper that goes away
// or stops answering does.
//
//   node smoke.mjs --helper <binary or AgentSessions.app> [--dir <private directory>]
//                  [--screenshot <png>] [--permission-wait <seconds>]
//
// A bundle is started through `open`, as the extension does on macOS. The
// socket and tray.log go to --dir (default: a new temporary directory).
//
// With --screenshot the screen is captured while the helper runs (macOS
// only, failure is not an error): once into <png>, or, while waiting for the
// permission request, twice into <name>-2s.png and <name>-10s.png, that long
// after the refusal. SMOKE_SCREENCAPTURE names another program to run as
// `<program> -x <png>` instead of screencapture, on any system; it is there
// for trying the script out away from macOS.
//
// --permission-wait is how long to wait for the outcome of the permission
// request (default 30; 0 skips the wait and the second notification).
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { createInterface } from "node:readline";

const CONNECT_MS = 20_000;
const HELLO_MS = 5_000;
const SHOWN_MS = 15_000;
const ALIVE_MS = 3_000;
const QUIT_MS = 10_000;
const PERMISSION_WAIT_S = 30;
const POLL_MS = 250;
// After the refusal: a prompt may take a moment to slide in.
const SHOT_AFTER_S = [2, 10];
const SHOT_MS = 15_000;
// What notify_darwin.m logs when macOS answers the request for the permission.
const REQUEST_OUTCOME = "notification permission request";

function option(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const helper = option("helper");
if (!helper) {
  console.error(
    "usage: node smoke.mjs --helper <binary or AgentSessions.app> [--dir <directory>] [--screenshot <png>] [--permission-wait <seconds>]",
  );
  process.exit(2);
}
const permissionWaitMs = Number(option("permission-wait") ?? PERMISSION_WAIT_S) * 1000;
if (!Number.isFinite(permissionWaitMs) || permissionWaitMs < 0) {
  console.error("--permission-wait takes a number of seconds, 0 or more");
  process.exit(2);
}
// Every other wait at its longest, and the wait for the permission request.
const TOTAL_MS = 90_000 + permissionWaitMs;
// Kept as given: a relative directory keeps the socket path within the
// length limit of a unix socket when the directory lies deep.
const dir = option("dir") ?? mkdtempSync(join(tmpdir(), "as-smoke-"));
// The helper refuses a directory that others can enter.
mkdirSync(dir, { recursive: true, mode: 0o700 });
chmodSync(dir, 0o700);
const socketPath = join(dir, "tray.sock");
const logPath = join(dir, "tray.log");
const screenshot = option("screenshot");
const screencapture = process.env.SMOKE_SCREENCAPTURE || (process.platform === "darwin" ? "/usr/sbin/screencapture" : undefined);
// The log may be there already, from a start before this one in the same
// directory: only what this start adds to it counts.
const logStart = existsSync(logPath) ? statSync(logPath).size : 0;

const say = (line) => console.log(`smoke: ${line}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let child;

function finish(code) {
  if (existsSync(logPath)) {
    console.log(`--- ${logPath}`);
    console.log(readFileSync(logPath, "utf8").trimEnd());
    console.log("---");
  } else {
    say(`the helper wrote no log at ${logPath}`);
  }
  // Only a helper this script started itself, and only when it did not quit when told.
  if (child && child.exitCode === null && child.signalCode === null) child.kill();
  process.exit(code);
}

function fail(reason) {
  say(`FAILED: ${reason}`);
  finish(1);
}

setTimeout(() => fail(`not done after ${TOTAL_MS / 1000} s`), TOTAL_MS).unref();

function start() {
  if (helper.endsWith(".app")) {
    // The helper does not get this script's working directory from macOS.
    const args = ["-n", "-g", "-a", resolve(helper), "--args", "--socket", resolve(socketPath)];
    say(`/usr/bin/open ${args.join(" ")}`);
    execFile("/usr/bin/open", args, { timeout: 15_000 }, (err, _stdout, stderr) => {
      if (err) say(`open failed: ${String(stderr).trim() || err.message}`);
    });
    return;
  }
  say(`${resolve(helper)} --socket ${socketPath}`);
  child = spawn(resolve(helper), ["--socket", socketPath], { stdio: "ignore" });
  child.on("error", (err) => say(`the helper did not start: ${err.message}`));
  child.on("exit", (code, signal) => say(`the helper exited with ${signal ?? `code ${code}`}`));
}

function connectOnce() {
  return new Promise((done) => {
    const sock = createConnection(socketPath);
    sock.once("connect", () => done(sock));
    sock.once("error", () => done(undefined));
  });
}

async function connect() {
  const deadline = Date.now() + CONNECT_MS;
  while (Date.now() < deadline) {
    const sock = await connectOnce();
    if (sock) return sock;
    await sleep(200);
  }
  return undefined;
}

start();
const sock = await connect();
if (!sock) fail(`nothing listens on ${socketPath} after ${CONNECT_MS / 1000} s`);
say("connected");
sock.setEncoding("utf8");
sock.on("error", (err) => say(`socket error: ${err.message}`));
let closed = false;
const closeWaiters = [];
sock.on("close", () => {
  closed = true;
  closeWaiters.forEach((wake) => wake());
});

// Every line the helper sends, and those who wait for one of a type.
const lines = [];
const lineWaiters = [];
createInterface({ input: sock }).on("line", (line) => {
  if (!line.trim()) return;
  say(`< ${line}`);
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  lines.push(msg);
  lineWaiters.splice(0).forEach((check) => check());
});

// The first line of a type, and with id the first of that type with that id.
function waitFor(type, ms, id) {
  return new Promise((done) => {
    const check = () => {
      const found = lines.find((m) => m.type === type && (id === undefined || m.id === id));
      if (found) done(found);
      else lineWaiters.push(check);
    };
    check();
    setTimeout(() => done(undefined), ms);
  });
}

const send = (msg) => {
  const line = JSON.stringify(msg);
  say(`> ${line}`);
  sock.write(line + "\n");
};

const hello = await waitFor("hello", HELLO_MS);
if (!hello) fail(`no hello within ${HELLO_MS / 1000} s`);
if (typeof hello.build !== "number") fail("the hello has no build number");

// Captures the screen into file; resolves either way.
function capture(file) {
  return new Promise((done) =>
    execFile(screencapture, ["-x", resolve(file)], { timeout: SHOT_MS }, (err, _stdout, stderr) => {
      say(err ? `no screenshot: ${String(stderr).trim() || err.message}` : `screenshot in ${resolve(file)}`);
      done();
    }),
  );
}

// The complete lines this start of the helper has logged that contain text.
function logged(text) {
  if (!existsSync(logPath)) return [];
  const all = readFileSync(logPath);
  // A helper cuts a large log down when it starts; then all of it is new enough.
  const added = all.subarray(all.length >= logStart ? logStart : 0).toString("utf8");
  return added
    .split("\n")
    .slice(0, -1)
    .filter((line) => line.includes(text));
}

const describe = (shown) =>
  shown.ok ? "the system took the notification" : `the system did not show the notification: ${shown.reason ?? "?"}: ${shown.error ?? "?"}`;

const session = { machine: "local", machineName: "This machine", agent: "claude", id: "smoke-1", title: "Smoke test session" };
const notify = (id) =>
  send({ type: "notify", id, title: session.title, body: "This machine · /tmp/smoke", session: { machine: session.machine, agent: session.agent, id: session.id } });
send({ type: "state", actions: true, scheme: "vscode", sessions: [session] });
notify("smoke-1");
const shown = await waitFor("shown", SHOWN_MS);
if (!shown) fail(`no answer to the notification within ${SHOWN_MS / 1000} s`);
if (shown.id !== "smoke-1" || typeof shown.ok !== "boolean") fail("the answer is not for the notification sent");
say(describe(shown));

const asked = !shown.ok && shown.reason === "not-determined" && permissionWaitMs > 0;
if (asked) {
  // The helper has asked the system for the permission. What the system
  // shows and what it answers is what this start is for; neither is an error.
  const refusedAt = Date.now();
  say(`waiting up to ${permissionWaitMs / 1000} s for the helper to log "${REQUEST_OUTCOME} ..."`);
  const shots = [];
  if (screenshot && screencapture) {
    for (const after of SHOT_AFTER_S.filter((s) => s * 1000 <= permissionWaitMs)) {
      const ext = extname(screenshot);
      const file = `${screenshot.slice(0, screenshot.length - ext.length)}-${after}s${ext}`;
      shots.push(sleep(refusedAt + after * 1000 - Date.now()).then(() => (closed ? undefined : capture(file))));
    }
  }
  let outcome = [];
  while (!closed && Date.now() - refusedAt < permissionWaitMs) {
    outcome = logged(REQUEST_OUTCOME);
    if (outcome.length > 0) break;
    await sleep(POLL_MS);
  }
  if (closed) fail("the helper went away while its request for the permission was open");
  const waited = ((Date.now() - refusedAt) / 1000).toFixed(1);
  if (outcome.length > 0) {
    say(`the helper logged the outcome of the permission request after ${waited} s:`);
    outcome.forEach((line) => say(`  ${line}`));
  } else {
    say(`the helper logged no outcome of the permission request within ${waited} s`);
  }
  // Both pictures also when the outcome came before them.
  await Promise.all(shots);
  if (closed) fail("the helper went away while its request for the permission was open");

  notify("smoke-2");
  const second = await waitFor("shown", SHOWN_MS, "smoke-2");
  if (!second) fail(`no answer to the second notification within ${SHOWN_MS / 1000} s`);
  if (typeof second.ok !== "boolean") fail("the answer to the second notification says neither shown nor refused");
  say(`second notification: ${describe(second)}`);
}

await sleep(ALIVE_MS);
if (closed) fail("the helper went away after the notification");
say(`the helper is still there ${ALIVE_MS / 1000} s after its last answer`);

if (!asked && screenshot && screencapture) await capture(screenshot);

send({ type: "quit" });
if (!closed) {
  await new Promise((done) => {
    closeWaiters.push(done);
    setTimeout(done, QUIT_MS);
  });
}
if (!closed) fail(`the helper did not quit within ${QUIT_MS / 1000} s`);
say("the helper quit when told to");
if (await connectOnce()) fail("something still listens on the socket after quit");
if (!existsSync(logPath) || !readFileSync(logPath, "utf8").includes("started: build")) fail("the log lacks the startup record");
say("OK");
finish(0);
