import { watch, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Disposable, SessionClient, SessionInfo, SessionProvider } from "../types.js";
import { normalizeFirstPrompt } from "../util/firstPrompt.js";
import { isValidSessionId } from "../util/sessionId.js";
import { normalizeSessionTitle } from "../util/sessionTitle.js";
import { guardWatcher } from "../util/watch.js";
import { findHumanPromptBefore, indexSessionFiles, readTranscriptTail, type LastMessage } from "./activity.js";
import { readPromptText } from "./firstPrompt.js";
import { isProcessAlive, readClaudeRegistry } from "./registry.js";
import { claudeProjectDirName, relocateTranscript } from "./relocate.js";

export interface SdkSessionInfo {
  sessionId: string;
  summary: string;
  lastModified: number;
  customTitle?: string;
  firstPrompt?: string;
  cwd?: string;
  createdAt?: number;
}

export type ListSessions = () => Promise<SdkSessionInfo[]>;
export type DeleteSession = (sessionId: string, options?: { dir?: string }) => Promise<void>;
export type RenameSession = (sessionId: string, title: string, options?: { dir?: string }) => Promise<void>;

export interface ClaudeProviderOptions {
  claudeDir?: string;
  listSessions?: ListSessions;
  /** Replaces the SDK's deleteSession; for tests. */
  deleteSession?: DeleteSession;
  /** Replaces the SDK's renameSession; for tests. */
  renameSession?: RenameSession;
  isAlive?: (pid: number) => boolean;
  log?: (msg: string) => void;
  /** The time; for tests. */
  now?: () => number;
}

async function sdkListSessions(): Promise<SdkSessionInfo[]> {
  const sdk = await import("@anthropic-ai/claude-agent-sdk");
  return (await sdk.listSessions({})) as SdkSessionInfo[];
}

async function sdkDeleteSession(sessionId: string, options?: { dir?: string }): Promise<void> {
  const sdk = await import("@anthropic-ai/claude-agent-sdk");
  await sdk.deleteSession(sessionId, options);
}

async function sdkRenameSession(sessionId: string, title: string, options?: { dir?: string }): Promise<void> {
  const sdk = await import("@anthropic-ai/claude-agent-sdk");
  await sdk.renameSession(sessionId, title, options);
}

/** Every `<projects>/<project>/<id>.jsonl` that exists. */
async function findTranscripts(projectsDir: string, id: string): Promise<string[]> {
  let projects: string[];
  try {
    projects = await readdir(projectsDir);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const project of projects) {
    const path = join(projectsDir, project, `${id}.jsonl`);
    try {
      if ((await stat(path)).isFile()) found.push(path);
    } catch {
      // not in this project
    }
  }
  return found;
}

interface PromptEntry {
  sdk: string;
  text: string | undefined;
}

interface ActivityEntry {
  mtimeMs: number;
  size: number;
  /** From where and how far the transcript was read, see readTranscriptTail. */
  scannedFrom: number;
  scannedTo: number;
  last: LastMessage | undefined;
  /**
   * When a human last sent a prompt: the latest one any read of the
   * transcript found. Only the end of the file is read, and a long turn
   * pushes its prompt out of it, so a read that finds none keeps the value.
   */
  promptAt: number | undefined;
  /** Whether the prompt was looked for before `scannedFrom` already, see ClaudeProvider.activityOf. */
  searchedBack: boolean;
}

/** A session that worked this long ago or later may still have a turn to announce. */
const RECENT_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * The working directory of a session: the SDK's, unless the project folder
 * of the transcript belongs to another directory. That happens to a fork of
 * a moved session: Claude Code copies the messages, written in the old
 * directory, but not the "relocated" entries the SDK takes the directory
 * from. Claude Code finds a session by its project folder, so the first
 * candidate whose project folder holds the transcript wins; the SDK's cwd
 * stays when none does.
 */
export function sessionCwd(transcript: string, sdkCwd: string | undefined, candidates: ReadonlyArray<string | undefined>): string | undefined {
  const project = basename(dirname(transcript));
  const holds = (cwd: string | undefined): cwd is string => cwd !== undefined && cwd !== "" && claudeProjectDirName(cwd) === project;
  if (sdkCwd === undefined || holds(sdkCwd)) return sdkCwd;
  return candidates.find(holds) ?? sdkCwd;
}

/** Whether a Claude Code client is the VS Code extension; undefined without one. */
export function claudeClient(entrypoint: string | undefined): SessionClient | undefined {
  if (!entrypoint) return undefined;
  return entrypoint === "claude-vscode" ? "vscode" : "other";
}

export class ClaudeProvider implements SessionProvider {
  readonly agent = "claude" as const;
  private readonly claudeDir: string;
  private readonly listSessions: ListSessions;
  private readonly deleteSession: DeleteSession;
  private readonly renameSession: RenameSession;
  private readonly isAlive: (pid: number) => boolean;
  private readonly log: (msg: string) => void;
  private readonly now: () => number;
  private readonly activity = new Map<string, ActivityEntry>();
  /** First prompts by transcript path; a prompt never changes, so each is read once. */
  private readonly prompts = new Map<string, PromptEntry>();
  /** Working directories from the last snapshot, passed to the SDK as `dir`. */
  private cwds = new Map<string, string>();

