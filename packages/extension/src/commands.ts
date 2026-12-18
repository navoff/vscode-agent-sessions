import { basename } from "node:path";
import { randomUUID } from "node:crypto";
import * as vscode from "vscode";
import { codexHolderFromError, isValidSessionId, sessionTitleProblem, type AgentKind, type SessionInfo } from "@agent-sessions/core";
import { isSafeSessionId, type SessionStore } from "./state/sessionStore.js";
import { applyFilterPicks, buildFilterItems, type FilterPickId, type FilterState } from "./tree/filterPicker.js";
import type { ProjectNode, SessionNode, TreeNode } from "./tree/treeModel.js";
import { selectionTargets } from "./tree/selection.js";
import { DoubleClickDetector } from "./tree/clickDetector.js";
import { claudeFindsSession, isDirectory, isWindowFolder, newSessionRequest, remoteFolderUri } from "./claudeFolder.js";
import { codexTabSessionId } from "./state/viewedSession.js";
import type { CodexTabTracker } from "./state/codexTabs.js";
import { windowRecordTarget, type WindowRecord } from "./state/windowRegistry.js";

export type { FilterState };

export interface CommandDeps {
  store: SessionStore;
  refresh(): void;
  getFilter(): FilterState;
  setFilter(f: FilterState): void;
  /** Deletes a session through the daemon of its machine. */
  deleteSession(machineId: string, agent: AgentKind, id: string): Promise<void>;
  /** Renames a session through the daemon of its machine. */
  renameSession(machineId: string, agent: AgentKind, id: string, title: string): Promise<void>;
  /** Moves a session to another folder through the daemon of its machine. */
  moveSession(machineId: string, agent: AgentKind, id: string, cwd: string): Promise<void>;
  /** Current tree selection, for commands run from a keybinding. */
  selection(): readonly TreeNode[];
  /** Records a session on its machine for a window on its folder to open. */
  pendingOpen(machineId: string, session: SessionInfo): Promise<void>;
  /** The local window that has `cwd` as one of its folders, if any. */
  windowFor(cwd: string): Promise<WindowRecord | undefined>;
  /** The ssh host of a remote machine, undefined for the local one. */
  sshHost(machineId: string): string | undefined;
  /** The threads of Codex new-chat tabs in this window. */
  codexTabs: Pick<CodexTabTracker, "tabOf">;
  /** Where the Codex process `pid` runs: under this window, under another VS Code window (its name), or neither. */
  codexHolder(pid: number): Promise<{ window: "this" } | { window: "other"; name: string } | undefined>;
  /** Titles of the running sessions a reload of this window would stop; `codexPid` is this window's Codex process. */
  runningHere(codexPid: number): Promise<string[]>;
  /** Records Codex sessions for this window to delete right after its next reload. */
  rememberPendingDeletes(ids: string[]): Promise<void>;
  /**
   * Makes VS Code the active application where focusing one of its windows
   * does not (macOS, see tray/appActivation.ts); does nothing elsewhere.
   * Never rejects. Only for a request that came from outside VS Code.
   */
  activateApp(): Promise<void>;
  log: vscode.OutputChannel;
}

const CLAUDE_EXTENSION = "anthropic.claude-code";
const CODEX_EXTENSION = "openai.chatgpt";
// Exact releases reported in https://github.com/openai/codex/issues/59921.
// Do not assume that later releases have the same startup regression.
const CODEX_UI_STARTUP_VERSIONS = new Set(["26.1021.22027", "26.51021.22027"]);
const CODEX_UI_STARTUP_ISSUE = "https://github.com/openai/codex/issues/59921";
const warnedCodexVersions = new Set<string>();

/** Codex's asynchronous webview timeout is not returned by its open commands. */
function warnAboutCodexStartup(): void {
  const version: unknown = vscode.extensions.getExtension(CODEX_EXTENSION)?.packageJSON.version;
  if (typeof version !== "string" || !CODEX_UI_STARTUP_VERSIONS.has(version) || warnedCodexVersions.has(version)) return;
  warnedCodexVersions.add(version);
  // Keep opening the session; this build can also start successfully.
  void vscode.window.showWarningMessage(
    `Codex ${version} has a reported UI startup bug. If you see "Codex could not start its user interface", this is a known issue in the Codex extension itself and can also happen without AI Agent Sessions. Try a different Codex extension version.`,
    "View Issue",
  ).then((pick) => {
    if (pick === "View Issue") void vscode.env.openExternal(vscode.Uri.parse(CODEX_UI_STARTUP_ISSUE));
  });
}

