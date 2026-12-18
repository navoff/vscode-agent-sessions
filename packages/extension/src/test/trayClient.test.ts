import { test } from "node:test";
import assert from "node:assert/strict";
import type { UriRequest } from "../tray/uriRequest.js";
import { ACK_TIMEOUT_MS, encodeTrayMessage, HELLO_GRACE_MS, parseTrayBuild, parseTrayReply, TrayClient, trayBinaryPath, trayBuildPath, trayLogPath, trayPlatform, traySocketPath, vscodeCliPath, type TraySocket, type TrayState } from "../tray/trayClient.js";

class FakeSocket implements TraySocket {
  lines: string[] = [];
  closeCb: (() => void) | undefined;
  lineCb: ((line: string) => void) | undefined;
  ended = false;
  write(line: string) { this.lines.push(line); }
  onLine(cb: (line: string) => void) { this.lineCb = cb; }
  onClose(cb: () => void) { this.closeCb = cb; }
  end() { this.ended = true; }
}

interface Harness {
  client: TrayClient;
  sockets: FakeSocket[];
  spawns: number;
  log: string[];
  available: boolean;
  /** Whether a spawned helper comes up. */
  spawnWorks: boolean;
  clock: number;
  actions: UriRequest[];
  /** Waits of at least `hold` ms that have not been let go; shorter ones are over at once. */
  held: { ms: number; release: () => void }[];
}

function harness(opts: { binary?: string | undefined; available?: boolean; ownBuild?: number; hold?: number } = {}): Harness {
  const h: Harness = { sockets: [], spawns: 0, log: [], available: opts.available ?? true, spawnWorks: true, clock: 1_000_000, actions: [], held: [] } as unknown as Harness;
  const hold = opts.hold ?? Infinity;
  h.client = new TrayClient({
    socketPath: "/tmp/t.sock",
    binaryPath: "binary" in opts ? opts.binary : "/ext/dist/tray/linux-amd64/agent-sessions-tray",
    ownBuild: opts.ownBuild,
    connect: async () => {
      if (!h.available) throw new Error("ECONNREFUSED");
      const s = new FakeSocket();
      h.sockets.push(s);
      return s;
    },
    spawn: async () => {
      h.spawns++;
      h.available = h.spawnWorks;
    },
    log: (l) => h.log.push(l),
    onAction: (req) => h.actions.push(req),
    now: () => h.clock,
    sleep: (ms) => (ms >= hold ? new Promise<void>((release) => h.held.push({ ms, release })) : Promise.resolve()),
  });
  return h;
}

