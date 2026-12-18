import { open, readdir } from "node:fs/promises";
import { join } from "node:path";

/** The last `user` or `assistant` record: when it was written, by which Claude Code client and in which directory. */
export interface LastMessage {
  timestamp: number;
  /** `claude-vscode`, `cli`, ...: Claude Code writes it into every message. */
  entrypoint?: string;
  /** The working directory of the session when the message was written. */
  cwd?: string;
}

/**
 * The last `user` or `assistant` record in a piece of jsonl text. Claude
 * Code also appends bookkeeping records (last-prompt, cost-state, ...) when
 * a tab is opened or closed; those must not count as activity.
 */
export function lastMessage(tailText: string): LastMessage | undefined {
  return lastMessageIn(tailText.split("\n"));
}

function lastMessageIn(lines: readonly string[]): LastMessage | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"timestamp"')) continue;
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    try {
      const rec = JSON.parse(line) as { type?: unknown; timestamp?: unknown; entrypoint?: unknown; cwd?: unknown };
      if ((rec.type === "user" || rec.type === "assistant") && typeof rec.timestamp === "string") {
        const ts = Date.parse(rec.timestamp);
        if (!Number.isFinite(ts)) continue;
        const last: LastMessage = { timestamp: ts };
        if (typeof rec.entrypoint === "string") last.entrypoint = rec.entrypoint;
        if (typeof rec.cwd === "string" && rec.cwd) last.cwd = rec.cwd;
        return last;
      }
    } catch {
      // partial or garbage line
    }
  }
  return undefined;
}

/** Timestamp of the last `user` or `assistant` record, see `lastMessage`. */
export function lastMessageTimestamp(tailText: string): number | undefined {
  return lastMessage(tailText)?.timestamp;
}

/**
 * When a human last sent a prompt, in a piece of jsonl text: the timestamp
 * of the last `user` record whose origin is "human". Claude Code writes
 * `user` records for much else: tool results, finished background tasks,
 * messages of other agents, notes of its own. Those have another origin or
 * none. A version of Claude Code that writes no origin gives undefined: the
 * text of a record does not tell who wrote it.
 */
export function lastHumanPromptAt(tailText: string): number | undefined {
  return lastHumanPromptIn(tailText.split("\n"));
}

function lastHumanPromptIn(lines: readonly string[]): number | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    // Cheap checks first: a line can carry megabytes of tool output.
    if (!line.includes('"type":"user"') || !line.includes('"origin"') || !line.includes('"human"')) continue;
    try {
      const rec = JSON.parse(line) as { type?: unknown; timestamp?: unknown; isSidechain?: unknown; origin?: { kind?: unknown } | null };
      if (rec.type !== "user" || rec.isSidechain === true || rec.origin?.kind !== "human" || typeof rec.timestamp !== "string") continue;
      const ts = Date.parse(rec.timestamp);
      if (Number.isFinite(ts)) return ts;
    } catch {
      // partial or garbage line
    }
  }
  return undefined;
}

/** What the end of a session file tells, see `readTranscriptTail`. */
export interface TranscriptTail {
  last: LastMessage | undefined;
  /** When a human last sent a prompt, see `lastHumanPromptAt`; undefined when the part read has none. */
  promptAt: number | undefined;
  /** The offset of the first complete line that was read; before it lies what `findHumanPromptBefore` searches. */
  scannedFrom: number;
  /** The offset after the last complete line: where the next read starts to miss nothing. */
  scannedTo: number;
}

const TAIL_BYTES = 512 * 1024;
/** The most that is read to catch up with what was appended since the read before. */
const CATCH_UP_BYTES = 16 * 1024 * 1024;

/**
 * Reads the end of a session file: its last `maxBytes` (attachment records
 * can be hundreds of KB) and, with `since`, the `scannedTo` of the read
 * before this one, everything appended after it. A prompt is the last
 * record when it is written, so reading all that was appended finds it even
 * when it does not fit the tail, as one with a pasted image may not.
 */
