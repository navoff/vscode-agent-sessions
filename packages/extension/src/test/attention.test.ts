import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionInfo } from "@agent-sessions/core";
import { SessionMarks, type KeyValueStore } from "../state/marks.js";
import { SessionStore, type SessionRow } from "../state/sessionStore.js";
import { attentionBadge, attentionRows, attentionSnapshot, AttentionTracker, BURST_LIMIT, burstTitle, gainedAttention, notificationPlan, toastText } from "../state/attention.js";

class MemStore implements KeyValueStore {
  data = new Map<string, unknown>();
  get<T>(key: string) { return this.data.get(key) as T | undefined; }
  update(key: string, value: unknown) { if (value === undefined) this.data.delete(key); else this.data.set(key, value); }
}
const s = (id: string, over: Partial<SessionInfo> = {}): SessionInfo => ({ agent: "claude", id, title: id, cwd: "/w", createdAt: 1, updatedAt: 100, status: "idle", ...over });
const row = (machineId: string, session: SessionInfo, over: Partial<SessionRow> = {}): SessionRow => ({ machineId, session, hidden: false, unread: true, pinned: false, ...over });
const never = () => false;

test("attentionRows keeps unread, visible sessions of every machine, newest first", () => {
  const rows = new Map<string, SessionRow[]>([
    ["local", [row("local", s("a", { updatedAt: 100 })), row("local", s("b", { updatedAt: 300 }), { unread: false }), row("local", s("c", { updatedAt: 200 }), { hidden: true })]],
    ["box", [row("box", s("d", { updatedAt: 250 })), row("box", s("e", { updatedAt: 400, status: "running" }))]],
  ]);
  assert.deepEqual(attentionRows(rows, never).map((r) => `${r.machineId}/${r.session.id}`), ["box/d", "local/a"]);
});

test("attentionRows leaves out sessions run outside VS Code", () => {
  const rows = new Map<string, SessionRow[]>([
    ["local", [row("local", s("cli", { client: "other", updatedAt: 300 })), row("local", s("ext", { client: "vscode", updatedAt: 200 })), row("local", s("old", { updatedAt: 100 }))]],
  ]);
  assert.deepEqual(attentionRows(rows, never).map((r) => r.session.id), ["ext", "old"]);
});

test("attentionRows drops sessions of hidden folders", () => {
  const rows = new Map<string, SessionRow[]>([["local", [row("local", s("a", { cwd: "/hidden" })), row("local", s("b", { cwd: "/w" }))]]]);
  const hidden = (machineId: string, cwd: string) => machineId === "local" && cwd === "/hidden";
  assert.deepEqual(attentionRows(rows, hidden).map((r) => r.session.id), ["b"]);
});

test("attentionBadge counts sessions and is absent at zero", () => {
  assert.equal(attentionBadge(0), undefined);
  assert.deepEqual(attentionBadge(1), { value: 1, tooltip: "1 session needs attention" });
  assert.deepEqual(attentionBadge(3), { value: 3, tooltip: "3 sessions need attention" });
});

/** A store and a tracker over the same marks; `listed` gives the store a machine's sessions and returns what waits. */
function tracked() {
  const mem = new MemStore();
  const marks = new SessionMarks(mem);
  const store = new SessionStore(marks);
  const tracker = new AttentionTracker(marks);
  const listed = (machineId: string, ...sessions: SessionInfo[]): SessionRow[] => {
    store.setMachineSessions(machineId, new Map(sessions.map((x) => [`${x.agent}:${x.id}`, x])));
    return attentionRows(new Map(store.machineIds().map((id) => [id, store.rows(id)])), never);
  };
  const announced = (rows: SessionRow[]) => tracker.toNotify(rows).map((r) => `${r.machineId}/${r.session.id}`);
  return { mem, store, tracker, listed, announced };
}

test("tracker announces a session once per updatedAt", () => {
  const { mem, listed, announced } = tracked();
  listed("local", s("a", { updatedAt: 100 }));
  const waiting = listed("local", s("a", { updatedAt: 200 }));
  assert.deepEqual(announced(waiting), ["local/a"]);
  assert.equal(mem.get("notified/local/claude:a"), 200);
  assert.deepEqual(announced(waiting), []);
});

