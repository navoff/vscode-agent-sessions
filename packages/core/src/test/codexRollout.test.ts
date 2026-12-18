import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractFirstPrompt, extractFirstUserText, parseRolloutMeta, readRolloutInfo, statusFromTail, titleFromUserText } from "../codex/rollout.js";

const meta = (payload: Record<string, unknown>) => JSON.stringify({ type: "session_meta", payload });
const userMsg = (text: string) =>
  JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
const event = (type: string) => JSON.stringify({ type: "event_msg", payload: { type } });

test("parseRolloutMeta recognises user, guardian and legacy threads", () => {
  const user = parseRolloutMeta(meta({ id: "u1", timestamp: "2026-09-28T09:01:41.268Z", cwd: "/w", source: "vscode", thread_source: "user" }));
  assert.deepEqual(user, { id: "u1", cwd: "/w", createdAt: Date.parse("2026-09-28T09:01:41.268Z"), isUserThread: true });
  const guardian = parseRolloutMeta(meta({ id: "g1", parent_thread_id: "u1", cwd: "/w", source: { subagent: { other: "guardian" } }, thread_source: "guardian_review" }));
  assert.equal(guardian?.isUserThread, false);
  const legacy = parseRolloutMeta(meta({ id: "l1", timestamp: "2026-08-07T17:42:41.000Z", cwd: "/w", source: "cli" }));
  assert.equal(legacy?.isUserThread, true);
  assert.equal(parseRolloutMeta("{}"), undefined);
  assert.equal(parseRolloutMeta("garbage"), undefined);
  const userWithParent = parseRolloutMeta(meta({ id: "c1", thread_source: "user", parent_thread_id: "u1", cwd: "/w" }));
  assert.equal(userWithParent?.isUserThread, false);
  const userWithSource = parseRolloutMeta(meta({ id: "c2", thread_source: "user", source: { subagent: { other: "guardian" } } }));
  assert.equal(userWithSource?.isUserThread, false);
});

test("titleFromUserText skips system blocks and trims to first line", () => {
  assert.equal(titleFromUserText("<environment_context>\n..."), undefined);
  assert.equal(titleFromUserText("# AGENTS.md instructions"), undefined);
  assert.equal(titleFromUserText("   \n"), undefined);
  assert.equal(titleFromUserText("why does the PR need ship\nsecond line"), "why does the PR need ship");
  // Non-ASCII titles must survive untouched.
  assert.equal(titleFromUserText("почему PR требует ship"), "почему PR требует ship");
  assert.equal(titleFromUserText("x".repeat(100))?.length, 80);
});

test("extractFirstPrompt returns the first real user text", () => {
  const lines = [meta({ id: "u1" }), userMsg("<recommended_plugins>\n"), userMsg("# AGENTS.md instructions"), userMsg("write the report"), userMsg("second")];
  assert.equal(extractFirstPrompt(lines), "write the report");
  assert.equal(extractFirstPrompt([meta({ id: "u1" })]), undefined);
});

test("extractFirstUserText returns that message whole", () => {
  const lines = [meta({ id: "u1" }), userMsg("# AGENTS.md instructions"), userMsg("write the report\nabout the  build"), userMsg("second")];
  assert.equal(extractFirstUserText(lines), "write the report\nabout the  build");
  assert.equal(extractFirstPrompt(lines), "write the report");
  assert.equal(extractFirstUserText([meta({ id: "u1" })]), undefined);
});

test("statusFromTail follows the last task event", () => {
  assert.equal(statusFromTail([event("task_started"), event("token_count")].join("\n")), "running");
  assert.equal(statusFromTail([event("task_started"), event("task_complete")].join("\n")), "idle");
  assert.equal(statusFromTail([event("task_started"), event("turn_aborted")].join("\n")), "idle");
  assert.equal(statusFromTail(""), "idle");
});

test("statusFromTail ignores task events quoted inside messages", () => {
  const msgWithQuotedEvent = userMsg('The error message was "type":"task_started"');
  const tail = [msgWithQuotedEvent, event("task_complete")].join("\n");
  assert.equal(statusFromTail(tail), "idle");
  assert.equal(statusFromTail(msgWithQuotedEvent), "idle");
});