function sessionOf(node: TreeNode | undefined): { machineId: string; session: SessionInfo } | undefined {
  if (!node || node.kind !== "session") return undefined;
  return { machineId: node.machineId, session: node.row.session };
}

function checkSessionId(id: string): boolean {
  if (isSafeSessionId(id)) return true;
  void vscode.window.showErrorMessage(`Session id ${JSON.stringify(id.slice(0, 80))} has unexpected characters, ignoring.`);
  return false;
}

export const CODEX_EDITOR_VIEW_TYPE ="chatgpt.conversationEditor";

/** Codex custom-editor URI for a local thread: openai-codex://route/local/<id>. */
export function codexConversationUri(sessionId: string): vscode.Uri {
  return vscode.Uri.file(`/local/${sessionId}`).with({ scheme: "openai-codex", authority: "route" });
}

/** The resource of a Codex conversation tab, if `tab` is one. */
function codexTabUri(tab: vscode.Tab | undefined): vscode.Uri | undefined {
  const input = tab?.input;
  return input instanceof vscode.TabInputCustom && input.viewType === CODEX_EDITOR_VIEW_TYPE && input.uri.scheme === "openai-codex" ? input.uri : undefined;
}

/**
 * The key of a Codex tab whose resource names no thread: a new chat, whose
 * thread is told by `CodexTabTracker`.
 */
export function codexNewChatTabKey(tab: vscode.Tab | undefined): string | undefined {
  const uri = codexTabUri(tab);
  return uri && !codexTabSessionId(uri.path) ? uri.toString() : undefined;
}

/** The editor tabs showing the Codex session. */
function codexTabsOf(sessionId: string, newChatTab: string | undefined): vscode.Tab[] {
  const tabs: vscode.Tab[] = [];
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      const uri = codexTabUri(tab);
      if (uri && (codexTabSessionId(uri.path) === sessionId || (newChatTab !== undefined && uri.toString() === newChatTab))) tabs.push(tab);
    }
  }
  return tabs;
}

/** The editor tab already showing the Codex session, if any. */
function codexTabOf(sessionId: string, newChatTab: string | undefined): vscode.Tab | undefined {
  return codexTabsOf(sessionId, newChatTab)[0];
}

const RELOAD_AND_DELETE = "Reload Window and Delete";

/**
 * Codex sessions that the Codex of this window keeps loaded can be deleted
 * only once the window has reloaded; offer that. Their tabs are closed
 * first, or the reload would bring them back and load them again.
 */
export async function offerReloadAndDelete(deps: CommandDeps, held: readonly SessionInfo[], codexPid: number): Promise<void> {
  const one = held.length === 1;
  const titles = held.map((s) => `"${s.title}"`).join(", ");
  const running = await deps.runningHere(codexPid);
  const stops = running.length > 0 ? ` Reloading stops what is running in this window: ${running.map((t) => `"${t}"`).join(", ")}.` : "";
  const pick = await vscode.window.showWarningMessage(
    `${titles} ${one ? "is" : "are"} open in Codex in this window. Codex lets a session go only when its window reloads, or hours after its last tab is closed, so ${one ? "it" : "they"} cannot be deleted now.${stops}`,
    { modal: true },
    RELOAD_AND_DELETE,
  );
  if (pick !== RELOAD_AND_DELETE) return;
  await deps.rememberPendingDeletes(held.map((s) => s.id));
  const tabs = held.flatMap((s) => codexTabsOf(s.id, deps.codexTabs.tabOf(s.id)));
  if (tabs.length > 0) await vscode.window.tabGroups.close(tabs);
  deps.log.appendLine(`[local] reloading the window to delete ${held.map((s) => `codex:${s.id}`).join(", ")}`);
  await vscode.commands.executeCommand("workbench.action.reloadWindow");
}