test("tracker is quiet about more turns of a session not read since its notification", () => {
  const { mem, listed, announced } = tracked();
  listed("local", s("a", { updatedAt: 100 }));
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 200 }))), ["local/a"]);
  // It works in a loop: at work again, done again, and nobody has looked.
  assert.deepEqual(listed("local", s("a", { updatedAt: 250, status: "running" })), []);
  for (const updatedAt of [300, 400, 500]) {
    const waiting = listed("local", s("a", { updatedAt }));
    assert.deepEqual(waiting.map((r) => r.session.id), ["a"], "it still waits: the badge and the tray count it");
    assert.deepEqual(announced(waiting), []);
  }
  assert.equal(mem.get("notified/local/claude:a"), 200);
});

test("tracker announces a session again once it was read and finished another turn", () => {
  const { store, listed, announced } = tracked();
  listed("local", s("a", { updatedAt: 100 }));
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 200 }))), ["local/a"]);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 300 }))), []);
  store.markRead("local", s("a", { updatedAt: 300 }), 350);
  assert.deepEqual(listed("local", s("a", { updatedAt: 300 })), []);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 400 }))), ["local/a"]);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 500 }))), [], "quiet again until the next read");
  // Read at the very moment of the notification mark counts as read.
  store.markRead("local", s("a", { updatedAt: 500 }), 400);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 600 }))), ["local/a"]);
});

test("a session watched while it works again is announced when it finishes", () => {
  const { store, listed, announced } = tracked();
  listed("local", s("a", { updatedAt: 100 }), s("b", { updatedAt: 100 }));
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 200 }), s("b", { updatedAt: 200 }))), ["local/a", "local/b"]);
  // Both start again by themselves; a running session is not unread.
  listed("local", s("a", { updatedAt: 300, status: "running" }), s("b", { updatedAt: 300, status: "running" }));
  const [a, b] = store.rows("local");
  assert.deepEqual([a.unread, b.unread], [false, false]);
  assert.deepEqual([store.awaitsRead(a), store.awaitsRead(b)], [true, true]);
  // The user looks at the tab of `a` only (see markViewedRead in extension.ts).
  store.markRead("local", a.session, 350);
  assert.equal(store.awaitsRead(store.rows("local")[0]), false);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 400 }), s("b", { updatedAt: 400 }))), ["local/a"]);
});

test("tracker is quiet about a session marked unread by hand, also after more turns, until it is read", () => {
  const { store, listed, announced } = tracked();
  const a = s("a", { updatedAt: 100 });
  listed("local", a);
  store.markUnread("local", a);
  const rows = store.rows("local");
  assert.equal(rows[0].unread, true);
  assert.deepEqual(announced(rows), []);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 200 }))), []);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 300 }))), []);
  store.markRead("local", s("a", { updatedAt: 300 }), 350);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 400 }))), ["local/a"]);
});

test("a session the user sent a prompt to is announced again without being read here", () => {
  // The session lives in the sidebar of its agent: no tab of it is ever seen, nobody clicks it in the list.
  const { mem, store, listed, announced } = tracked();
  listed("local", s("a", { updatedAt: 100, lastPromptAt: 50 }));
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 200, lastPromptAt: 50 }))), ["local/a"]);
  // The user types the next prompt at 250; the turn it starts ends at 300.
  assert.deepEqual(listed("local", s("a", { updatedAt: 260, lastPromptAt: 250, status: "running" })), []);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 300, lastPromptAt: 250 }))), ["local/a"]);
  assert.equal(mem.get("notified/local/claude:a"), 300);
  assert.equal(mem.get("seen/local/claude:a"), 100, "still not read here");
  // A background task starts the turn after that: nothing new from the user since the notification.
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 400, lastPromptAt: 250 }))), []);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 500, lastPromptAt: 250 }))), []);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 600, lastPromptAt: 550 }))), ["local/a"]);
  // Looking at it while it works is recorded all the same.
  assert.equal(store.awaitsRead(store.rows("local")[0]), true);
});