test("readRolloutInfo reads meta, title and status from a file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-"));
  const file = join(dir, "rollout-2026-09-28T11-01-41-u1.jsonl");
  const lines = [
    meta({ id: "u1", timestamp: "2026-09-28T09:01:41.268Z", cwd: "/w", source: "vscode", thread_source: "user" }),
    userMsg("<environment_context>"),
    userMsg("task of the day\nwith  details " + "x".repeat(300)),
    event("task_started"),
  ];
  await writeFile(file, lines.join("\n") + "\n");
  const info = await readRolloutInfo(file, (await stat(file)).size);
  assert.equal(info?.meta.id, "u1");
  assert.equal(info?.title, "task of the day");
  // The first prompt is the whole message with its line breaks, cut to 200 characters.
  assert.equal(info?.firstPrompt, "task of the day\nwith details " + "x".repeat(170) + "…");
  assert.equal(info?.status, "running");
});

test("readRolloutInfo skips title and tail for service threads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-"));
  const file = join(dir, "rollout-g.jsonl");
  await writeFile(file, meta({ id: "g1", thread_source: "guardian_review", parent_thread_id: "u1" }) + "\n" + userMsg("hidden") + "\n");
  const info = await readRolloutInfo(file, (await stat(file)).size);
  assert.equal(info?.meta.isUserThread, false);
  assert.equal(info?.title, undefined);
});

const filler = () => JSON.stringify({ type: "response_item", payload: { type: "reasoning", text: "x".repeat(600) } });

async function writeRollout(lines: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "codex-"));
  const file = join(dir, "rollout-long.jsonl");
  await writeFile(file, lines.join("\n") + "\n");
  return file;
}

test("readRolloutInfo finds task_started more than 64 KB before the end", async () => {
  const head = [meta({ id: "u1", cwd: "/w", thread_source: "user" }), userMsg("long turn"), event("task_complete"), event("task_started")];
  const file = await writeRollout([...head, ...Array.from({ length: 200 }, filler)]);
  const size = (await stat(file)).size;
  assert.ok(size > 128 * 1024);
  const info = await readRolloutInfo(file, size);
  assert.equal(info?.status, "running");
});

test("readRolloutInfo sees task_complete that follows a long turn", async () => {
  const head = [meta({ id: "u1", cwd: "/w", thread_source: "user" }), userMsg("long turn"), event("task_started")];
  const file = await writeRollout([...head, ...Array.from({ length: 200 }, filler), event("task_complete"), ...Array.from({ length: 200 }, filler)]);
  const info = await readRolloutInfo(file, (await stat(file)).size);
  assert.equal(info?.status, "idle");
});

const stamped = (type: string, timestamp: string, payload: Record<string, unknown> = {}) =>
  JSON.stringify({ timestamp, type: "event_msg", payload: { type, ...payload } });
const stampedUser = (text: string, timestamp: string) =>
  JSON.stringify({ timestamp, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });

test("readRolloutInfo takes activity time from messages and task events, not bookkeeping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-"));
  const file = join(dir, "rollout-act.jsonl");
  const lines = [
    meta({ id: "u1", timestamp: "2026-09-08T14:00:00.000Z", cwd: "/w", thread_source: "user" }),
    stampedUser("question", "2026-09-08T14:59:31.546Z"),
    stamped("task_started", "2026-09-08T14:59:31.600Z"),
    stamped("task_complete", "2026-09-08T14:59:40.000Z"),
    stamped("thread_settings_applied", "2026-09-29T10:37:44.229Z"),
    stamped("token_count", "2026-09-29T10:37:45.000Z"),
  ];
  await writeFile(file, lines.join("\n") + "\n");
  const info = await readRolloutInfo(file, (await stat(file)).size);
  assert.equal(info?.status, "idle");
  assert.equal(info?.activityAt, Date.parse("2026-09-08T14:59:40.000Z"));
});