async function openCodexThread(deps: CommandDeps, sessionId: string): Promise<void> {
  // A tab that already shows the session is brought forward instead of
  // asking Codex, which would open the session in another tab.
  const open = codexTabOf(sessionId, deps.codexTabs.tabOf(sessionId));
  if (open && open.input instanceof vscode.TabInputCustom) {
    await vscode.commands.executeCommand("vscode.openWith", open.input.uri, open.input.viewType, { viewColumn: open.group.viewColumn, preview: false, preserveFocus: false });
    return;
  }
  const target = vscode.workspace.getConfiguration("agentSessions").get<string>("codex.openTarget", "sidebar");
  if (target === "panel") {
    await vscode.commands.executeCommand("vscode.openWith", codexConversationUri(sessionId), CODEX_EDITOR_VIEW_TYPE, {
      preview: false,
      preserveFocus: false,
    });
    return;
  }
  await vscode.env.openExternal(vscode.Uri.parse(`vscode://openai.chatgpt/local/${encodeURIComponent(sessionId)}`));
}

/** Resolves once `extensionId` is installed, or false after `timeoutMs`. */
function waitForExtension(extensionId: string, timeoutMs: number): Promise<boolean> {
  if (vscode.extensions.getExtension(extensionId)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (ok: boolean) => { clearTimeout(timer); sub.dispose(); resolve(ok); };
    const timer = setTimeout(() => done(false), timeoutMs);
    const sub = vscode.extensions.onDidChange(() => { if (vscode.extensions.getExtension(extensionId)) done(true); });
  });
}

