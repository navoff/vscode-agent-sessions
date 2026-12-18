import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findHumanPromptBefore, indexSessionFiles, lastHumanPromptAt, lastMessage, lastMessageTimestamp, readLastMessageTimestamp, readTranscriptTail } from "../claude/activity.js";

const T1 = "2026-09-29T10:00:00.000Z";
const T2 = "2026-09-29T10:17:49.000Z";
const T3 = "2026-09-29T12:22:00.000Z";
const rec = (o: object) => JSON.stringify(o) + "\n";
const user = (ts: string) => rec({ type: "user", timestamp: ts, message: { content: "hi" } });
const assistant = (ts: string) => rec({ type: "assistant", timestamp: ts, message: { content: "yo" } });
const bookkeeping = rec({ type: "last-prompt", lastPrompt: "hi" }) + rec({ type: "cost-state", cost: 1 });
const attachment = (n: number) => rec({ type: "attachment", timestamp: T3, blob: "x".repeat(n) });

test("lastMessageTimestamp skips trailing records without timestamps", () => {
  assert.equal(lastMessageTimestamp(user(T1) + assistant(T2) + bookkeeping), Date.parse(T2));
});

test("lastMessageTimestamp ignores non-message records with timestamps", () => {
  const text = assistant(T2) + rec({ type: "system", timestamp: T3 }) + attachment(10);
  assert.equal(lastMessageTimestamp(text), Date.parse(T2));
});

test("lastMessageTimestamp returns undefined without messages", () => {
  assert.equal(lastMessageTimestamp(bookkeeping + attachment(10)), undefined);
  assert.equal(lastMessageTimestamp(""), undefined);
});

test("lastMessageTimestamp tolerates garbage lines", () => {
  const text = user(T1) + assistant(T2) + '{"type":"assistant","timestamp":garbage\nnot json\n' + bookkeeping;
  assert.equal(lastMessageTimestamp(text), Date.parse(T2));
});

test("readLastMessageTimestamp finds a message far from the end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "act-"));
  const file = join(dir, "s.jsonl");
  const text = user(T1) + assistant(T2) + attachment(100 * 1024) + attachment(100 * 1024) + bookkeeping;
  await writeFile(file, text);
  const size = Buffer.byteLength(text);
  assert.ok(size > 64 * 1024 && size < 512 * 1024);
  assert.equal(await readLastMessageTimestamp(file, size), Date.parse(T2));
});

test("readLastMessageTimestamp handles files larger than the window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "act-"));
  const file = join(dir, "s.jsonl");
  const text = attachment(300 * 1024) + attachment(300 * 1024) + user(T1) + assistant(T2) + attachment(200 * 1024) + bookkeeping;
  await writeFile(file, text);
  const size = Buffer.byteLength(text);
  assert.ok(size > 512 * 1024);
  assert.equal(await readLastMessageTimestamp(file, size), Date.parse(T2));
});

test("indexSessionFiles maps top-level jsonl files only", async () => {
  const dir = await mkdtemp(join(tmpdir(), "act-"));
  await mkdir(join(dir, "p1", "subagents"), { recursive: true });
  await mkdir(join(dir, "p2"));
  await writeFile(join(dir, "p1", "abc.jsonl"), "");
  await writeFile(join(dir, "p1", "subagents", "x.jsonl"), "");
  await writeFile(join(dir, "p2", "def.jsonl"), "");
  await writeFile(join(dir, "p2", "notes.txt"), "");
  const map = await indexSessionFiles(dir);
  assert.deepEqual([...map.entries()].sort(), [
    ["abc", join(dir, "p1", "abc.jsonl")],
    ["def", join(dir, "p2", "def.jsonl")],
  ]);
});

test("indexSessionFiles returns an empty map for a missing dir", async () => {
  assert.equal((await indexSessionFiles(join(tmpdir(), "no-such-dir-xyz"))).size, 0);
});

test("lastMessage gives the entrypoint of the last message, skipping bookkeeping", () => {
  const vscode = rec({ type: "user", timestamp: T1, entrypoint: "claude-vscode" });
  const cli = rec({ type: "assistant", timestamp: T2, entrypoint: "cli" });
  assert.deepEqual(lastMessage(vscode + cli + bookkeeping + rec({ type: "attachment", timestamp: T3, entrypoint: "x" })), { timestamp: Date.parse(T2), entrypoint: "cli" });
  assert.deepEqual(lastMessage(user(T1)), { timestamp: Date.parse(T1) });
  assert.equal(lastMessage(bookkeeping), undefined);
});