/** Lets the promise callbacks queued so far run. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

// What the helper's encodeHello and encodeShown write (protocol_test.go has the same strings).
const HELLO = `{"type":"hello","build":1766000000,"commit":"abc1234"}`;
const SHOWN_OK = `{"type":"shown","id":"1","ok":true}`;
const SHOWN_DENIED = `{"type":"shown","id":"1","ok":false,"error":"notifications are turned off","reason":"denied"}`;
const note = { title: "A", body: "b", session: { machine: "local", agent: "claude", id: "a" } };

const stateLine = (s: TrayState) => encodeTrayMessage({ type: "state", actions: true, ...s });

const state: TrayState = { scheme: "vscode", sessions: [{ machine: "local", machineName: "This machine", agent: "claude", id: "a", title: "A" }] };

test("encodes one JSON object per line", () => {
  const line = stateLine(state);
  assert.ok(line.endsWith("\n"));
  assert.equal(JSON.parse(line).sessions[0].id, "a");
});

test("connects to a running helper and sends the state", async () => {
  const h = harness();
  await h.client.setState(state);
  assert.equal(h.spawns, 0);
  assert.equal(h.client.connected, true);
  assert.deepEqual(h.sockets[0].lines, [stateLine(state)]);
});

test("starts the helper when nothing listens, then sends the state", async () => {
  const h = harness({ available: false });
  await h.client.setState(state);
  assert.equal(h.spawns, 1);
  assert.equal(h.client.connected, true);
  assert.equal(h.sockets[0].lines.length, 1);
});

test("gives up when the helper never answers and retries a minute later", async () => {
  const h = harness({ available: false });
  h.client = new TrayClient({
    socketPath: "/tmp/t.sock",
    binaryPath: "/bin/tray",
    connect: async () => { throw new Error("ECONNREFUSED"); },
    spawn: async () => { h.spawns++; },
    log: (l) => h.log.push(l),
    now: () => h.clock,
    sleep: async () => {},
  });
  await h.client.setState(state);
  assert.equal(h.spawns, 1);
  assert.equal(h.client.connected, false);
  assert.equal(h.log.length, 1);
  await h.client.setState(state);
  assert.equal(h.spawns, 1, "no second attempt within a minute");
  h.clock += 61_000;
  await h.client.setState(state);
  assert.equal(h.spawns, 2);
  assert.equal(h.log.length, 1, "the failure is logged once");
});

test("a closed socket makes the client disconnected; notify then reports false", async () => {
  const h = harness();
  await h.client.setState(state);
  assert.equal(await h.client.notify(note), true);
  assert.equal(h.sockets[0].lines.length, 2);
  h.sockets[0].closeCb?.();
  assert.equal(h.client.connected, false);
  assert.equal(await h.client.notify(note), false);
  assert.deepEqual(await h.client.deliver(note), { ok: false, why: "no-helper" });
});

test("disabling ends the socket and stops connecting", async () => {
  const h = harness();
  await h.client.setState(state);
  h.client.setEnabled(false);
  assert.equal(h.sockets[0].ended, true);
  assert.equal(h.client.connected, false);
  await h.client.setState(state);
  assert.equal(h.sockets.length, 1);
});

test("without a binary nothing is spawned or connected", async () => {
  const h = harness({ binary: undefined });
  await h.client.setState(state);
  assert.equal(h.spawns, 0);
  assert.equal(h.sockets.length, 0);
});

test("socket path lives in the private directory of the shared daemon", () => {
  assert.equal(traySocketPath({ XDG_RUNTIME_DIR: "/run/user/1000" }, "/home/u", "linux"), "/run/user/1000/agent-sessions/tray.sock");
  assert.equal(traySocketPath({}, "/home/u", "linux"), "/home/u/.local/share/agent-sessions/tray.sock");
});

test("on macOS the socket path is fixed, whatever XDG_RUNTIME_DIR says", () => {
  // The helper's defaultSocketPath gives the same path (logfile_test.go).
  assert.equal(traySocketPath({ XDG_RUNTIME_DIR: "/run/user/1000" }, "/Users/u", "darwin"), "/Users/u/.local/share/agent-sessions/tray.sock");
  assert.equal(traySocketPath({}, "/Users/u", "darwin"), "/Users/u/.local/share/agent-sessions/tray.sock");
  assert.equal(trayLogPath("/Users/u/.local/share/agent-sessions/tray.sock"), "/Users/u/.local/share/agent-sessions/tray.log");
});

test("an unchanged state is not written again on the same socket", async () => {
  const h = harness();
  await h.client.setState(state);
  await h.client.setState({ ...state, sessions: [...state.sessions] });
  assert.equal(h.sockets[0].lines.length, 1);
  const changed: TrayState = { scheme: "vscode", sessions: [] };
  await h.client.setState(changed);
  assert.deepEqual(h.sockets[0].lines, [stateLine(state), stateLine(changed)]);
});

test("a new socket gets the state again even when unchanged", async () => {
  const h = harness();
  await h.client.setState(state);
  h.sockets[0].closeCb?.();
  h.clock += 61_000;
  await h.client.setState(state);
  assert.equal(h.sockets.length, 2);
  assert.deepEqual(h.sockets[1].lines, [stateLine(state)]);
});

test("a summary notification carries no session", async () => {
  const h = harness();
  await h.client.setState(state);
  assert.equal(await h.client.notify({ title: "4 sessions need attention", body: "" }), true);
  assert.deepEqual(JSON.parse(h.sockets[0].lines[1]), { type: "notify", title: "4 sessions need attention", body: "" });
});

test("the helper is a binary on linux x64 and arm64 and one universal bundle on macOS", () => {
  assert.equal(trayBinaryPath("/ext", "linux", "x64"), "/ext/dist/tray/linux-amd64/agent-sessions-tray");
  assert.equal(trayBinaryPath("/ext", "linux", "arm64"), "/ext/dist/tray/linux-arm64/agent-sessions-tray");
  assert.equal(trayBinaryPath("/ext", "darwin", "arm64"), "/ext/dist/tray/darwin/AgentSessions.app");
  assert.equal(trayBinaryPath("/ext", "darwin", "x64"), "/ext/dist/tray/darwin/AgentSessions.app");
  assert.equal(trayBinaryPath("/ext", "linux", "ia32"), undefined);
  assert.equal(trayBinaryPath("/ext", "win32", "x64"), undefined);
  assert.deepEqual(["linux", "darwin", "win32"].map(trayPlatform), [true, true, false]);
});

test("the build record lies next to the helper of the platform", () => {
  assert.equal(trayBuildPath("/ext", "linux"), "/ext/dist/tray/build.json");
  assert.equal(trayBuildPath("/ext", "darwin"), "/ext/dist/tray/darwin/build.json");
  // What build-stamp.sh writes.
  assert.deepEqual(parseTrayBuild(`{"build":1766000000,"commit":"abc1234-dirty"}\n`), { build: 1766000000, commit: "abc1234-dirty" });
  assert.deepEqual(parseTrayBuild(`{"build":5}`), { build: 5, commit: "" });
  for (const bad of ["", "{", "[]", "null", `{"build":"1766000000"}`, `{"commit":"abc"}`]) assert.equal(parseTrayBuild(bad), undefined, bad);
});

test("dispose during a connect attempt ends the late socket and sends nothing", async () => {
  const late = new FakeSocket();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const client = new TrayClient({
    socketPath: "/tmp/t.sock",
    binaryPath: "/bin/tray",
    connect: async () => { await gate; return late; },
    spawn: async () => {},
    log: () => {},
    sleep: async () => {},
  });
  const pending = client.setState(state);
  client.dispose();
  release();
  await pending;
  assert.equal(client.connected, false);
  assert.equal(late.ended, true);
  assert.deepEqual(late.lines, []);
});

test("turning the tray back on retries without waiting for the rate limit", async () => {
  const h = harness({ available: false });
  let spawns = 0;
  h.client = new TrayClient({
    socketPath: "/tmp/t.sock",
    binaryPath: "/bin/tray",
    connect: async () => { throw new Error("ECONNREFUSED"); },
    spawn: async () => { spawns++; },
    log: () => {},
    now: () => h.clock,
    sleep: async () => {},
  });
  await h.client.setState(state);
  assert.equal(spawns, 1);
  h.client.setEnabled(false);
  h.client.setEnabled(true);
  await h.client.setState(state);
  assert.equal(spawns, 2);
});

test("vscodeCliPath finds the CLI next to the app root", () => {
  const root = "/usr/share/code/resources/app";
  assert.equal(vscodeCliPath(root, "vscode", () => true), "/usr/share/code/bin/code");
  assert.equal(vscodeCliPath(root, "vscode", () => false), undefined);
  assert.equal(vscodeCliPath("/opt/vscodium/resources/app", "vscodium", () => true), "/opt/vscodium/bin/codium");
  assert.equal(vscodeCliPath(root, "cursor", () => true), undefined);
});

test("clicks the helper hands back reach onAction; other lines are logged", async () => {
  const h = harness();
  await h.client.setState(state);
  h.sockets[0].lineCb?.(`{"type":"open","session":{"machine":"local","agent":"claude","id":"a"}}`);
  h.sockets[0].lineCb?.(`{"type":"show"}`);
  h.sockets[0].lineCb?.(`{"type":"bogus"}`);
  assert.deepEqual(h.actions, [{ kind: "open", machineId: "local", agent: "claude", id: "a" }, { kind: "show" }]);
  assert.equal(h.log.length, 1);
  assert.match(h.log[0], /ignoring line: \{"type":"bogus"\}/);
});

test("lines of a dropped socket are ignored", async () => {
  const h = harness();
  await h.client.setState(state);
  h.sockets[0].closeCb?.();
  h.sockets[0].lineCb?.(`{"type":"show"}`);
  assert.deepEqual(h.actions, []);
});

test("hello and shown lines of the helper are told from clicks and from garbage", () => {
  assert.deepEqual(parseTrayReply(HELLO), { type: "hello", build: 1766000000, commit: "abc1234" });
  assert.deepEqual(parseTrayReply(SHOWN_OK), { type: "shown", id: "1", ok: true, error: undefined, reason: undefined });
  assert.deepEqual(parseTrayReply(SHOWN_DENIED), { type: "shown", id: "1", ok: false, error: "notifications are turned off", reason: "denied" });
  for (const bad of ["", "{", "null", `{"type":"show"}`, `{"type":"hello"}`, `{"type":"hello","build":"new"}`, `{"type":"shown","id":1,"ok":true}`, `{"type":"shown","id":"1"}`]) {
    assert.equal(parseTrayReply(bad), undefined, bad);
  }
});

test("a helper that said hello is asked for an answer, and its answer decides", async () => {
  const h = harness({ hold: ACK_TIMEOUT_MS });
  await h.client.setState(state);
  h.sockets[0].lineCb?.(HELLO);
  assert.deepEqual(h.client.helperBuild, { build: 1766000000, commit: "abc1234" });
  const shown = h.client.deliver(note);
  await tick();
  assert.deepEqual(JSON.parse(h.sockets[0].lines[1]), { type: "notify", id: "1", ...note });
  h.sockets[0].lineCb?.(SHOWN_OK);
  assert.deepEqual(await shown, { ok: true, confirmed: true });

  const refused = h.client.deliver(note);
  await tick();
  assert.equal(JSON.parse(h.sockets[0].lines[2]).id, "2");
  // An answer to another notification is not this one's.
  h.sockets[0].lineCb?.(SHOWN_DENIED);
  h.sockets[0].lineCb?.(SHOWN_DENIED.replace(`"id":"1"`, `"id":"2"`));
  assert.deepEqual(await refused, { ok: false, why: "refused", reason: "denied", error: "notifications are turned off" });
  assert.equal(await (async () => { const p = h.client.notify(note); await tick(); h.sockets[0].lineCb?.(`{"type":"shown","id":"3","ok":false,"error":"x"}`); return p; })(), false);
  assert.equal(h.log.filter((l) => l.includes("ignoring line")).length, 0);
});

test("a notification the helper does not answer in time counts as not shown", async () => {
  const h = harness({ hold: ACK_TIMEOUT_MS });
  await h.client.setState(state);
  h.sockets[0].lineCb?.(HELLO);
  const pending = h.client.deliver(note);
  await tick();
  assert.deepEqual(h.held.map((w) => w.ms), [ACK_TIMEOUT_MS]);
  h.held[0].release();
  assert.deepEqual(await pending, { ok: false, why: "no-answer" });
  // The late answer is dropped without a word.
  h.sockets[0].lineCb?.(SHOWN_OK);
  assert.equal(h.log.filter((l) => l.includes("ignoring line")).length, 0);
});

test("a helper that goes away before it answers counts as not shown", async () => {
  const h = harness({ hold: ACK_TIMEOUT_MS });
  await h.client.setState(state);
  h.sockets[0].lineCb?.(HELLO);
  const pending = h.client.notify(note);
  await tick();
  h.sockets[0].closeCb?.();
  assert.equal(await pending, false);
});

test("a helper without a hello gets no id and its silence counts as shown", async () => {
  const h = harness({ hold: ACK_TIMEOUT_MS });
  await h.client.setState(state);
  assert.deepEqual(await h.client.deliver(note), { ok: true, confirmed: false });
  assert.deepEqual(JSON.parse(h.sockets[0].lines[1]), { type: "notify", ...note });
  assert.equal(h.held.length, 0, "nothing waits for an answer");
  assert.equal(h.client.helperBuild, undefined);
});

test("a notification sent right after connecting waits for the hello", async () => {
  const h = harness({ hold: HELLO_GRACE_MS });
  await h.client.setState(state);
  const pending = h.client.deliver(note);
  await tick();
  assert.equal(h.sockets[0].lines.length, 1, "not sent before the helper is known");
  assert.deepEqual(h.held.map((w) => w.ms), [HELLO_GRACE_MS]);
  h.sockets[0].lineCb?.(HELLO);
  await tick();
  assert.equal(JSON.parse(h.sockets[0].lines[1]).id, "1");
  h.sockets[0].lineCb?.(SHOWN_OK);
  assert.deepEqual(await pending, { ok: true, confirmed: true });

  // No hello within the grace: a helper of 0.4.x, as before.
  const old = harness({ hold: HELLO_GRACE_MS });
  await old.client.setState(state);
  const silent = old.client.deliver(note);
  await tick();
  old.held[0].release();
  assert.deepEqual(await silent, { ok: true, confirmed: false });
  // Later notifications do not wait again.
  old.clock += HELLO_GRACE_MS;
  assert.deepEqual(await old.client.deliver(note), { ok: true, confirmed: false });
  assert.equal(old.held.length, 1);
});

const QUIT = encodeTrayMessage({ type: "quit" });
const helloOf = (build: number) => `{"type":"hello","build":${build},"commit":"c${build}"}`;

test("an older helper is told to quit and replaced once its socket closes", async () => {
  const h = harness({ ownBuild: 200 });
  await h.client.setState(state);
  h.sockets[0].lineCb?.(helloOf(100));
  assert.deepEqual(h.sockets[0].lines, [stateLine(state), QUIT]);
  assert.equal(h.spawns, 0, "the new helper waits for the old one to go");
  assert.equal(h.client.connected, true);
  // The old helper exits: its socket closes and nothing listens.
  h.available = false;
  h.sockets[0].closeCb?.();
  await tick();
  assert.equal(h.spawns, 1);
  assert.equal(h.sockets.length, 2);
  assert.equal(h.client.connected, true);
  assert.deepEqual(h.sockets[1].lines, [stateLine(state)], "the new helper gets the state");
  h.sockets[1].lineCb?.(helloOf(200));
  assert.deepEqual(h.sockets[1].lines, [stateLine(state)]);
});

test("a helper of the same or a newer build is left alone", async () => {
  for (const build of [200, 300]) {
    const h = harness({ ownBuild: 200 });
    await h.client.setState(state);
    h.sockets[0].lineCb?.(helloOf(build));
    assert.deepEqual(h.sockets[0].lines, [stateLine(state)], `build ${build}`);
  }
  // A build without a record of its own helper replaces nothing.
  const h = harness();
  await h.client.setState(state);
  h.sockets[0].lineCb?.(helloOf(1));
  assert.deepEqual(h.sockets[0].lines, [stateLine(state)]);
});

test("an older helper that comes back is not told to quit again", async () => {
  const h = harness({ ownBuild: 200 });
  await h.client.setState(state);
  h.sockets[0].lineCb?.(helloOf(100));
  // A window of the older extension restarts its helper before ours is up.
  h.sockets[0].closeCb?.();
  await tick();
  assert.equal(h.spawns, 0);
  assert.equal(h.sockets.length, 2);
  h.sockets[1].lineCb?.(helloOf(100));
  assert.deepEqual(h.sockets[1].lines, [stateLine(state)]);
  assert.equal(h.log.filter((l) => l.includes("asking the older helper to quit")).length, 1);
  assert.equal(h.log.filter((l) => l.includes("came back")).length, 1);
  assert.equal(h.client.connected, true);
});

test("a replacement that does not come up is not tried in a loop", async () => {
  const h = harness({ ownBuild: 200 });
  await h.client.setState(state);
  h.sockets[0].lineCb?.(helloOf(100));
  h.available = false;
  h.spawnWorks = false;
  h.sockets[0].closeCb?.();
  await tick();
  assert.equal(h.spawns, 1);
  assert.equal(h.client.connected, false);
  await h.client.setState(state);
  assert.equal(h.spawns, 1, "the next attempt waits for the retry interval");
  h.clock += 61_000;
  h.spawnWorks = true;
  await h.client.setState(state);
  assert.equal(h.spawns, 2);
  assert.equal(h.client.connected, true);
});

test("a tray turned off while the older helper quits starts nothing", async () => {
  const h = harness({ ownBuild: 200 });
  await h.client.setState(state);
  h.sockets[0].lineCb?.(helloOf(100));
  h.client.setEnabled(false);
  h.available = false;
  h.sockets[0].closeCb?.();
  await tick();
  assert.equal(h.spawns, 0);
  assert.equal(h.sockets.length, 1);
});

test("retry connects at once after a failed attempt", async () => {
  const h = harness({ available: false });
  h.spawnWorks = false;
  await h.client.setState(state);
  assert.equal(h.client.connected, false);
  h.spawnWorks = true;
  await h.client.setState(state);
  assert.equal(h.spawns, 1, "setState waits for the retry interval");
  await h.client.retry();
  assert.equal(h.spawns, 2);
  assert.equal(h.client.connected, true);
  await h.client.retry();
  assert.equal(h.spawns, 2);
});
