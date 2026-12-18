import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionInfo } from "@agent-sessions/core";
import { SessionMarks, type KeyValueStore } from "../state/marks.js";
import { isSafeSessionId, SessionStore } from "../state/sessionStore.js";

class MemStore implements KeyValueStore {
  data = new Map<string, unknown>();
  get<T>(key: string) { return this.data.get(key) as T | undefined; }
  update(key: string, value: unknown) { if (value === undefined) this.data.delete(key); else this.data.set(key, value); }
}
const s = (id: string, over: Partial<SessionInfo> = {}): SessionInfo => ({ agent: "claude", id, title: id, cwd: "/w", createdAt: 1, updatedAt: 100, status: "idle", ...over });
const map = (...list: SessionInfo[]) => new Map(list.map((x) => [`${x.agent}:${x.id}`, x]));

test("first appearance is read, later activity is unread", () => {
  const store = new SessionStore(new SessionMarks(new MemStore()));
  store.setMachineSessions("local", map(s("a")));
  assert.equal(store.rows("local")[0].unread, false);
  store.setMachineSessions("local", map(s("a", { updatedAt: 200 })));
  assert.equal(store.rows("local")[0].unread, true);
});

test("running sessions are never unread; markRead clears; markUnread sets", () => {
  const store = new SessionStore(new SessionMarks(new MemStore()));
  store.setMachineSessions("local", map(s("a")));
  store.setMachineSessions("local", map(s("a", { updatedAt: 200, status: "running" })));
  assert.equal(store.rows("local")[0].unread, false);
  store.setMachineSessions("local", map(s("a", { updatedAt: 300 })));
  assert.equal(store.rows("local")[0].unread, true);
  store.markRead("local", s("a", { updatedAt: 300 }), 400);
  assert.equal(store.rows("local")[0].unread, false);
  store.markUnread("local", s("a", { updatedAt: 300 }));
  assert.equal(store.rows("local")[0].unread, true);
});

test("awaitsRead: unread, or announced and not read since, also while the session works", () => {
  const marks = new SessionMarks(new MemStore());
  const store = new SessionStore(marks);
  const only = () => store.rows("local")[0];
  store.setMachineSessions("local", map(s("a")));
  assert.equal(store.awaitsRead(only()), false, "read and never announced");
  store.setMachineSessions("local", map(s("a", { updatedAt: 200 })));
  assert.equal(store.awaitsRead(only()), true, "unread");
  marks.setLastNotified("local/claude:a", 200);
  // At work again: not unread, but the notification was not read.
  store.setMachineSessions("local", map(s("a", { updatedAt: 300, status: "running" })));
  assert.equal(only().unread, false);
  assert.equal(store.awaitsRead(only()), true);
  store.markRead("local", s("a"), 350);
  assert.equal(store.awaitsRead(only()), false, "read since the notification");
  // A running session that was read and never announced since has nothing to record.
  store.setMachineSessions("local", map(s("a", { updatedAt: 400, status: "running" })));
  assert.equal(store.awaitsRead(only()), false);
});

test("a session marked unread by hand awaits a read until it gets one", () => {
  const store = new SessionStore(new SessionMarks(new MemStore()));
  store.setMachineSessions("local", map(s("a")));
  store.markUnread("local", s("a"));
  store.setMachineSessions("local", map(s("a", { updatedAt: 200, status: "running" })));
  assert.equal(store.awaitsRead(store.rows("local")[0]), true);
  store.markRead("local", s("a"), 250);
  assert.equal(store.awaitsRead(store.rows("local")[0]), false);
});

test("hidden flag is stored per machine and session", () => {
  const mem = new MemStore();
  const store = new SessionStore(new SessionMarks(mem));
  store.setMachineSessions("local", map(s("a")));
  store.setMachineSessions("hetzner", map(s("a")));
  store.setHidden("local", s("a"), true);
  assert.equal(store.rows("local")[0].hidden, true);
  assert.equal(store.rows("hetzner")[0].hidden, false);
  assert.equal(mem.get("hidden/local/claude:a"), true);
  store.setHidden("local", s("a"), false);
  assert.equal(mem.get("hidden/local/claude:a"), undefined);
});

test("pinned flag is stored per machine and session", () => {
  const mem = new MemStore();
  const store = new SessionStore(new SessionMarks(mem));
  store.setMachineSessions("local", map(s("a")));
  store.setMachineSessions("hetzner", map(s("a")));
  assert.equal(store.rows("local")[0].pinned, false);
  store.setPinned("local", s("a"), true);
  assert.equal(store.rows("local")[0].pinned, true);
  assert.equal(store.rows("hetzner")[0].pinned, false);
  assert.equal(mem.get("pinned/local/claude:a"), true);
  store.setPinned("local", s("a"), false);
  assert.equal(mem.get("pinned/local/claude:a"), undefined);
});

test("a hidden folder is independent of the hidden marks of its sessions", () => {
  const mem = new MemStore();
  const store = new SessionStore(new SessionMarks(mem));
  store.setMachineSessions("local", map(s("a"), s("b")));
  store.setHidden("local", s("a"), true);
  store.setProjectHidden("local", "/w", true);
  assert.equal(store.isProjectHidden("local", "/w"), true);
  assert.equal(store.isProjectHidden("hetzner", "/w"), false);
  assert.equal(mem.get("hiddenProject/local//w"), true);
  store.setProjectHidden("local", "/w", false);
  assert.equal(store.isProjectHidden("local", "/w"), false);
  assert.equal(mem.get("hiddenProject/local//w"), undefined);
  assert.deepEqual(store.rows("local").map((r) => r.hidden), [true, false]);
});

test("forget drops the hidden, pinned and last-seen marks of one session only", () => {
  const mem = new MemStore();
  const store = new SessionStore(new SessionMarks(mem));
  store.setMachineSessions("local", map(s("a"), s("b")));
  store.setMachineSessions("hetzner", map(s("a")));
  store.setHidden("local", s("a"), true);
  store.setPinned("local", s("a"), true);
  new SessionMarks(mem).setLastNotified("local/claude:a", 100);
  store.forget("local", s("a"));
  assert.equal(mem.get("hidden/local/claude:a"), undefined);
  assert.equal(mem.get("pinned/local/claude:a"), undefined);
  assert.equal(mem.get("notified/local/claude:a"), undefined);
  assert.equal(mem.get("seen/local/claude:a"), undefined);
  assert.equal(mem.get("seen/local/claude:b"), 100);
  assert.equal(mem.get("seen/hetzner/claude:a"), 100);
});

test("removeMachine drops rows, find returns session", () => {
  const store = new SessionStore(new SessionMarks(new MemStore()));
  store.setMachineSessions("m", map(s("a")));
  assert.equal(store.find("m", "claude:a")?.id, "a");
  assert.deepEqual(store.machineIds(), ["m"]);
  store.removeMachine("m");
  assert.deepEqual(store.rows("m"), []);
});

test("isSafeSessionId accepts uuid-like ids only", () => {
  assert.equal(isSafeSessionId("0199a1b2-c3d4-7e5f-8a9b-0123456789ab"), true);
  assert.equal(isSafeSessionId("abc_DEF-123"), true);
  for (const bad of ["", "a b", "a;rm -rf ~", "a\nb", "../x", "a/b"]) assert.equal(isSafeSessionId(bad), false, bad);
});