// The kinds of `user` records of a current Claude Code, with the fields in its order; the texts are made up.
const T4 = "2026-09-29T12:30:00.000Z";
const T5 = "2026-09-29T12:40:00.000Z";
const record = (ts: string, content: unknown, more: object = {}) => rec({ parentUuid: "p", isSidechain: false, type: "user", message: { role: "user", content }, ...more, timestamp: ts });
const human = (ts: string, content: unknown = [{ type: "text", text: "do it" }], more: object = {}) => record(ts, content, { origin: { kind: "human" }, ...more });
const taskDone = (ts: string) => record(ts, "<task-notification>\n<task-id>t1</task-id>\n</task-notification>", { origin: { kind: "task-notification", producer: "x" } });
const peer = (ts: string) => record(ts, "report of another agent", { isMeta: true, origin: { kind: "peer", from: "agent" } });
const toolResult = (ts: string) => record(ts, [{ type: "tool_result", tool_use_id: "t", content: "ok" }]);
const interrupted = (ts: string) => record(ts, [{ type: "text", text: "[Request interrupted by user]" }]);
const compactSummary = (ts: string) => record(ts, "summary of the conversation so far", { isCompactSummary: true });
const meta = (ts: string) => record(ts, [{ type: "text", text: "body of a skill" }], { isMeta: true });

test("lastHumanPromptAt is the time of the last user record a human wrote", () => {
  const turn = human(T1) + assistant(T2) + toolResult(T2) + assistant(T3);
  assert.equal(lastHumanPromptAt(turn), Date.parse(T1));
  // What comes after it in other people's and nobody's name does not move it.
  const more = turn + taskDone(T3) + assistant(T4) + peer(T4) + interrupted(T4) + compactSummary(T4) + meta(T4) + toolResult(T5) + bookkeeping;
  assert.equal(lastHumanPromptAt(more), Date.parse(T1));
  assert.equal(lastHumanPromptAt(more + human(T5, "plain text") + assistant(T5)), Date.parse(T5));
  // With an image the content is a list of blocks.
  assert.equal(lastHumanPromptAt(more + human(T4, [{ type: "image", source: { type: "base64", data: "AAAA" } }, { type: "text", text: "see" }])), Date.parse(T4));
});

test("lastHumanPromptAt gives nothing for a transcript without origins", () => {
  // An older Claude Code: the same records, none says who wrote it.
  assert.equal(lastHumanPromptAt(user(T1) + assistant(T2) + record(T3, [{ type: "text", text: "next" }]) + assistant(T3)), undefined);
  assert.equal(lastHumanPromptAt(""), undefined);
});

test("lastHumanPromptAt skips the prompt of a subagent, other record types and broken lines", () => {
  const sidechain = rec({ isSidechain: true, type: "user", message: { content: "task for a subagent" }, origin: { kind: "human" }, timestamp: T3 });
  const notUser = rec({ type: "attachment", origin: { kind: "human" }, quoted: '"type":"user"', timestamp: T3 });
  const badTime = rec({ type: "user", message: { content: "x" }, origin: { kind: "human" }, timestamp: "yesterday" });
  // A tool result that quotes a transcript line: the quotes are escaped there, the record has no origin of its own.
  const quoting = record(T4, [{ type: "tool_result", content: human(T4) }]);
  const text = human(T1) + assistant(T2) + sidechain + notUser + badTime + quoting + '{"type":"user","origin":{"kind":"human"},"timestamp":\nnot json\n';
  assert.equal(lastHumanPromptAt(text), Date.parse(T1));
});

async function transcript(text: string): Promise<{ file: string; size: number }> {
  const dir = await mkdtemp(join(tmpdir(), "act-"));
  const file = join(dir, "s.jsonl");
  await writeFile(file, text);
  return { file, size: Buffer.byteLength(text) };
}