test("a session that works in a loop after its only prompt stays quiet", () => {
  const { listed, announced } = tracked();
  listed("local", s("a", { updatedAt: 100, lastPromptAt: 90 }));
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 200, lastPromptAt: 90 }))), ["local/a"]);
  for (const updatedAt of [300, 400, 500]) assert.deepEqual(announced(listed("local", s("a", { updatedAt, lastPromptAt: 90 }))), []);
  // A prompt that is the very record the notification was about is not one sent since.
  const { listed: listed2, announced: announced2 } = tracked();
  listed2("local", s("b", { updatedAt: 100 }));
  assert.deepEqual(announced2(listed2("local", s("b", { updatedAt: 200, lastPromptAt: 200 }))), ["local/b"]);
  assert.deepEqual(announced2(listed2("local", s("b", { updatedAt: 300, lastPromptAt: 200 }))), []);
});

test("a session marked unread by hand is announced after a turn the user started", () => {
  const { store, listed, announced } = tracked();
  const a = s("a", { updatedAt: 100, lastPromptAt: 50 });
  listed("local", a);
  store.markUnread("local", a);
  assert.deepEqual(announced(store.rows("local")), []);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 200, lastPromptAt: 50 }))), [], "a background turn");
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 300, lastPromptAt: 250 }))), ["local/a"]);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 400, lastPromptAt: 250 }))), []);
});

test("without the time of the last prompt only reading releases a session", () => {
  // An older daemon on the machine, an agent that does not tell, or a daemon that sends something else.
  const { store, listed, announced } = tracked();
  listed("box", s("a", { updatedAt: 100 }), s("b", { updatedAt: 100 }));
  const odd = { lastPromptAt: "250" as unknown as number };
  assert.deepEqual(announced(listed("box", s("a", { updatedAt: 200 }), s("b", { updatedAt: 200, ...odd }))).sort(), ["box/a", "box/b"]);
  assert.deepEqual(announced(listed("box", s("a", { updatedAt: 300 }), s("b", { updatedAt: 300, ...odd }))), []);
  store.markRead("box", s("a"), 350);
  assert.deepEqual(announced(listed("box", s("a", { updatedAt: 400 }), s("b", { updatedAt: 400, ...odd }))), ["box/a"]);
});

test("the prompt of a session on another machine counts whatever the clock here says", () => {
  // The clock here is far behind the one of the machine: a read here is older than the notification.
  const { store, listed, announced } = tracked();
  listed("box", s("a", { updatedAt: 1000, lastPromptAt: 900 }));
  assert.deepEqual(announced(listed("box", s("a", { updatedAt: 2000, lastPromptAt: 900 }))), ["box/a"]);
  store.markRead("box", s("a"), 30);
  assert.deepEqual(announced(listed("box", s("a", { updatedAt: 3000, lastPromptAt: 900 }))), []);
  assert.deepEqual(announced(listed("box", s("a", { updatedAt: 4000, lastPromptAt: 3500 }))), ["box/a"]);
});

test("reading a session of one machine does not release the session of the same id on another", () => {
  const { store, listed, announced } = tracked();
  listed("local", s("a", { updatedAt: 100 }));
  listed("box", s("a", { updatedAt: 100 }));
  listed("local", s("a", { updatedAt: 200 }));
  assert.deepEqual(announced(listed("box", s("a", { updatedAt: 200 }))).sort(), ["box/a", "local/a"]);
  store.markRead("local", s("a", { updatedAt: 200 }), 250);
  listed("local", s("a", { updatedAt: 300 }));
  assert.deepEqual(announced(listed("box", s("a", { updatedAt: 300 }))), ["local/a"]);
  store.markRead("box", s("a", { updatedAt: 300 }), 350);
  assert.deepEqual(announced(listed("box", s("a", { updatedAt: 400 }))), ["box/a"]);
});

test("tracker tells sessions of different machines apart", () => {
  const tracker = new AttentionTracker(new SessionMarks(new MemStore()));
  const both = [row("local", s("a")), row("box", s("a"))];
  assert.equal(tracker.toNotify(both).length, 2);
  assert.equal(tracker.toNotify(both).length, 0);
});