test("readRolloutInfo finds the activity time beyond 64 KB of bookkeeping", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-"));
  const file = join(dir, "rollout-far.jsonl");
  const filler = Array.from({ length: 300 }, () => stamped("token_count", "2026-09-29T10:00:00.000Z", { pad: "x".repeat(400) }));
  const lines = [
    meta({ id: "u2", thread_source: "user", cwd: "/w" }),
    stampedUser("question", "2026-09-08T14:59:31.546Z"),
    stamped("task_started", "2026-09-08T14:59:32.000Z"),
    ...filler,
  ];
  await writeFile(file, lines.join("\n") + "\n");
  const size = (await stat(file)).size;
  assert.ok(size > 64 * 1024);
  const info = await readRolloutInfo(file, size, Date.parse("2026-09-29T10:05:00.000Z"));
  assert.equal(info?.status, "running");
  assert.equal(info?.activityAt, Date.parse("2026-09-08T14:59:32.000Z"));
});

test("readRolloutInfo leaves activityAt undefined without timestamps", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-"));
  const file = join(dir, "rollout-nots.jsonl");
  await writeFile(file, [meta({ id: "u3", thread_source: "user", cwd: "/w" }), userMsg("x"), event("task_complete")].join("\n") + "\n");
  const info = await readRolloutInfo(file, (await stat(file)).size);
  assert.equal(info?.activityAt, undefined);
});

test("an abandoned task_started older than 30 minutes is idle, a fresh one is running", async () => {
  const dir = await mkdtemp(join(tmpdir(), "codex-"));
  const file = join(dir, "rollout-stale.jsonl");
  const lines = [
    meta({ id: "u4", thread_source: "user", cwd: "/w" }),
    stampedUser("question", "2026-09-08T14:59:31.546Z"),
    stamped("task_started", "2026-09-08T14:59:32.000Z"),
    stamped("item_completed", "2026-09-08T14:59:33.000Z"),
    stamped("thread_settings_applied", "2026-09-29T10:37:44.229Z"),
  ];
  await writeFile(file, lines.join("\n") + "\n");
  const size = (await stat(file)).size;
  const weeksLater = Date.parse("2026-09-29T11:00:00.000Z");
  assert.equal((await readRolloutInfo(file, size, weeksLater))?.status, "idle");
  const minuteLater = Date.parse("2026-09-08T15:00:30.000Z");
  assert.equal((await readRolloutInfo(file, size, minuteLater))?.status, "running");
});

const settingsApplied = (cwd: string) => JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { model: "m", cwd } } });
const turnContext = (cwd: string) => JSON.stringify({ type: "turn_context", payload: { cwd, model: "m" } });

test("readRolloutInfo takes a changed working directory from the last settings or turn record", async () => {
  const start = meta({ id: "t1", timestamp: "2026-09-29T10:00:00.000Z", cwd: "/w", thread_source: "user" });
  const info = async (lines: string[]) => {
    const file = await writeRollout([start, userMsg("hi"), ...lines]);
    return readRolloutInfo(file, (await stat(file)).size);
  };
  // Records that repeat the starting directory, or none at all, leave it alone.
  assert.equal((await info([event("task_started"), turnContext("/w"), event("task_complete"), settingsApplied("/w")]))?.cwd, undefined);
  assert.equal((await info([event("task_started"), event("task_complete")]))?.cwd, undefined);
  // A thread resumed in another directory, and nothing after it.
  assert.equal((await info([event("task_started"), turnContext("/w"), event("task_complete"), settingsApplied("/z")]))?.cwd, "/z");
  // Turns after the move name the directory too; the last record wins.
  assert.equal((await info([settingsApplied("/z"), event("task_started"), turnContext("/y"), event("task_complete")]))?.cwd, "/y");
  assert.equal((await info([turnContext("/z"), settingsApplied("/w")]))?.cwd, undefined);
  // The record is found beyond 64 KB of later output.
  assert.equal((await info([settingsApplied("/z"), event("task_started"), event("task_complete"), ...Array.from({ length: 200 }, filler)]))?.cwd, "/z");
  // A message that quotes such a record is not one.
  assert.equal((await info([userMsg(`look: ${settingsApplied("/z")} and "turn_context"`), event("task_complete")]))?.cwd, undefined);
});