  constructor(opts: ClaudeProviderOptions = {}) {
    this.claudeDir = opts.claudeDir ?? join(homedir(), ".claude");
    this.listSessions = opts.listSessions ?? sdkListSessions;
    this.deleteSession = opts.deleteSession ?? sdkDeleteSession;
    this.renameSession = opts.renameSession ?? sdkRenameSession;
    this.isAlive = opts.isAlive ?? isProcessAlive;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
  }

  async snapshot(): Promise<SessionInfo[]> {
    let sessions: SdkSessionInfo[];
    try {
      sessions = await this.listSessions();
    } catch (err) {
      // Rethrow so the daemon keeps the previous Claude sessions.
      this.log(`claude: listSessions failed: ${String(err)}`);
      throw err;
    }
    const registry = await readClaudeRegistry(join(this.claudeDir, "sessions"), this.isAlive);
    const files = await indexSessionFiles(join(this.claudeDir, "projects"));
    const seen = new Set<string>();
    const updated = new Map<string, number>();
    const entrypoints = new Map<string, string>();
    const prompts = new Map<string, string>();
    const prompted = new Map<string, number>();
    const cwds = new Map<string, string>();
    for (const s of sessions) {
      const path = files.get(s.sessionId);
      if (!path) continue;
      const activity = await this.activityOf(path, registry.has(s.sessionId));
      const last = activity?.last;
      if (last !== undefined) updated.set(s.sessionId, last.timestamp);
      if (activity?.promptAt !== undefined) prompted.set(s.sessionId, activity.promptAt);
      if (last?.entrypoint) entrypoints.set(s.sessionId, last.entrypoint);
      const cwd = sessionCwd(path, s.cwd, [registry.get(s.sessionId)?.cwd, last?.cwd]);
      if (cwd) cwds.set(s.sessionId, cwd);
      const prompt = s.firstPrompt ? await this.promptText(path, s.firstPrompt) : undefined;
      if (prompt !== undefined) prompts.set(s.sessionId, prompt);
      seen.add(path);
    }
    for (const key of this.activity.keys()) if (!seen.has(key)) this.activity.delete(key);
    for (const key of this.prompts.keys()) if (!seen.has(key)) this.prompts.delete(key);
    for (const s of sessions) if (s.cwd && !cwds.has(s.sessionId)) cwds.set(s.sessionId, s.cwd);
    this.cwds = cwds;
    return sessions.map((s) => {
      const live = registry.get(s.sessionId);
      const info: SessionInfo = {
        agent: "claude",
        id: s.sessionId,
        title: s.customTitle || s.summary || s.firstPrompt || s.sessionId,
        cwd: cwds.get(s.sessionId) ?? live?.cwd ?? "",
        createdAt: s.createdAt ?? s.lastModified,
        updatedAt: updated.get(s.sessionId) ?? s.lastModified,
        status: live ? (live.status === "busy" ? "running" : "idle") : "idle",
      };
      const firstPrompt = normalizeFirstPrompt(prompts.get(s.sessionId) ?? s.firstPrompt);
      if (firstPrompt) info.firstPrompt = firstPrompt;
      const lastPromptAt = prompted.get(s.sessionId);
      if (lastPromptAt !== undefined) info.lastPromptAt = lastPromptAt;
      if (live) info.live = { pid: live.pid, statusUpdatedAt: live.statusUpdatedAt };
      // A live process says who runs the session now; otherwise its last message says who ran it.
      const client = claudeClient(live?.entrypoint ?? entrypoints.get(s.sessionId));
      if (client) info.client = client;
      return info;
    });
  }

  /**
   * Deletes the session transcript and its subagent transcripts through the
   * SDK. A session with a live Claude Code process (busy or idle) is
   * refused: that process would write the transcript again. So is an id
   * whose transcript exists in several project folders, where the SDK
   * would delete whichever it finds first.
   */
  async delete(id: string): Promise<void> {
    if (!isValidSessionId(id)) throw new Error(`invalid Claude session id ${JSON.stringify(id.slice(0, 80))}`);
    const live = (await readClaudeRegistry(join(this.claudeDir, "sessions"), this.isAlive)).get(id);
    if (live) throw new Error(`the session is open in Claude Code (pid ${live.pid}); close it in Claude Code first`);
    const files = await findTranscripts(join(this.claudeDir, "projects"), id);
    if (files.length > 1) {
      throw new Error(`the session has transcripts in ${files.length} project folders (${files.map((f) => f.split("/").at(-2)).join(", ")}); not deleting any of them`);
    }
    const dir = this.cwds.get(id);
    try {
      await this.deleteSession(id, dir ? { dir } : undefined);
    } catch (err) {
      // The transcript lives under another project than its cwd (the cwd
      // changed during the session); it is the only one, so search for it.
      if (!dir || !/not found in project directory for/.test(String(err))) throw err;
      await this.deleteSession(id);
    }
    this.log(`claude: deleted session ${id}`);
  }