test("seedIfNeeded marks the current rows as announced once, without announcing", () => {
  const mem = new MemStore();
  const tracker = new AttentionTracker(new SessionMarks(mem));
  const a = row("local", s("a", { updatedAt: 100 }));
  const b = row("box", s("b", { updatedAt: 200 }));
  assert.equal(tracker.seedIfNeeded([a, b]), true);
  assert.equal(mem.get("notified/local/claude:a"), 100);
  assert.equal(mem.get("notified/box/claude:b"), 200);
  assert.equal(mem.get("attention/seeded"), true);
  assert.deepEqual(tracker.toNotify([a, b]), []);
  const c = row("local", s("c", { updatedAt: 300 }));
  assert.equal(tracker.seedIfNeeded([a, b, c]), false, "seeding happens once");
  assert.deepEqual(tracker.toNotify([a, b, c]).map((r) => r.session.id), ["c"]);
});

test("a session of the seeded backlog stays quiet until it is read", () => {
  const { store, tracker, listed, announced } = tracked();
  listed("local", s("a", { updatedAt: 100 }), s("b", { updatedAt: 100 }));
  const backlog = listed("local", s("a", { updatedAt: 200 }), s("b", { updatedAt: 100 }));
  assert.deepEqual(backlog.map((r) => r.session.id), ["a"]);
  assert.equal(tracker.seedIfNeeded(backlog), true);
  assert.deepEqual(announced(backlog), []);
  // More turns of the backlog say nothing; a session that was read at the seeding does.
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 300 }), s("b", { updatedAt: 300 }))), ["local/b"]);
  store.markRead("local", s("a", { updatedAt: 300 }), 350);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 400 }), s("b", { updatedAt: 300 }))), ["local/a"]);
});

test("a session of the seeded backlog is announced after a turn the user started", () => {
  const { tracker, listed, announced } = tracked();
  listed("local", s("a", { updatedAt: 100, lastPromptAt: 90 }));
  const backlog = listed("local", s("a", { updatedAt: 200, lastPromptAt: 90 }));
  assert.equal(tracker.seedIfNeeded(backlog), true);
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 300, lastPromptAt: 90 }))), [], "a background turn");
  assert.deepEqual(announced(listed("local", s("a", { updatedAt: 400, lastPromptAt: 350 }))), ["local/a"]);
});

test("gainedAttention sees a new session or more activity, not a shrinking set", () => {
  const a = row("local", s("a", { updatedAt: 100 }));
  const b = row("local", s("b", { updatedAt: 100 }));
  assert.equal(gainedAttention(new Map(), []), false);
  assert.equal(gainedAttention(new Map(), [a]), true);
  const prev = attentionSnapshot([a, b]);
  assert.deepEqual([...prev], [["local/claude:a", 100], ["local/claude:b", 100]]);
  assert.equal(gainedAttention(prev, [a, b]), false);
  assert.equal(gainedAttention(prev, [a]), false);
  assert.equal(gainedAttention(prev, [a, row("local", s("b", { updatedAt: 150 }))]), true);
  assert.equal(gainedAttention(prev, [a, row("box", s("b", { updatedAt: 100 }))]), true);
});

test("notificationPlan announces each session up to the burst limit, then one summary", () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => row("local", s(`r${i}`)));
  assert.equal(BURST_LIMIT, 3);
  assert.deepEqual(notificationPlan([]), { kind: "each", rows: [] });
  const three = rows(3);
  assert.deepEqual(notificationPlan(three), { kind: "each", rows: three });
  assert.deepEqual(notificationPlan(rows(4)), { kind: "summary", count: 4 });
  assert.equal(burstTitle(4), "4 sessions need attention");
});

test("toastText drops brackets and shortens a long title", () => {
  assert.equal(toastText("Fix [tests]", "box · /w/[x]"), "Fix tests (box · /w/x)");
  const long = "x".repeat(100);
  const text = toastText(long, "here");
  assert.equal(text, `${"x".repeat(79)}… (here)`);
  assert.equal(toastText("x".repeat(80), "here"), `${"x".repeat(80)} (here)`);
});