export async function readTranscriptTail(filePath: string, size: number, maxBytes = TAIL_BYTES, since?: number): Promise<TranscriptTail> {
  if (size <= 0) return { last: undefined, promptAt: undefined, scannedFrom: 0, scannedTo: 0 };
  let start = Math.max(0, size - maxBytes);
  if (since !== undefined && since >= 0 && since < start) start = Math.max(since, size - CATCH_UP_BYTES);
  // One byte more in front tells whether `start` is the beginning of a line.
  const from = Math.max(0, start - 1);
  const fh = await open(filePath, "r");
  try {
    const buf = Buffer.alloc(size - from);
    const { bytesRead } = await fh.read(buf, 0, buf.length, from);
    const data = buf.subarray(0, bytesRead);
    let begin = start - from;
    if (start > 0 && data[0] !== 0x0a) {
      // Inside a line: what is left of it cannot be parsed.
      const nl = data.indexOf(0x0a, begin);
      begin = nl === -1 ? data.length : nl + 1;
    }
    const lastNl = data.lastIndexOf(0x0a);
    const lines = data.toString("utf8", begin).split("\n");
    return { last: lastMessageIn(lines), promptAt: lastHumanPromptIn(lines), scannedFrom: from + begin, scannedTo: from + Math.max(begin, lastNl + 1) };
  } finally {
    await fh.close();
  }
}

/**
 * When a human last sent a prompt before the offset `end` of a session
 * file, which has to be the beginning of a line: searched backwards from
 * there over at most `maxBytes`. For a transcript whose tail has no prompt
 * and whose earlier reads nobody remembers, as after a start of the daemon.
 */
export async function findHumanPromptBefore(filePath: string, end: number, maxBytes = CATCH_UP_BYTES): Promise<number | undefined> {
  const limit = Math.max(0, end - maxBytes);
  if (end <= limit) return undefined;
  const fh = await open(filePath, "r");
  try {
    // The end of a line that begins in the chunk before the one it was read with.
    let carry = Buffer.alloc(0);
    while (end > limit) {
      const start = Math.max(limit, end - TAIL_BYTES);
      const chunk = Buffer.alloc(end - start);
      await fh.read(chunk, 0, chunk.length, start);
      end = start;
      const buf = carry.length ? Buffer.concat([chunk, carry]) : chunk;
      let complete = buf;
      carry = Buffer.alloc(0);
      if (start > 0) {
        const nl = buf.indexOf(0x0a);
        if (nl === -1) {
          carry = buf;
          continue;
        }
        carry = buf.subarray(0, nl + 1);
        complete = buf.subarray(nl + 1);
      }
      const at = lastHumanPromptIn(complete.toString("utf8").split("\n"));
      if (at !== undefined) return at;
    }
    return undefined;
  } finally {
    await fh.close();
  }
}

/** The last message of a session file, read from its tail, see `readTranscriptTail`. */
export async function readLastMessage(
  filePath: string,
  size: number,
  maxBytes = TAIL_BYTES,
): Promise<LastMessage | undefined> {
  return (await readTranscriptTail(filePath, size, maxBytes)).last;
}

/** Timestamp of the last message of a session file, see `readLastMessage`. */
export async function readLastMessageTimestamp(filePath: string, size: number, maxBytes = TAIL_BYTES): Promise<number | undefined> {
  return (await readLastMessage(filePath, size, maxBytes))?.timestamp;
}

/** Maps session id to its jsonl path for every `<projectsDir>/<project>/<id>.jsonl`. */
export async function indexSessionFiles(projectsDir: string): Promise<Map<string, string>> {
  const index = new Map<string, string>();
  let projects: string[];
  try {
    projects = await readdir(projectsDir);
  } catch {
    return index;
  }
  for (const project of projects) {
    const dir = join(projectsDir, project);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isFile() && e.name.endsWith(".jsonl")) index.set(e.name.slice(0, -".jsonl".length), join(dir, e.name));
    }
  }
  return index;
}