  /**
   * Renames the session through the SDK, which appends a custom-title entry
   * to the transcript as /rename does. A session with a live Claude Code
   * process is renamed too: that process keeps the new title. An id whose
   * transcript exists in several project folders is refused, as in delete().
   */
  async rename(id: string, title: string): Promise<void> {
    if (!isValidSessionId(id)) throw new Error(`invalid Claude session id ${JSON.stringify(id.slice(0, 80))}`);
    const name = normalizeSessionTitle(title);
    const files = await findTranscripts(join(this.claudeDir, "projects"), id);
    if (files.length > 1) {
      throw new Error(`the session has transcripts in ${files.length} project folders (${files.map((f) => f.split("/").at(-2)).join(", ")}); not renaming any of them`);
    }
    const dir = this.cwds.get(id);
    try {
      await this.renameSession(id, name, dir ? { dir } : undefined);
    } catch (err) {
      // The transcript lives under another project than its cwd; see delete().
      if (!dir || !/not found in project directory for/.test(String(err))) throw err;
      await this.renameSession(id, name);
    }
    this.log(`claude: renamed session ${id}`);
  }

  /**
   * Moves the session to the folder `cwd` as Claude Code does when the
   * working directory of a session changes; see relocate.ts. A session
   * with a live Claude Code process is refused: that process keeps writing
   * to the old place. So is an id whose transcript exists in several
   * project folders, as in delete().
   */
  async move(id: string, cwd: string): Promise<void> {
    if (!isValidSessionId(id)) throw new Error(`invalid Claude session id ${JSON.stringify(id.slice(0, 80))}`);
    const live = (await readClaudeRegistry(join(this.claudeDir, "sessions"), this.isAlive)).get(id);
    if (live) throw new Error(`the session is open in Claude Code (pid ${live.pid}); close it in Claude Code first`);
    const projectsDir = join(this.claudeDir, "projects");
    const files = await findTranscripts(projectsDir, id);
    if (files.length === 0) throw new Error("the session has no transcript to move");
    if (files.length > 1) {
      throw new Error(`the session has transcripts in ${files.length} project folders (${files.map((f) => f.split("/").at(-2)).join(", ")}); not moving any of them`);
    }
    const target = await relocateTranscript(projectsDir, files[0], id, cwd);
    this.log(`claude: moved session ${id} to ${target}`);
  }

  /**
   * The first prompt with its line breaks, taken from the transcript: the
   * SDK gives it as one line. Undefined when it is not found there.
   */
  private async promptText(path: string, sdkFirstPrompt: string): Promise<string | undefined> {
    const cached = this.prompts.get(path);
    if (cached && cached.sdk === sdkFirstPrompt) return cached.text;
    let text: string | undefined;
    try {
      text = await readPromptText(path, sdkFirstPrompt);
    } catch {
      text = undefined;
    }
    this.prompts.set(path, { sdk: sdkFirstPrompt, text });
    return text;
  }

  /**
   * The last message of a transcript and the last prompt of a human, read
   * again only when the file changed. This process remembers a prompt from
   * the moment it was written; of what was written before it started it
   * sees the tail. So when the tail has no prompt, the transcript is
   * searched back for one, once, and only for a session that may still
   * announce a turn: one with a live process (`live`) or recent work.
   */
  private async activityOf(path: string, live: boolean): Promise<ActivityEntry | undefined> {
    try {
      const st = await stat(path);
      let entry = this.activity.get(path);
      if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
        // A file shorter than what was read of it was written anew: only its tail is read.
        const before = entry && entry.scannedTo <= st.size ? entry : undefined;
        const tail = await readTranscriptTail(path, st.size, undefined, before?.scannedTo);
        const known = entry?.promptAt;
        const promptAt = known !== undefined && (tail.promptAt === undefined || known > tail.promptAt) ? known : tail.promptAt;
        entry = { mtimeMs: st.mtimeMs, size: st.size, scannedFrom: before?.scannedFrom ?? tail.scannedFrom, scannedTo: tail.scannedTo, last: tail.last, promptAt, searchedBack: before?.searchedBack ?? false };
        this.activity.set(path, entry);
      }
      if (entry.promptAt === undefined && !entry.searchedBack && (live || (entry.last !== undefined && this.now() - entry.last.timestamp < RECENT_MS))) {
        entry.searchedBack = true;
        entry.promptAt = await findHumanPromptBefore(path, entry.scannedFrom).catch(() => undefined);
      }
      return entry;
    } catch {
      return undefined;
    }
  }

  watch(onChange: () => void): Disposable {
    const watchers: FSWatcher[] = [];
    const targets: Array<[string, boolean]> = [
      [join(this.claudeDir, "sessions"), false],
      [join(this.claudeDir, "projects"), true],
    ];
    for (const [dir, recursive] of targets) {
      try {
        watchers.push(guardWatcher(watch(dir, { recursive }, () => onChange()), (msg) => this.log(`claude: ${msg}`)));
      } catch (err) {
        this.log(`claude: cannot watch ${dir}: ${String(err)}`);
      }
    }
    return { dispose: () => watchers.forEach((w) => w.close()) };
  }
}