test("readTranscriptTail finds the prompt in the tail and not beyond it", async () => {
  const near = await transcript(human(T1) + assistant(T2) + attachment(200 * 1024) + assistant(T3));
  assert.deepEqual(await readTranscriptTail(near.file, near.size), { last: { timestamp: Date.parse(T3) }, promptAt: Date.parse(T1), scannedFrom: 0, scannedTo: near.size });
  // A long turn: the prompt is further back than the tail goes.
  const head = human(T1) + attachment(300 * 1024);
  const far = await transcript(head + attachment(300 * 1024) + assistant(T2));
  assert.ok(far.size > 512 * 1024);
  // The tail begins inside the first attachment and is read from the second one on.
  const tail = await readTranscriptTail(far.file, far.size);
  assert.deepEqual(tail, { last: { timestamp: Date.parse(T2) }, promptAt: undefined, scannedFrom: Buffer.byteLength(head), scannedTo: far.size });
  assert.equal(await findHumanPromptBefore(far.file, tail.scannedFrom), Date.parse(T1));
});

test("findHumanPromptBefore searches back from an offset, over records of any size, up to a limit", async () => {
  const big = attachment(700 * 1024);
  const before = human(T1) + assistant(T2) + human(T3) + big + big;
  const { file } = await transcript(before + human(T4) + assistant(T5));
  const end = Buffer.byteLength(before);
  // The last one before the offset; what comes after it is not looked at.
  assert.equal(await findHumanPromptBefore(file, end), Date.parse(T3));
  assert.equal(await findHumanPromptBefore(file, Buffer.byteLength(human(T1) + assistant(T2))), Date.parse(T1));
  assert.equal(await findHumanPromptBefore(file, 0), undefined);
  // Not further back than the limit: a record counts when the end of the line before it is within reach.
  assert.equal(await findHumanPromptBefore(file, end, 1024 * 1024), undefined);
  assert.equal(await findHumanPromptBefore(file, end, 2 * Buffer.byteLength(big) + 10), undefined);
  assert.equal(await findHumanPromptBefore(file, end, 2 * Buffer.byteLength(big) + Buffer.byteLength(human(T3)) + 1), Date.parse(T3));
  const none = await transcript(user(T1) + big + assistant(T2));
  assert.equal(await findHumanPromptBefore(none.file, none.size), undefined);
});

test("readTranscriptTail reads all that was appended since the read before", async () => {
  const before = user(T1) + assistant(T2);
  // A prompt with a pasted image, larger than the tail, and the turn it started.
  const picture = human(T3, [{ type: "image", source: { type: "base64", data: "A".repeat(700 * 1024) } }, { type: "text", text: "what is this" }]);
  const { file, size } = await transcript(before + picture + assistant(T4));
  assert.equal((await readTranscriptTail(file, size)).promptAt, undefined, "the tail alone starts inside the record");
  const first = Buffer.byteLength(before);
  assert.deepEqual(await readTranscriptTail(file, size, undefined, first), { last: { timestamp: Date.parse(T4) }, promptAt: Date.parse(T3), scannedFrom: first, scannedTo: size });
  // An offset from another file, or none that helps, falls back to the tail.
  assert.equal((await readTranscriptTail(file, size, undefined, size + 10)).promptAt, undefined);
  assert.equal((await readTranscriptTail(file, size, undefined, first + 5)).promptAt, undefined, "inside the record: what is left of it is skipped");
});

test("readTranscriptTail stops at the last complete line and takes the rest next time", async () => {
  const done = human(T1) + assistant(T2);
  const half = human(T3).slice(0, 40);
  const partial = await transcript(done + half);
  const read = await readTranscriptTail(partial.file, partial.size);
  assert.deepEqual(read, { last: { timestamp: Date.parse(T2) }, promptAt: Date.parse(T1), scannedFrom: 0, scannedTo: Buffer.byteLength(done) });
  // The record is finished, and much follows before the next read.
  const whole = await transcript(done + human(T3) + attachment(600 * 1024) + assistant(T4));
  assert.equal((await readTranscriptTail(whole.file, whole.size)).promptAt, undefined);
  assert.equal((await readTranscriptTail(whole.file, whole.size, undefined, read.scannedTo)).promptAt, Date.parse(T3));
  assert.deepEqual(await readTranscriptTail(whole.file, 0), { last: undefined, promptAt: undefined, scannedFrom: 0, scannedTo: 0 });
});

test("readTranscriptTail keeps a record that begins where the tail begins", async () => {
  const first = attachment(100);
  const { file, size } = await transcript(first + human(T1) + assistant(T2));
  const tail = size - Buffer.byteLength(first);
  assert.equal((await readTranscriptTail(file, size, tail)).promptAt, Date.parse(T1));
  assert.equal((await readTranscriptTail(file, size, tail - 1)).promptAt, undefined, "one byte into the record");
});