test("parseRolloutMeta keeps the originator of the thread", () => {
  assert.equal(parseRolloutMeta(meta({ id: "o1", cwd: "/w", originator: "codex-tui" }))?.originator, "codex-tui");
  assert.ok(!("originator" in parseRolloutMeta(meta({ id: "o2", cwd: "/w" }))!));
});

// The completed item of a message: `clientId` is what the client that sent it for the user gave it.
const userItem = (timestamp: string, clientId: string | undefined, text = "do it") =>
  JSON.stringify({
    timestamp,
    type: "event_msg",
    payload: { type: "item_completed", thread_id: "u1", turn_id: "t1", item: { type: "UserMessage", id: "i1", ...(clientId ? { client_id: clientId } : {}), content: [{ type: "text", text }] }, completed_at_ms: Date.parse(timestamp) },
  });
const otherItem = (timestamp: string, type: string) => JSON.stringify({ timestamp, type: "event_msg", payload: { type: "item_completed", item: { type, id: "i2", content: [] } } });

test("readRolloutInfo tells when the user last sent a message", async () => {
  const lines = [
    meta({ id: "u1", timestamp: "2026-09-08T14:00:00.000Z", cwd: "/w", thread_source: "user" }),
    stamped("task_started", "2026-09-08T14:59:31.000Z"),
    stampedUser("<environment_context>", "2026-09-08T14:59:31.100Z"),
    stampedUser("question", "2026-09-08T14:59:31.200Z"),
    userItem("2026-09-08T14:59:31.300Z", "c1"),
    otherItem("2026-09-08T14:59:35.000Z", "AgentMessage"),
    stamped("task_complete", "2026-09-08T14:59:40.000Z"),
    stamped("task_started", "2026-09-08T15:10:00.000Z"),
    userItem("2026-09-08T15:10:00.100Z", "c2"),
    // What Codex itself puts into a turn is no message of the user.
    stampedUser("<turn_aborted>", "2026-09-08T15:10:05.000Z"),
    otherItem("2026-09-08T15:10:06.000Z", "Reasoning"),
    stamped("task_complete", "2026-09-08T15:10:09.000Z"),
  ];
  const file = await writeRollout(lines);
  const info = await readRolloutInfo(file, (await stat(file)).size);
  assert.equal(info?.promptAt, Date.parse("2026-09-08T15:10:00.100Z"));
  assert.equal(info?.activityAt, Date.parse("2026-09-08T15:10:09.000Z"));
});

test("readRolloutInfo does not take other records for a message of the user", async () => {
  const head = meta({ id: "u1", cwd: "/w", thread_source: "user" });
  const turn = [stamped("task_started", "2026-09-08T14:59:31.000Z"), stampedUser("question", "2026-09-08T14:59:31.200Z"), stamped("task_complete", "2026-09-08T14:59:40.000Z")];
  const read = async (...more: string[]) => {
    const file = await writeRollout([head, ...turn, ...more]);
    return readRolloutInfo(file, (await stat(file)).size);
  };
  // A Codex that writes no items for messages.
  const old = await read();
  assert.ok(old && !("promptAt" in old));
  // Sent by an agent to a thread, not by a client for the user.
  assert.equal((await read(userItem("2026-09-08T15:00:00.000Z", undefined)))?.promptAt, undefined);
  assert.equal((await read(otherItem("2026-09-08T15:00:00.000Z", "AgentMessage")))?.promptAt, undefined);
  // Quoted in a message: escaped there, and the record is no event.
  assert.equal((await read(stampedUser(userItem("2026-09-08T15:00:00.000Z", "c1"), "2026-09-08T15:00:01.000Z")))?.promptAt, undefined);
  assert.equal((await read(userItem("not a time", "c1")))?.promptAt, undefined);
  assert.equal((await read(userItem("2026-09-08T15:00:00.000Z", "c1")))?.promptAt, Date.parse("2026-09-08T15:00:00.000Z"));
});