/** Offers to install `extensionId`; true once it is installed and the caller can go on. */
async function offerInstall(extensionId: string, name: string): Promise<boolean> {
  const pick = await vscode.window.showErrorMessage(`${name} extension is not installed.`, "Install");
  if (pick !== "Install") return false;
  try {
    await vscode.commands.executeCommand("workbench.extensions.installExtension", extensionId);
  } catch (err) {
    void vscode.window.showErrorMessage(`Installing ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
  if (await waitForExtension(extensionId, 30_000)) return true;
  void vscode.window.showWarningMessage(`${name} did not become available; open the session again once it is installed.`);
  return false;
}

function resumeInTerminal(session: SessionInfo): void {
  const cmd = session.agent === "claude" ? `claude --resume ${session.id}` : `codex resume ${session.id}`;
  const term = vscode.window.createTerminal({ name: `${session.agent}: ${session.title}`, cwd: session.cwd || undefined });
  term.show();
  term.sendText(cmd, false);
}

/** A folder of the machine this window runs on; in a remote window that is the remote host. */
function localFolderUri(cwd: string): vscode.Uri {
  const base = vscode.workspace.workspaceFolders?.[0]?.uri;
  return base && base.scheme !== "file" ? base.with({ path: cwd }) : vscode.Uri.file(cwd);
}

/**
 * Moves sessions of one machine to its folder `cwd`; each then shows under
 * that folder once its daemon reports the change. Failures are shown together.
 */
export async function moveSessions(deps: CommandDeps, machineId: string, sessions: readonly SessionInfo[], cwd: string): Promise<void> {
  const failed: string[] = [];
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Moving to ${cwd}` }, async () => {
    for (const session of sessions) {
      try {
        // The daemon only moves UUID ids; say so here instead of after the round trip.
        if (!isValidSessionId(session.id)) throw new Error("its id is not a session UUID");
        await deps.moveSession(machineId, session.agent, session.id, cwd);
        deps.log.appendLine(`[${machineId}] moved ${session.agent}:${session.id} to ${cwd}`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.log.appendLine(`[${machineId}] move ${session.agent}:${session.id} to ${cwd} failed: ${msg}`);
        failed.push(`"${session.title}": ${msg}`);
      }
    }
  });
  if (failed.length > 0) void vscode.window.showErrorMessage(`Could not move ${failed.join("; ")}`);
}

/** Asks before moving sessions dropped on a folder: a drag is easy to make by accident. */
export async function confirmAndMoveSessions(deps: CommandDeps, machineId: string, sessions: readonly SessionInfo[], cwd: string): Promise<void> {
  const what = sessions.length === 1 ? `"${sessions[0].title}"` : `${sessions.length} sessions`;
  const detail = "The agent will continue the session in the new folder. Paths in its history stay as they were.";
  const pick = await vscode.window.showWarningMessage(`Move ${what} to ${cwd}?`, { modal: true, detail }, "Move");
  if (pick === "Move") await moveSessions(deps, machineId, sessions, cwd);
}

/**
 * Hands a local session over to the window that has its folder open, bringing
 * that window to the front, or to a new window on the folder when none has it.
 * Either window opens the session once it is focused or activated.
 * `fromOutside` says the request came from outside VS Code, which may be
 * behind another application.
 */
export async function handOverToWindow(deps: CommandDeps, session: SessionInfo, fromOutside = false): Promise<"handed" | "failed"> {
  try {
    await deps.pendingOpen("local", session);
  } catch (err) {
    void vscode.window.showErrorMessage(`Cannot hand the session over: ${err instanceof Error ? err.message : String(err)}`);
    return "failed";
  }
  const win = await deps.windowFor(session.cwd).catch((err) => {
    deps.log.appendLine(`[local] looking up the window of ${session.cwd} failed: ${err instanceof Error ? err.message : String(err)}`);
    return undefined;
  });
  const target = win ? windowRecordTarget(win, session.cwd) : session.cwd;
  // On macOS the focus below does not bring VS Code in front of another
  // application (see raiseThisWindow). The session is recorded by now: the
  // application may come up with the very window that is to open it, and a
  // window that is open already looks for a recorded session only when it
  // gets the focus.
  if (fromOutside) await deps.activateApp();
  await vscode.commands.executeCommand("vscode.openFolder", localFolderUri(target), { forceNewWindow: true });
  return "handed";
}

/**
 * Claude Code opens a session of another folder as an empty conversation, so
 * offer to open that folder in a new window, which then opens the session,
 * or to move the session to the folder of this window.
 */
async function offerClaudeFolder(deps: CommandDeps, session: SessionInfo): Promise<void> {
  const why = "Claude Code opens only sessions of the folder open in its window.";
  const here = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  // A session with a live process is refused by the daemon; do not offer it.
  const move = here && !session.live ? `Move to ${basename(here)}` : undefined;
  if (!(await isDirectory(session.cwd))) {
    const pick = await vscode.window.showWarningMessage(`"${session.title}" was started in ${session.cwd}, which no longer exists. ${why}`, ...(move ? [move] : []));
    if (here && move && pick === move) await moveSessions(deps, "local", [session], here);
    return;
  }
  const newWindow = "Open Folder in New Window";
  const terminal = "Resume in Terminal";
  const pick = await vscode.window.showInformationMessage(`"${session.title}" belongs to ${session.cwd}. ${why}`, newWindow, ...(move ? [move] : []), terminal);
  if (here && move && pick === move) {
    await moveSessions(deps, "local", [session], here);
  } else if (pick === newWindow) {
    await handOverToWindow(deps, session);
  } else if (pick === terminal) {
    resumeInTerminal(session);
  }
}

/**
 * A remote session opens in a Remote-SSH window on its folder: the machine's
 * daemon records it, and the extension in that window picks it up on activation.
 */
async function openRemoteSession(deps: CommandDeps, machineId: string, session: SessionInfo, fromOutside = false): Promise<void> {
  const host = deps.sshHost(machineId);
  if (!host) return;
  if (!session.cwd) {
    void vscode.window.showWarningMessage(`"${session.title}" has no folder to open a remote window on.`);
    return;
  }
  try {
    await deps.pendingOpen(machineId, session);
  } catch (err) {
    void vscode.window.showErrorMessage(`Cannot open "${session.title}" on ${host}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  // As in handOverToWindow: once the session is recorded, before the focus.
  if (fromOutside) await deps.activateApp();
  await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.parse(remoteFolderUri(host, session.cwd)), { forceNewWindow: true });
  deps.store.markRead(machineId, session, Date.now());
  deps.refresh();
}

export interface OpenSessionOptions {
  /**
   * A local Claude session of a folder this window does not have goes
   * straight to the window that has it, or to a new one, without asking.
   */
  autoHandOver?: boolean;
  /**
   * The request came from outside VS Code, such as a click in the tray, and
   * this window may be behind others: bring it to the front when the session
   * opens here. A window the session is handed over to comes up by itself.
   * VS Code as a whole may be behind another application as well, see
   * `CommandDeps.activateApp`.
   */
  raise?: boolean;
}

/**
 * Brings this window to the front for a request from outside VS Code:
 * `vscode.openFolder` on the window's own target focuses it (see
 * state/windowRegistry.ts). A window without a folder or with an unsaved
 * multi-root workspace has no such target and stays where it is among the
 * windows of VS Code.
 */
export async function raiseThisWindow(deps: Pick<CommandDeps, "activateApp">): Promise<void> {
  // On macOS that focus only puts the window first among the windows of VS
  // Code: since Electron 7 a window focused by a program does not bring its
  // application to the foreground. Only app.focus({ steal: true }) does, as
  // VS Code's own source notes, and an extension cannot call it. So with
  // another application in front, VS Code is made the active one first; the
  // focus then decides which of its windows is in front.
  await deps.activateApp();
  const ws = vscode.workspace.workspaceFile;
  const target = ws ? (ws.scheme === "file" ? ws : undefined) : vscode.workspace.workspaceFolders?.[0]?.uri;
  if (target) await vscode.commands.executeCommand("vscode.openFolder", target, { forceNewWindow: true });
}

/**
 * Codex opens a thread in any window, so a click from outside VS Code that
 * reached this window goes on to another one only when that window is on the
 * session's folder and this one neither shows the session nor has the folder.
 */
async function codexBelongsElsewhere(deps: CommandDeps, session: SessionInfo): Promise<boolean> {
  if (codexTabOf(session.id, deps.codexTabs.tabOf(session.id))) return false;
  const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  if (await isWindowFolder(session.cwd, folders)) return false;
  if (!(await isDirectory(session.cwd))) return false;
  // A window is told by its first folder, which this one has been checked against.
  return (await deps.windowFor(session.cwd).catch(() => undefined)) !== undefined;
}

export async function openSession(deps: CommandDeps, machineId: string, session: SessionInfo, opts?: OpenSessionOptions): Promise<void> {
  if (machineId !== "local") return openRemoteSession(deps, machineId, session, opts?.raise);
  if (!checkSessionId(session.id)) return;
  if (session.agent === "claude") {
    if (!vscode.extensions.getExtension(CLAUDE_EXTENSION) && !(await offerInstall(CLAUDE_EXTENSION, "Claude Code"))) return;
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const here = await claudeFindsSession(session.cwd, folders);
    if (!here && opts?.autoHandOver && (await isDirectory(session.cwd))) {
      await handOverToWindow(deps, session, opts.raise);
      return;
    }
    if (opts?.raise) await raiseThisWindow(deps);
    if (!here) return offerClaudeFolder(deps, session);
    await vscode.commands.executeCommand("claude-vscode.editor.open", session.id);
  } else if (session.agent === "codex") {
    if (opts?.autoHandOver && (await codexBelongsElsewhere(deps, session))) {
      await handOverToWindow(deps, session, opts.raise);
      return;
    }
    if (opts?.raise) await raiseThisWindow(deps);
    if (!vscode.extensions.getExtension(CODEX_EXTENSION) && !(await offerInstall(CODEX_EXTENSION, "Codex"))) return;
    warnAboutCodexStartup();
    await openCodexThread(deps, session.id);
  } else {
    void vscode.window.showInformationMessage(`Opening ${session.agent} sessions is not supported yet.`);
    return;
  }
  deps.store.markRead(machineId, session, Date.now());
  deps.refresh();
}

/** Starts a new session of `agent` in this window; its extension uses the window folder. */
export async function startNewSession(agent: AgentKind): Promise<void> {
  if (agent === "claude") {
    if (!vscode.extensions.getExtension(CLAUDE_EXTENSION) && !(await offerInstall(CLAUDE_EXTENSION, "Claude Code"))) return;
    await vscode.commands.executeCommand("claude-vscode.editor.open");
  } else if (agent === "codex") {
    if (!vscode.extensions.getExtension(CODEX_EXTENSION) && !(await offerInstall(CODEX_EXTENSION, "Codex"))) return;
    warnAboutCodexStartup();
    const target = vscode.workspace.getConfiguration("agentSessions").get<string>("codex.openTarget", "sidebar");
    if (target === "panel") {
      // Codex's new-panel command reuses a fixed URI, even after that tab
      // navigated to a thread. Give each new chat its own editor resource.
      const uri = vscode.Uri.parse(`openai-codex://route/extension/panel/new?nonce=${randomUUID()}`);
      await vscode.commands.executeCommand("vscode.openWith", uri, CODEX_EDITOR_VIEW_TYPE, {
        preview: false,
        preserveFocus: false,
      });
      return;
    }
    await vscode.commands.executeCommand("chatgpt.openSidebar");
    await vscode.commands.executeCommand("chatgpt.newChat");
  } else {
    void vscode.window.showInformationMessage(`Starting ${agent} sessions is not supported yet.`);
  }
}

const NEW_SESSION_AGENTS: (vscode.QuickPickItem & { agent: AgentKind })[] = [
  { label: "Claude Code", agent: "claude" },
  { label: "Codex", agent: "codex" },
];

/**
 * Starts a new session in the folder of `node`: here when the window is on
 * that folder, otherwise in a window opened on it, which picks the request up
 * like a handed-over session.
 */
async function newSession(deps: CommandDeps, node: ProjectNode): Promise<void> {
  if (!node.cwd) {
    void vscode.window.showWarningMessage("These sessions have no folder to start a new session in.");
    return;
  }
  if (node.machineId === "local" && !(await isDirectory(node.cwd))) {
    void vscode.window.showWarningMessage(`${node.cwd} no longer exists, so a session cannot be started in it.`);
    return;
  }
  const pick = await vscode.window.showQuickPick(NEW_SESSION_AGENTS, { title: `New session in ${node.label}` });
  if (!pick) return;
  let uri: vscode.Uri;
  if (node.machineId === "local") {
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    if (await isWindowFolder(node.cwd, folders)) return startNewSession(pick.agent);
    uri = localFolderUri(node.cwd);
  } else {
    const host = deps.sshHost(node.machineId);
    if (!host) return;
    uri = vscode.Uri.parse(remoteFolderUri(host, node.cwd));
  }
  try {
    await deps.pendingOpen(node.machineId, newSessionRequest(pick.agent, node.cwd, Date.now()));
  } catch (err) {
    void vscode.window.showErrorMessage(`Cannot start a session in ${node.cwd}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  await vscode.commands.executeCommand("vscode.openFolder", uri, { forceNewWindow: true });
}

export function registerSessionCommands(context: vscode.ExtensionContext, deps: CommandDeps): void {
  const reg = (id: string, fn: (node?: TreeNode) => unknown) =>
    context.subscriptions.push(vscode.commands.registerCommand(id, (node?: TreeNode) => fn(node)));
  // Multi-select aware: a context menu passes the clicked node and the
  // selection; a keybinding passes nothing, so read the selection from the tree.
  const regMulti = (id: string, fn: (targets: SessionNode[]) => unknown) =>
    context.subscriptions.push(
      vscode.commands.registerCommand(id, (node?: TreeNode, selected?: TreeNode[]) =>
        fn(selectionTargets(node, node ? selected : deps.selection())),
      ),
    );

  reg("agentSessions.openSession", async (node) => {
    const s = sessionOf(node);
    if (s) await openSession(deps, s.machineId, s.session);
  });
  // Tree item clicks: a single click only selects when agentSessions.openOn is
  // "doubleClick" (the default); the context menu command above always opens.
  const clicks = new DoubleClickDetector();
  reg("agentSessions.clickSession", async (node) => {
    const s = sessionOf(node);
    if (!s) return;
    const mode = vscode.workspace.getConfiguration("agentSessions").get<string>("openOn", "doubleClick");
    if (mode === "doubleClick" && !clicks.click(`${s.machineId}/${s.session.agent}:${s.session.id}`)) return;
    await openSession(deps, s.machineId, s.session);
  });
  reg("agentSessions.newSession", async (node) => {
    if (node?.kind === "project") await newSession(deps, node);
  });
  regMulti("agentSessions.markRead", (targets) => {
    const now = Date.now();
    for (const n of targets) deps.store.markRead(n.machineId, n.row.session, now);
    if (targets.length > 0) deps.refresh();
  });
  regMulti("agentSessions.markUnread", (targets) => {
    for (const n of targets) deps.store.markUnread(n.machineId, n.row.session);
    if (targets.length > 0) deps.refresh();
  });
  regMulti("agentSessions.hideSession", (targets) => {
    for (const n of targets) deps.store.setHidden(n.machineId, n.row.session, true);
    if (targets.length > 0) deps.refresh();
  });
  reg("agentSessions.unhideSession", (node) => {
    const s = sessionOf(node);
    if (!s) return;
    deps.store.setHidden(s.machineId, s.session, false);
    deps.refresh();
  });
  const setPinned = (targets: SessionNode[], pinned: boolean) => {
    for (const n of targets) deps.store.setPinned(n.machineId, n.row.session, pinned);
    if (targets.length > 0) deps.refresh();
  };
  regMulti("agentSessions.pinSession", (targets) => setPinned(targets, true));
  regMulti("agentSessions.unpinSession", (targets) => setPinned(targets, false));
  // Folder hiding is a mark of its own, so the sessions keep theirs.
  const setProjectHidden = (node: TreeNode | undefined, hidden: boolean) => {
    if (!node || node.kind !== "project") return;
    deps.store.setProjectHidden(node.machineId, node.cwd, hidden);
    deps.refresh();
  };
  reg("agentSessions.hideProject", (node) => setProjectHidden(node, true));
  reg("agentSessions.unhideProject", (node) => setProjectHidden(node, false));
  reg("agentSessions.copySessionId", async (node) => {
    const s = sessionOf(node);
    if (s && checkSessionId(s.session.id)) await vscode.env.clipboard.writeText(s.session.id);
  });
  reg("agentSessions.resumeInTerminal", (node) => {
    const s = sessionOf(node);
    if (!s || s.machineId !== "local" || !checkSessionId(s.session.id)) return;
    resumeInTerminal(s.session);
  });
  // One session at a time: the one the command was run on, or for the
  // keybinding, which passes nothing, the only selected one.
  reg("agentSessions.renameSession", async (node) => {
    const selected = deps.selection();
    const s = sessionOf(node ?? (selected.length === 1 ? selected[0] : undefined));
    if (!s) return;
    const { machineId, session } = s;
    if (session.agent !== "claude" && session.agent !== "codex") {
      void vscode.window.showInformationMessage(`Renaming ${session.agent} sessions is not supported.`);
      return;
    }
    // The daemon only renames UUID ids; say so here instead of after the round trip.
    if (!isValidSessionId(session.id)) {
      void vscode.window.showErrorMessage(`"${session.title}" cannot be renamed: its id is not a session UUID.`);
      return;
    }
    const typed = await vscode.window.showInputBox({
      title: "Rename Session",
      prompt: `The new name is written by ${session.agent === "claude" ? "Claude Code" : "Codex"} itself, so it shows there as well.`,
      value: session.title,
      validateInput: (value) => {
        const problem = sessionTitleProblem(value.trim());
        return problem ? problem[0].toUpperCase() + problem.slice(1) : undefined;
      },
    });
    if (typed === undefined) return;
    const title = typed.trim();
    if (title === session.title) return;
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Renaming "${session.title}"` }, () =>
        deps.renameSession(machineId, session.agent, session.id, title),
      );
      deps.log.appendLine(`[${machineId}] renamed ${session.agent}:${session.id}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      deps.log.appendLine(`[${machineId}] rename ${session.agent}:${session.id} failed: ${msg}`);
      void vscode.window.showErrorMessage(`Could not rename "${session.title}": ${msg}`);
    }
  });
  regMulti("agentSessions.deleteSession", async (targets) => {
    const skipped: string[] = [];
    const candidates = targets.filter((n) => {
      const { session } = n.row;
      // The daemon only deletes UUID ids; say so here instead of after the round trip.
      if (!isValidSessionId(session.id)) {
        skipped.push(`"${session.title}": id is not a session UUID`);
        return false;
      }
      if (session.status === "running") {
        skipped.push(`"${session.title}": running`);
        return false;
      }
      return true;
    });
    if (skipped.length > 0) void vscode.window.showWarningMessage(`Skipped: ${skipped.join("; ")}`);
    if (candidates.length === 0) return;
    const titles = candidates.map((n) => `"${n.row.session.title}"`);
    const shown = titles.length > 5 ? `${titles.slice(0, 5).join(", ")} and ${titles.length - 5} more` : titles.join(", ");
    const what = candidates.length === 1 ? `Delete ${shown} permanently?` : `Delete ${candidates.length} sessions permanently? ${shown}.`;
    const pick = await vscode.window.showWarningMessage(`${what} This cannot be undone.`, { modal: true }, "Delete");
    if (pick !== "Delete") return;
    const failed: string[] = [];
    const heldHere: SessionInfo[] = [];
    let codexPid = 0;
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: candidates.length === 1 ? `Deleting ${shown}` : `Deleting ${candidates.length} sessions` }, async () => {
      for (const n of candidates) {
        const { machineId } = n;
        const { session } = n.row;
        try {
          await deps.deleteSession(machineId, session.agent, session.id);
          deps.log.appendLine(`[${machineId}] deleted ${session.agent}:${session.id}`);
          deps.store.forget(machineId, session);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          deps.log.appendLine(`[${machineId}] delete ${session.agent}:${session.id} failed: ${msg}`);
          const holder = machineId === "local" && session.agent === "codex" ? codexHolderFromError(msg) : undefined;
          const where = holder === undefined ? undefined : await deps.codexHolder(holder);
          if (holder !== undefined && where?.window === "this") {
            heldHere.push(session);
            codexPid = holder;
            continue;
          }
          const why = where?.window === "other" ? `it is open in Codex in the VS Code window "${where.name}", which keeps it until it reloads; reload that window, then delete it` : msg;
          failed.push(`"${session.title}": ${why}`);
        }
      }
    });
    if (failed.length > 0) void vscode.window.showErrorMessage(`Could not delete ${failed.join("; ")}`);
    deps.refresh();
    if (heldHere.length > 0) await offerReloadAndDelete(deps, heldHere, codexPid);
  });
  reg("agentSessions.refresh", () => deps.refresh());
  reg("agentSessions.showLog", () => deps.log.show());
  reg("agentSessions.toggleRemote", () => {
    const f = deps.getFilter();
    deps.setFilter({ ...f, showRemote: !f.showRemote });
    deps.refresh();
  });
  const toggleHidden = async () => {
    const cfg = vscode.workspace.getConfiguration("agentSessions");
    await cfg.update("showHidden", !cfg.get<boolean>("showHidden", false), vscode.ConfigurationTarget.Global);
    deps.refresh();
  };
  reg("agentSessions.toggleHidden", toggleHidden);
  reg("agentSessions.toggleHiddenActive", toggleHidden);
  const filterSessions = async () => {
    const hasWorkspace = (vscode.workspace.workspaceFolders?.length ?? 0) > 0;
    const items = buildFilterItems(deps.getFilter(), hasWorkspace).map((i): vscode.QuickPickItem & { id?: FilterPickId } =>
      i.kind === "separator"
        ? { label: i.label, kind: vscode.QuickPickItemKind.Separator }
        : { id: i.id, label: i.label, description: i.description, picked: i.picked },
    );
    const picks = await vscode.window.showQuickPick(items, { canPickMany: true, title: "Filter sessions" });
    if (!picks) return;
    const ids = picks.flatMap((p) => ((p as { id?: FilterPickId }).id ? [(p as { id: FilterPickId }).id] : []));
    deps.setFilter(applyFilterPicks(ids));
    deps.refresh();
  };
  reg("agentSessions.filterAgents", filterSessions);
  reg("agentSessions.filterSessionsActive", filterSessions);
}
