import * as vscode from "vscode";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { codexHolderFromError, codexThreadHolder, type AgentKind, type SessionInfo } from "@agent-sessions/core";
import { clearPendingOpen, PROTOCOL_VERSION, readPendingOpen } from "@agent-sessions/daemon";
import { daemonVersionAction, protocolMismatchAction } from "./connection/daemonUpgrade.js";
import { isProtocolMismatch, MachineConnection, type ProcessFactory } from "./connection/machineConnection.js";
import { connectLocalDaemon, localDaemonPaths } from "./connection/localConnection.js";
import { daemonBuildId, daemonFreshForMs, daemonProcessAlive, readDaemonPid, stopDaemonProcess } from "./connection/sharedDaemon.js";
import { spawnSshDaemon } from "./connection/sshConnection.js";
import { createSshRunner } from "./connection/sshRunner.js";
import { CODEX_EDITOR_VIEW_TYPE, codexNewChatTabKey, confirmAndMoveSessions, openSession, raiseThisWindow, registerSessionCommands, startNewSession, type CommandDeps, type FilterState } from "./commands.js";
import { canonical, claudeFindsSession, isNewSessionRequest, pendingSessionFor } from "./claudeFolder.js";
import { findWindowForFolder, readWindowRecord, removeWindowRecord, windowLabel, writeWindowRecord } from "./state/windowRegistry.js";
import { duePendingDeletes, PENDING_DELETES_KEY } from "./state/pendingDeletes.js";
import { parseMachinesFileStrict, readMachinesFile, serializeMachinesFile, writeMachinesFile, type MachinesFile } from "./machines/machinesFile.js";
import { registerMachineCommands } from "./machines/machinesUi.js";
import { remoteDaemonPath } from "./machines/prepare.js";
import { SessionMarks } from "./state/marks.js";
import { SharedMarksStore } from "./state/sharedMarks.js";
import { attentionBadge, attentionRows, attentionSnapshot, AttentionTracker, burstTitle, gainedAttention, notificationPlan, NOTIFY_SETTLE_MS, toastText } from "./state/attention.js";
import { markKey } from "./state/marks.js";
import { CLAIM_MAX_AGE_MS, claimNotification, pruneNotifyClaims } from "./tray/notifyClaim.js";
import { handleRequest, registerUriHandler, type UriHandlerDeps } from "./tray/uriHandler.js";
import { DARWIN_SPAWN_WAIT_MS, parseTrayBuild, TrayClient, trayBinaryPath, trayBuildPath, trayLogPath, trayPlatform, traySocketPath, vscodeCliPath, type TrayDelivery, type TrayNotification } from "./tray/trayClient.js";
import { nodeTrayIo } from "./tray/trayIo.js";
import { appActivation, appActivator } from "./tray/appActivation.js";
import { SessionStore, type SessionRow } from "./state/sessionStore.js";
import { parentPid } from "./state/processParent.js";
import { CodexTabTracker } from "./state/codexTabs.js";
import { codexTabSessionId, pickByElimination, pickViewed, tabCandidates, type AgentTab } from "./state/viewedSession.js";
import { SessionsDragAndDrop } from "./tree/dragDropController.js";
import type { MachineInput } from "./tree/treeModel.js";
import { SessionsTreeProvider } from "./tree/treeProvider.js";

const LOCAL_ID = "local";
const FILTER_KEY = "agentSessions.filter";
const AUTO_RESTART_INTERVAL_MS = 60_000;
let activeMarksStore: SharedMarksStore | undefined;
/** How long a URI that came before a machine's first list waits for it. */
const FIRST_LIST_WAIT_MS = 10_000;
// VS Code prefixes the view type of a webview panel in its tab input.
const CLAUDE_PANEL_VIEW_TYPE = "claudeVSCodePanel";

// Injected by esbuild from packages/daemon/package.json; absent under tsc. The
// full daemon version adds a hash of the bundled daemon.mjs, see daemonBuildId.
declare const __DAEMON_VERSION__: string | undefined;
const BUNDLED_DAEMON_VERSION = typeof __DAEMON_VERSION__ === "string" ? __DAEMON_VERSION__ : undefined;

/** Whether process `pid` exists; EPERM means it does, under another user. */
/** Codex's directory on this machine, as the local daemon reads it. */
function codexHome(): string {
  return process.env.CODEX_HOME ?? join(homedir(), ".codex");
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const log = vscode.window.createOutputChannel("Agent Sessions");
  // The channel is registered for disposal at the end of activate(), after the
  // connections, so that shutdown log lines never hit a disposed channel.
  const appendLog = (line: string) => {
    try {
      log.appendLine(line);
    } catch {
      // channel already disposed during deactivation
    }
  };

  // globalState writes a whole snapshot of the extension's data. Concurrent
  // windows can overwrite unrelated marks, so it is only a migration source.
  let refreshMarks = () => {};
  const reportMarksError = (error: unknown) => {
    appendLog(`[marks] ${String(error)}`);
    void vscode.window.showErrorMessage("Agent Sessions: could not save or read session marks. See the Agent Sessions output for details.");
  };
  let sharedMarks: SharedMarksStore;
  try {
    sharedMarks = await SharedMarksStore.open(join(context.globalStorageUri.fsPath, "marks-v1"), context.globalState, {
      onChange: () => refreshMarks(),
      onError: reportMarksError,
    });
  } catch (error) {
    reportMarksError(error);
    log.dispose();
    return;
  }
  context.subscriptions.push(sharedMarks);
  activeMarksStore = sharedMarks;
  const marks = new SessionMarks(sharedMarks);
  const store = new SessionStore(marks);
  const attention = new AttentionTracker(marks);
  const claimsDir = join(context.globalStorageUri.fsPath, "notified");
  const windowsDir = join(context.globalStorageUri.fsPath, "windows");
  pruneNotifyClaims(claimsDir, Date.now(), CLAIM_MAX_AGE_MS).catch((err) => appendLog(`[attention] pruning old notification claims failed: ${String(err)}`));
  let trayBinary = trayBinaryPath(context.extensionPath, process.platform, process.arch);
  if (trayBinary !== undefined && !existsSync(trayBinary)) {
    appendLog(process.platform === "darwin" ? "[tray] this build of the extension has no tray helper for macOS (it is built on macOS only)" : "[tray] tray helper binary missing, built without Go?");
    trayBinary = undefined;
  }
  // When the helper of this extension was built; a running one that is older is replaced.
  let trayBuild: number | undefined;
  if (trayBinary !== undefined) {
    try {
      trayBuild = parseTrayBuild(await readFile(trayBuildPath(context.extensionPath, process.platform), "utf8"))?.build;
    } catch {
      // a build that did not record it: a running helper is never replaced
    }
  }
  const traySocket = traySocketPath(process.env, homedir(), process.platform);
  const tray = new TrayClient({
    socketPath: traySocket,
    binaryPath: trayBinary,
    ownBuild: trayBuild,
    spawnWaitMs: process.platform === "darwin" ? DARWIN_SPAWN_WAIT_MS : undefined,
    ...nodeTrayIo(join(context.globalStorageUri.fsPath, "tray"), appendLog),
    log: appendLog,
    onAction: (req) => handleRequest(req, requestDeps),
  });
  const connections = new Map<string, MachineConnection>();
  // Machines whose first list of sessions has come, and requests waiting for one.
  const listedMachines = new Set<string>();
  const listWaiters = new Map<string, (() => void)[]>();
  const listed = (id: string) => {
    listedMachines.add(id);
    listWaiters.get(id)?.forEach((wake) => wake());
    listWaiters.delete(id);
  };
  const whenListed = (id: string, timeoutMs: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      listWaiters.set(id, [...(listWaiters.get(id) ?? []), () => (clearTimeout(timer), resolve())]);
    });
  const daemonPath = context.asAbsolutePath("dist/daemon.mjs");
  let bundledDaemonVersion: string | undefined;
  if (BUNDLED_DAEMON_VERSION !== undefined) {
    try {
      bundledDaemonVersion = `${BUNDLED_DAEMON_VERSION}+${await daemonBuildId(daemonPath)}`;
    } catch (err) {
      appendLog(`[${LOCAL_ID}] cannot hash ${daemonPath}: ${String(err)}`);
    }
  }
  const machinesPath = join(context.globalStorageUri.fsPath, "machines.json");
  const loadedMachines = await readMachinesFile(machinesPath);
  let machines: MachinesFile = loadedMachines ?? { version: 1, machines: [] };
  let lastMachinesText: string | undefined = loadedMachines ? serializeMachinesFile(machines) : undefined;
  // While set, machines.json on disk is invalid and must not be overwritten.
  let machinesFileBroken = loadedMachines === undefined;
  const brokenMessage = "machines.json is invalid, fix it by hand; machine commands are disabled until then";
  if (machinesFileBroken) {
    appendLog(`[machines] ${machinesPath} is not valid, not reading or writing it until it is fixed`);
    void vscode.window.showWarningMessage(brokenMessage);
  }

  const cfg = () => vscode.workspace.getConfiguration("agentSessions");
  const sshPath = () => cfg().get<string>("ssh.path", "ssh");

  const stored = context.workspaceState.get<Partial<FilterState>>(FILTER_KEY);
  let filter: FilterState = {
    agents: stored?.agents,
    showRemote: stored?.showRemote ?? true,
    workspaceOnly: stored?.workspaceOnly ?? true,
  };
  const updateFilterContext = () => {
    const active = filter.agents !== undefined || filter.workspaceOnly || !filter.showRemote;
    void vscode.commands.executeCommand("setContext", "agentSessions.filterActive", active);
  };
  updateFilterContext();
  // Drives the eye / eye-closed icon of the hidden-sessions toggle.
  const updateShowHiddenContext = () => {
    void vscode.commands.executeCommand("setContext", "agentSessions.showHidden", cfg().get<boolean>("showHidden", false));
  };
  updateShowHiddenContext();

  const tree = new SessionsTreeProvider(
    {
      machines: (): MachineInput[] => {
        const local = connections.get(LOCAL_ID);
        const list: MachineInput[] = [{ id: LOCAL_ID, name: "This machine", isLocal: true, state: local?.state ?? "disconnected", error: local?.error }];
        for (const m of machines.machines) {
          const c = connections.get(m.id);
          list.push({ id: m.id, name: m.name, isLocal: false, state: c?.state ?? "disconnected", error: c?.error, home: c?.home ?? m.remoteHome, autoConnect: m.autoConnect });
        }
        return list;
      },
      rows: () => new Map<string, SessionRow[]>(store.machineIds().map((id) => [id, store.rows(id)])),
      filter: () => ({ agents: filter.agents ? new Set<AgentKind>(filter.agents) : undefined, showRemote: filter.showRemote, workspaceOnly: filter.workspaceOnly, showHidden: cfg().get<boolean>("showHidden", false) }),
      machineEnabled: (id) => machines.machines.find((m) => m.id === id)?.enabled ?? true,
      isProjectHidden: (id, cwd) => store.isProjectHidden(id, cwd),
    },
    vscode.Uri.joinPath(context.extensionUri, "resources"),
    homedir(),
  );
  // Sessions dragged onto a folder move there; sessionDeps is set up further down.
  const dragAndDropController = new SessionsDragAndDrop((plan) => confirmAndMoveSessions(sessionDeps, plan.machineId, plan.sessions.map((n) => n.row.session), plan.cwd));
  const treeView = vscode.window.createTreeView("agentSessions.view", { treeDataProvider: tree, showCollapseAll: true, canSelectMany: true, dragAndDropController });
  context.subscriptions.push(tree, treeView);
  // The agent icon of the tree, for the desktop notification; undefined when the build lacks it.
  const agentIconPath = (agent: string): string | undefined => {
    const p = join(context.extensionPath, "resources", `${agent}.svg`);
    return existsSync(p) ? p : undefined;
  };
  const machineName = (id: string): string => (id === LOCAL_ID ? "This machine" : (machines.machines.find((m) => m.id === id)?.name ?? id));

  // The badge, the tray and the notifications follow every tree refresh.
  // Refreshes come in bursts (one per machine, one per mark), so they are
  // coalesced; notifications wait NOTIFY_SETTLE_MS more, for the marks of
  // other windows.
  const currentAttention = () => attentionRows(new Map(store.machineIds().map((id) => [id, store.rows(id)])), (m, cwd) => store.isProjectHidden(m, cwd));
  // The helper lives on this machine's desktop: a remote window would start it on the remote host.
  const trayWanted = () => trayPlatform(process.platform) && vscode.env.remoteName === undefined && cfg().get<boolean>("tray", true);
  let attentionBefore = new Map<string, number>();
  const showAttention = async (rows: SessionRow[]): Promise<void> => {
    treeView.badge = attentionBadge(rows.length);
    attentionBefore = attentionSnapshot(rows);
    const trayOn = trayWanted();
    tray.setEnabled(trayOn);
    if (trayOn) {
      await tray.setState({
        scheme: vscode.env.uriScheme,
        cli: vscodeCliPath(vscode.env.appRoot, vscode.env.uriScheme, existsSync),
        sessions: rows.map((r) => ({ machine: r.machineId, machineName: machineName(r.machineId), agent: r.session.agent, id: r.session.id, title: r.session.title })),
      });
    }
  };
  // Hands a notification to the tray helper and waits for its word on it.
  // Not ok: the system did not show it, and the caller shows a VS Code
  // message, as it does without a helper.
  let deniedHintLogged = false;
  const notifyThroughTray = async (n: TrayNotification): Promise<TrayDelivery> => {
    const delivery = await tray.deliver(n);
    if (delivery.ok || delivery.why === "no-helper") return delivery;
    appendLog(`[tray] notification "${n.title}" not shown by the system (${delivery.why === "refused" ? (delivery.error ?? delivery.reason ?? "refused") : "the helper did not answer"}); showing a VS Code message instead`);
    // Told once per window: the setting is the user's choice, and every notification runs into it.
    if (delivery.why === "refused" && delivery.reason === "denied" && process.platform === "darwin" && !deniedHintLogged) {
      deniedHintLogged = true;
      appendLog("[tray] macOS does not let Agent Sessions show notifications. To turn them on: System Settings > Notifications > Agent Sessions > Allow notifications.");
    }
    return delivery;
  };
  const showSessionNotification = async (r: SessionRow): Promise<void> => {
    const where = `${machineName(r.machineId)} · ${r.session.cwd}`;
    if ((await notifyThroughTray({ title: r.session.title, body: where, session: { machine: r.machineId, agent: r.session.agent, id: r.session.id }, icon: agentIconPath(r.session.agent) })).ok) return;
    void vscode.window.showInformationMessage(toastText(r.session.title, where), "Open").then((pick) => {
      if (pick === "Open") void openSession(sessionDeps, r.machineId, r.session);
    });
  };
  const showSummaryNotification = async (count: number): Promise<void> => {
    if ((await notifyThroughTray({ title: burstTitle(count), body: "" })).ok) return;
    void vscode.window.showInformationMessage(`Agent Sessions: ${burstTitle(count)}`, "Show").then((pick) => {
      if (pick === "Show") void vscode.commands.executeCommand("agentSessions.view.focus");
    });
  };
  // "Send Test Notification": the way of a real notification, with every
  // step written to the output, to tell what the system does with them.
  const sendTestNotification = async (): Promise<void> => {
    log.show(true);
    const title = "Agent Sessions test notification";
    appendLog(`[tray] test notification: sending "${title}"`);
    if (!trayPlatform(process.platform)) appendLog(`[tray] test notification: there is no tray helper for ${process.platform}`);
    else if (vscode.env.remoteName !== undefined) appendLog("[tray] test notification: this is a remote window, the tray helper is used only in local windows");
    else if (!cfg().get<boolean>("tray", true)) appendLog("[tray] test notification: the agentSessions.tray setting is off, so there is no tray helper");
    else if (trayBinary === undefined) appendLog("[tray] test notification: this build of the extension has no tray helper for this platform");
    // Connects to the helper, starting it when none runs, as a refresh of
    // the list does, but without waiting out the pause after a failed attempt.
    const trayOn = trayWanted();
    tray.setEnabled(trayOn);
    if (trayOn) await tray.retry();
    const delivery = await notifyThroughTray({ title, body: "A click on it shows the Agent Sessions view." });
    if (delivery.ok) {
      appendLog(delivery.confirmed ? "[tray] test notification: the system took it from the tray helper" : "[tray] test notification: handed to a tray helper of an older version, which does not say whether the system showed it");
    } else {
      if (delivery.why === "no-helper") appendLog("[tray] test notification: no tray helper is connected; showing a VS Code message instead");
      void vscode.window.showInformationMessage(`Agent Sessions: ${title}`, "Show").then((pick) => {
        if (pick === "Show") void vscode.commands.executeCommand("agentSessions.view.focus");
      });
    }
    const helper = tray.helperBuild;
    if (helper) appendLog(`[tray] test notification: helper build ${helper.build} (${helper.commit || "unknown commit"}), this extension brings build ${trayBuild ?? "unknown"}`);
    appendLog(`[tray] test notification: the log of the tray helper is ${trayLogPath(traySocket)}`);
  };
  // A failed claim (not "taken by another window") announces anyway: a
  // duplicate is better than silence.
  const claim = (r: SessionRow) =>
    claimNotification(claimsDir, markKey(r.machineId, r.session), r.session.updatedAt).catch((err) => {
      appendLog(`[attention] notification claim failed: ${String(err)}`);
      return true;
    });
  const announce = async (): Promise<void> => {
    if (disposed) return;
    const rows = currentAttention();
    await showAttention(rows);
    if (disposed || attention.seedIfNeeded(rows)) return;
    const candidates = attention.toNotify(rows);
    if (candidates.length === 0 || !cfg().get<boolean>("notifications", true)) return;
    const won = await Promise.all(candidates.map(claim));
    const fresh = candidates.filter((_, i) => won[i]);
    if (disposed) return;
    const plan = notificationPlan(fresh);
    if (plan.kind === "summary") await showSummaryNotification(plan.count);
    else await Promise.all(plan.rows.map(showSessionNotification));
  };
  let notifyTimer: ReturnType<typeof setTimeout> | undefined;
  const updateAttention = async (): Promise<void> => {
    if (disposed) return;
    const rows = currentAttention();
    if (gainedAttention(attentionBefore, rows) && !notifyTimer) {
      notifyTimer = setTimeout(() => {
        notifyTimer = undefined;
        announce().catch((err) => appendLog(`[attention] notifications failed: ${String(err)}`));
      }, NOTIFY_SETTLE_MS);
    }
    await showAttention(rows);
  };
  let attentionTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleAttention = () => {
    if (disposed || attentionTimer) return;
    attentionTimer = setTimeout(() => {
      attentionTimer = undefined;
      updateAttention().catch((err) => appendLog(`[attention] update failed: ${String(err)}`));
    }, 100);
  };
  const refresh = () => {
    tree.refresh();
    scheduleAttention();
  };
  refreshMarks = refresh;

  // A session whose tab is in front of the user in this focused window is
  // being read, so activity that arrives meanwhile, or that the user comes
  // back to, does not leave it unread. A session at work counts too when the
  // user was told about it and has not read it since: its next finished turn
  // is announced only once it is read or sent a prompt (see
  // AttentionTracker.toNotify). Agent views outside the editor area (the
  // Claude Code and Codex sidebars) are not tabs and are not seen here.
  const activeAgentTab = (): AgentTab | undefined => {
    if (!vscode.window.state.focused) return undefined;
    const tab = vscode.window.tabGroups.activeTabGroup.activeTab;
    const input = tab?.input;
    if (input instanceof vscode.TabInputWebview && input.viewType.endsWith(CLAUDE_PANEL_VIEW_TYPE)) return { agent: "claude", label: tab?.label ?? "" };
    if (input instanceof vscode.TabInputCustom && input.viewType === CODEX_EDITOR_VIEW_TYPE && input.uri.scheme === "openai-codex") {
      const newChat = codexNewChatTabKey(tab);
      const sessionId = newChat ? codexTabs.sessionOf(newChat) : codexTabSessionId(input.uri.path);
      if (sessionId) return { agent: "codex", sessionId };
    }
    return undefined;
  };
  // Codex new-chat tabs do not name their thread; it is told by the tab that
  // was in front when the thread was created (see state/codexTabs.ts).
  const codexTabs = new CodexTabTracker();
  const trackCodexTabs = () => {
    const now = Date.now();
    codexTabs.noteActive(now, vscode.window.state.focused ? codexNewChatTabKey(vscode.window.tabGroups.activeTabGroup.activeTab) : undefined);
    const open = new Set<string>();
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) {
        const key = codexNewChatTabKey(tab);
        if (key) open.add(key);
      }
    }
    const threads = store.rows(LOCAL_ID).filter((r) => r.session.agent === "codex").map((r) => r.session);
    codexTabs.update(threads, open, now);
  };
  const isClaudeTab = (tab: vscode.Tab): boolean => tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith(CLAUDE_PANEL_VIEW_TYPE);
  // Claude Code runs the sessions of this window's tabs as children of the
  // extension host, the process this extension runs in as well. Their ids
  // come from Claude Code's own registry, so they hold whatever a tab is called.
  const ownedClaudeRows = async (rows: readonly SessionRow[]): Promise<SessionRow[]> => {
    const owned: SessionRow[] = [];
    for (const r of rows) {
      if (r.session.agent === "claude" && r.session.live && (await parentPid(r.session.live.pid)) === process.pid) owned.push(r);
    }
    return owned;
  };
  const viewedClaudeRow = async (tab: AgentTab & { agent: "claude" }, rows: readonly SessionRow[]): Promise<SessionRow | undefined> => {
    const owned = await ownedClaudeRows(rows);
    const ownedByLabel = tabCandidates(tab, owned);
    if (ownedByLabel.length === 1) return ownedByLabel[0];
    // A tab whose session has no process yet: Claude Code shows only sessions
    // of the window folder; a session of the same title elsewhere is not it.
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const candidates: SessionRow[] = [];
    for (const r of tabCandidates(tab, rows)) if (await claudeFindsSession(r.session.cwd, folders)) candidates.push(r);
    if (candidates.length > 0) return pickViewed(candidates);
    // The label matches no title: the session was renamed while its tab was open.
    const active = vscode.window.tabGroups.activeTabGroup.activeTab;
    const otherLabels = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t !== active && isClaudeTab(t)).map((t) => t.label);
    return pickByElimination(otherLabels, owned);
  };
  const markViewedRead = async (): Promise<void> => {
    const tab = activeAgentTab();
    if (!tab) return;
    const rows = store.rows(LOCAL_ID);
    // Mostly nothing waits to be read, and telling which Claude session a tab shows is costly.
    if (!rows.some((r) => r.session.agent === tab.agent && store.awaitsRead(r))) return;
    const viewed = tab.agent === "claude" ? await viewedClaudeRow(tab, rows) : pickViewed(tabCandidates(tab, rows));
    if (!viewed || !store.awaitsRead(viewed)) return;
    store.markRead(LOCAL_ID, viewed.session, Date.now());
    refresh();
  };
  const onViewChange = () => {
    trackCodexTabs();
    markViewedRead().catch((err) => appendLog(`[${LOCAL_ID}] marking the viewed session read failed: ${String(err)}`));
  };
  context.subscriptions.push(
    vscode.window.tabGroups.onDidChangeTabs(onViewChange),
    vscode.window.tabGroups.onDidChangeTabGroups(onViewChange),
    vscode.window.onDidChangeWindowState(onViewChange),
  );

  const makeConnection = (id: string): MachineConnection | undefined => {
    const existing = connections.get(id);
    if (existing) return existing;
    let factory: ProcessFactory;
    if (id === LOCAL_ID) {
      factory = () => connectLocalDaemon(daemonPath, appendLog);
    } else {
      if (!machines.machines.some((x) => x.id === id)) return undefined;
      factory = () => {
        const m = machines.machines.find((x) => x.id === id);
        if (!m) throw new Error("machine removed");
        if (!m.remoteNode || !m.remoteHome) throw new Error("machine is not prepared, run Prepare Machine");
        return spawnSshDaemon(sshPath(), m.sshHost, m.remoteNode, remoteDaemonPath(m.remoteHome), appendLog);
      };
    }
    // Assigned right after construction; the callback reads it later.
    let conn: MachineConnection | undefined = undefined;
    conn = new MachineConnection(
      id,
      factory,
      {
        onStateChange: (state, error) => {
          appendLog(`[${id}] ${state}${error ? `: ${error}` : ""}`);
          refresh();
          if (id === LOCAL_ID && state === "connected") checkLocalDaemonVersion(conn);
          if (state === "error" && isProtocolMismatch(error)) {
            if (id === LOCAL_ID) onLocalProtocolMismatch(conn, error);
            else onRemoteProtocolMismatch(id, error ?? "");
          }
        },
        onSessions: (sessions) => {
          store.setMachineSessions(id, sessions);
          listed(id);
          refresh();
          if (id === LOCAL_ID) onViewChange();
        },
        onWarning: (message) => appendLog(`[${id}] ${message}`),
      },
      {
        autoReconnect: id === LOCAL_ID || (machines.machines.find((x) => x.id === id)?.autoConnect ?? false),
        // A remote daemon is replaced only by Prepare Machine; retrying cannot help.
        retryOnProtocolMismatch: id === LOCAL_ID,
      },
    );
    connections.set(id, conn);
    return conn;
  };

  const connect = (id: string) => {
    const m = machines.machines.find((x) => x.id === id);
    if (id !== LOCAL_ID && m && !m.enabled) {
      void vscode.window.showWarningMessage(`${m.name} is disabled.`);
      return;
    }
    makeConnection(id)?.connect();
  };
  const dropConnection = (id: string) => {
    connections.get(id)?.dispose();
    connections.delete(id);
    store.removeMachine(id);
  };
  const disconnect = (id: string) => {
    dropConnection(id);
    refresh();
  };

  // A shared daemon newer than this window was started by an updated window;
  // replacing it would only make the windows restart each other. Say so once.
  let newerDaemonWarned = false;
  const onNewerLocalDaemon = (what: string) => {
    appendLog(`[${LOCAL_ID}] local daemon is newer than this extension (${what}), leaving it running`);
    if (newerDaemonWarned) return;
    newerDaemonWarned = true;
    void vscode.window.showWarningMessage(`Agent Sessions: the running daemon is from a newer version of the extension (${what}). Reload this window or update the extension.`);
  };

  // Restarts the shared daemon when it is older than the bundled one (see
  // daemonVersionAction), unless it was started less than a minute ago (see
  // daemonFreshForMs); then checks again once that minute is over.
  let versionCheckTimer: ReturnType<typeof setTimeout> | undefined;
  const checkLocalDaemonVersion = (c: MachineConnection | undefined) => {
    const running = c?.daemonVersion;
    if (!c || bundledDaemonVersion === undefined || running === undefined) return;
    const action = daemonVersionAction(running, bundledDaemonVersion);
    if (action === "keep") return;
    if (action === "newer") {
      onNewerLocalDaemon(`${running}, bundled ${bundledDaemonVersion}`);
      return;
    }
    void daemonFreshForMs(localDaemonPaths().version, running, Date.now()).then((freshMs) => {
      if (connections.get(LOCAL_ID) !== c || c.state !== "connected" || c.daemonVersion !== running) return;
      if (freshMs > 0) {
        appendLog(`[${LOCAL_ID}] local daemon ${running} is older than bundled ${bundledDaemonVersion} but was just started, checking again in ${Math.ceil(freshMs / 1000)} s`);
        if (versionCheckTimer) clearTimeout(versionCheckTimer);
        versionCheckTimer = setTimeout(() => {
          versionCheckTimer = undefined;
          checkLocalDaemonVersion(c);
        }, freshMs + 100);
        return;
      }
      appendLog(`[${LOCAL_ID}] local daemon ${running} is older than bundled ${bundledDaemonVersion}, restarting`);
      void restartLocalDaemon(true);
    });
  };

  // A shared daemon that speaks another protocol never says hello, so the
  // version check above never runs. An older one (started by an older version
  // still running) is restarted the same way, with the same one-minute grace
  // for a daemon that some window has just started; the connection keeps
  // retrying meanwhile, and every failed attempt comes back here. A newer one
  // is left alone.
  const onLocalProtocolMismatch = (c: MachineConnection | undefined, error: string | undefined) => {
    if (!c) return;
    const action = protocolMismatchAction(error, PROTOCOL_VERSION);
    if (action === "newer") {
      onNewerLocalDaemon(error ?? "");
      return;
    }
    if (action !== "restart") {
      appendLog(`[${LOCAL_ID}] cannot tell the local daemon's protocol from "${error ?? ""}", leaving it running`);
      return;
    }
    if (versionCheckTimer || restarting) return;
    const versionFile = localDaemonPaths().version;
    void readFile(versionFile, "utf8")
      .then((t) => t.trim(), () => "")
      .then((running) => daemonFreshForMs(versionFile, running, Date.now()))
      .then((freshMs) => {
        if (connections.get(LOCAL_ID) !== c || c.state === "connected" || versionCheckTimer) return;
        if (freshMs > 0) {
          appendLog(`[${LOCAL_ID}] local daemon speaks an older protocol but was just started, restarting it in ${Math.ceil(freshMs / 1000)} s`);
          versionCheckTimer = setTimeout(() => {
            versionCheckTimer = undefined;
            if (connections.get(LOCAL_ID) === c && c.state !== "connected") void restartLocalDaemon(true);
          }, freshMs + 100);
          return;
        }
        appendLog(`[${LOCAL_ID}] local daemon speaks an older protocol, restarting`);
        void restartLocalDaemon(true);
      });
  };

  // A remote daemon from an older (or newer) extension: only Prepare Machine
  // replaces it, so offer that instead of retrying.
  const onRemoteProtocolMismatch = (id: string, error: string) => {
    const m = machines.machines.find((x) => x.id === id);
    if (!m) return;
    void vscode.window
      .showWarningMessage(`${m.name}: the daemon there is from another version of the extension (${error}). Run Prepare Machine to update it.`, "Prepare Machine")
      .then(async (pick) => {
        if (pick !== "Prepare Machine") return;
        const before = machines.machines.find((x) => x.id === id);
        await vscode.commands.executeCommand("agentSessions.prepareMachine", { kind: "machine", machine: { id, name: m.name, isLocal: false, state: "error" }, projects: [] });
        // A successful prepare saves a new record for the machine; a failed one has shown its error.
        const after = machines.machines.find((x) => x.id === id);
        if (after && after !== before) connect(id);
      });
  };

  // Asks the shared daemon to stop, kills it when it does not exit (a hung
  // daemon never answers "shutdown"), and reconnects, which starts a fresh
  // one. Automatic restarts (version mismatch) are limited to one per minute
  // per window.
  let lastAutoRestart = 0;
  let restarting = false;
  let disposed = false;
  const restartLocalDaemon = async (auto: boolean): Promise<void> => {
    if (restarting) return;
    if (auto && Date.now() - lastAutoRestart < AUTO_RESTART_INTERVAL_MS) {
      appendLog(`[${LOCAL_ID}] auto restart suppressed`);
      return;
    }
    if (auto) lastAutoRestart = Date.now();
    restarting = true;
    try {
      appendLog(`[${LOCAL_ID}] restarting local daemon`);
      const paths = localDaemonPaths();
      // Read before the shutdown: afterwards the file may already name a
      // successor started by another window.
      const pid = await readDaemonPid(paths.pid);
      const c = connections.get(LOCAL_ID);
      c?.requestShutdown();
      for (let i = 0; i < 20 && c && connections.get(LOCAL_ID) === c && c.state === "connected"; i++) {
        await new Promise((r) => setTimeout(r, 100));
      }
      const result = await stopDaemonProcess(paths, {
        pid,
        waitMs: 2000,
        kill: (p, signal) => process.kill(p, signal),
        isAlive: daemonProcessAlive,
      });
      if (result === "killed") appendLog(`[${LOCAL_ID}] local daemon ${pid} did not exit on SIGTERM, killed it`);
      if (disposed) return;
      dropConnection(LOCAL_ID);
      connect(LOCAL_ID);
    } catch (err) {
      appendLog(`[${LOCAL_ID}] restart failed: ${String(err)}`);
    } finally {
      restarting = false;
    }
  };

  const reloadMachinesOnce = async () => {
    let text: string;
    try {
      text = await readFile(machinesPath, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      text = "";
    }
    if (text === lastMachinesText) return;
    const parsed = text.trim() ? parseMachinesFileStrict(text) : { version: 1 as const, machines: [] };
    if (!parsed) {
      appendLog(`[machines] ${machinesPath} is not valid, keeping the previous list`);
      return;
    }
    machines = parsed;
    lastMachinesText = text;
    if (machinesFileBroken) {
      machinesFileBroken = false;
      appendLog(`[machines] ${machinesPath} is valid again`);
    }
    for (const id of [...connections.keys()]) {
      if (id === LOCAL_ID) continue;
      const m = machines.machines.find((x) => x.id === id);
      if (!m || !m.enabled) dropConnection(id);
      else connections.get(id)?.setAutoReconnect(m.autoConnect);
    }
    refresh();
  };

  let reloadTimer: ReturnType<typeof setTimeout> | undefined;
  let reloading = false;
  let reloadPending = false;
  const reloadMachines = async (): Promise<void> => {
    if (reloading) {
      reloadPending = true;
      return;
    }
    reloading = true;
    try {
      do {
        reloadPending = false;
        await reloadMachinesOnce();
      } while (reloadPending);
    } finally {
      reloading = false;
    }
  };
  const scheduleReload = () => {
    if (reloadTimer) clearTimeout(reloadTimer);
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined;
      reloadMachines().catch((err) => appendLog(`[machines] reload failed: ${String(err)}`));
    }, 200);
  };

  let machinesWatcher: FSWatcher | undefined;
  const watchMachinesFile = () => {
    machinesWatcher?.close();
    try {
      machinesWatcher = watch(join(context.globalStorageUri.fsPath), (_e, name) => {
        if (name === "machines.json") scheduleReload();
      });
    } catch {
      machinesWatcher = undefined;
    }
  };

  const sessionDeps: CommandDeps = {
    store,
    refresh,
    log,
    deleteSession: (machineId, agent, id) => {
      const c = connections.get(machineId);
      return c ? c.deleteSession(agent, id) : Promise.reject(new Error("the machine is not connected"));
    },
    renameSession: (machineId, agent, id, title) => {
      const c = connections.get(machineId);
      return c ? c.renameSession(agent, id, title) : Promise.reject(new Error("the machine is not connected"));
    },
    moveSession: (machineId, agent, id, cwd) => {
      const c = connections.get(machineId);
      return c ? c.moveSession(agent, id, cwd) : Promise.reject(new Error("the machine is not connected"));
    },
    selection: () => treeView.selection,
    getFilter: () => filter,
    setFilter: (f) => {
      filter = f;
      updateFilterContext();
      void context.workspaceState.update(FILTER_KEY, f);
    },
    pendingOpen: (machineId, session) => {
      const c = connections.get(machineId);
      return c ? c.pendingOpen(session) : Promise.reject(new Error("the machine is not connected"));
    },
    codexTabs,
    codexHolder: async (pid) => {
      const host = await parentPid(pid);
      if (host === undefined) return undefined;
      // The Codex plugin runs its app-server as a child of the extension host, where this extension runs too.
      if (host === process.pid) return { window: "this" };
      const record = windowRecordsWanted ? await readWindowRecord(windowsDir, host) : undefined;
      return record ? { window: "other", name: windowLabel(record) } : undefined;
    },
    runningHere: async (codexPid) => {
      const titles: string[] = [];
      for (const r of store.rows(LOCAL_ID)) {
        if (r.session.status !== "running") continue;
        if (r.session.agent === "claude" && r.session.live && (await parentPid(r.session.live.pid)) === process.pid) titles.push(r.session.title);
        if (r.session.agent === "codex" && (await codexThreadHolder(codexHome(), r.session.id)) === codexPid) titles.push(r.session.title);
      }
      return titles;
    },
    rememberPendingDeletes: async (ids) => {
      await context.workspaceState.update(PENDING_DELETES_KEY, { ids, at: Date.now() });
    },
    sshHost: (machineId) => machines.machines.find((m) => m.id === machineId)?.sshHost,
    activateApp: appActivator(appActivation(vscode.env.appRoot, process.platform, vscode.env.remoteName), appendLog),
    windowFor: async (cwd) => {
      if (!windowRecordsWanted) return undefined;
      return findWindowForFolder(windowsDir, cwd, { isAlive: pidAlive, canonical, now: Date.now() });
    },
  };
  registerSessionCommands(context, sessionDeps);

  // Codex sessions this window reloaded to delete: the reload ended the
  // Codex process that kept them loaded. The old process may take a moment
  // to go, so a session still held is tried again for a few seconds.
  const deletePendingCodexSessions = async () => {
    const ids = duePendingDeletes(context.workspaceState.get(PENDING_DELETES_KEY), Date.now());
    await context.workspaceState.update(PENDING_DELETES_KEY, undefined);
    if (ids.length === 0) return;
    if (!listedMachines.has(LOCAL_ID)) await whenListed(LOCAL_ID, 30_000);
    const failed: string[] = [];
    const deleted: string[] = [];
    for (const id of ids) {
      const session = store.find(LOCAL_ID, `codex:${id}`);
      if (!session) continue;
      for (let attempt = 1; ; attempt++) {
        try {
          const conn = connections.get(LOCAL_ID);
          if (!conn) throw new Error("this machine is not connected");
          await conn.deleteSession("codex", id);
          appendLog(`[${LOCAL_ID}] deleted codex:${id} after reloading the window`);
          store.forget(LOCAL_ID, session);
          deleted.push(`"${session.title}"`);
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (codexHolderFromError(msg) !== undefined && attempt < 10) {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            continue;
          }
          appendLog(`[${LOCAL_ID}] delete codex:${id} after reloading the window failed: ${msg}`);
          failed.push(`"${session.title}": ${msg}`);
          break;
        }
      }
    }
    refresh();
    if (deleted.length > 0) void vscode.window.showInformationMessage(`Agent Sessions: deleted ${deleted.join(", ")}.`);
    if (failed.length > 0) void vscode.window.showErrorMessage(`Could not delete ${failed.join("; ")}`);
  };
  deletePendingCodexSessions().catch((err) => appendLog(`[${LOCAL_ID}] deleting sessions after a reload failed: ${String(err)}`));
  // A session asked for by a vscode:// URI or a click in the tray. A URI can
  // start the extension (onUri) and come before the machine's first list,
  // so a session not found yet is looked up again once the list is in.
  const findRequested = async (machineId: string, agent: string, id: string): Promise<SessionInfo | undefined> => {
    const key = `${agent}:${id}`;
    const found = store.find(machineId, key);
    if (found || listedMachines.has(machineId)) return found;
    await whenListed(machineId, FIRST_LIST_WAIT_MS);
    return store.find(machineId, key);
  };
  const requestDeps: UriHandlerDeps = {
    openSession: async (machineId, agent, id) => {
      const session = await findRequested(machineId, agent, id);
      if (!session) {
        void vscode.window.showInformationMessage("Agent Sessions: this session is not in the list of this window (its machine may be disconnected).");
        return;
      }
      await openSession(sessionDeps, machineId, session, { autoHandOver: true, raise: true });
    },
    markRead: async (machineId, agent, id) => {
      const session = await findRequested(machineId, agent, id);
      if (!session) {
        appendLog(`[uri] cannot mark ${machineId} ${agent}:${id} read: not in this window's list`);
        return;
      }
      store.markRead(machineId, session, Date.now());
      refresh();
    },
    markAllRead: () => {
      const now = Date.now();
      for (const r of currentAttention()) store.markRead(r.machineId, r.session, now);
      // A session at work again since its notification is not listed, but the
      // user was told about it: left out, its next finished turn would stay quiet.
      for (const id of store.machineIds()) {
        for (const r of store.rows(id)) if (r.session.status === "running" && store.awaitsRead(r)) store.markRead(id, r.session, now);
      }
      refresh();
    },
    show: async () => {
      await raiseThisWindow(sessionDeps);
      await vscode.commands.executeCommand("agentSessions.view.focus");
    },
    log: appendLog,
  };
  registerUriHandler(context, requestDeps);

  // A session, or a request for a new one, that another window handed over to
  // a window on its folder, through the pending-open file of this machine (see
  // daemon/pendingOpen.ts): this window, when it has just been opened or, if
  // it already existed, focused.
  // This window's folders, for another window to hand a session of one of them
  // over to this one (see state/windowRegistry.ts). A remote window's global
  // storage is on the remote host, so only local windows take part.
  const windowRecordsWanted = vscode.env.remoteName === undefined;
  const recordWindow = () => {
    if (!windowRecordsWanted || disposed) return;
    const ws = vscode.workspace.workspaceFile;
    writeWindowRecord(windowsDir, {
      pid: process.pid,
      workspaceFile: ws?.scheme === "file" ? ws.fsPath : undefined,
      folders: (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath),
      updatedAt: Date.now(),
    }).catch((err) => appendLog(`[windows] recording this window failed: ${String(err)}`));
  };
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(recordWindow));
  recordWindow();

  const openPendingSession = async () => {
    const pending = await readPendingOpen(homedir());
    if (!pending) return;
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
    const session = await pendingSessionFor(pending, folders, Date.now());
    if (!session) return;
    await clearPendingOpen(homedir());
    if (isNewSessionRequest(session)) await startNewSession(session.agent);
    else await openSession(sessionDeps, LOCAL_ID, session);
  };
  context.subscriptions.push(vscode.window.onDidChangeWindowState((s) => {
    if (!s.focused) return;
    recordWindow();
    void openPendingSession();
  }));
  void openPendingSession();

  registerMachineCommands(context, {
    current: () => machines,
    save: async (f) => {
      if (machinesFileBroken) {
        void vscode.window.showErrorMessage(brokenMessage);
        throw new Error(brokenMessage);
      }
      machines = f;
      lastMachinesText = serializeMachinesFile(f);
      await writeMachinesFile(machinesPath, f);
      watchMachinesFile();
      refresh();
    },
    sshRunner: () => createSshRunner(sshPath(), appendLog),
    daemonSource: () => readFile(daemonPath, "utf8"),
    connect,
    disconnect,
    log,
  });

  context.subscriptions.push(
    vscode.commands.registerCommand("agentSessions.restartLocalDaemon", () => restartLocalDaemon(false)),
    vscode.commands.registerCommand("agentSessions.sendTestNotification", () => sendTestNotification().catch((err) => appendLog(`[tray] test notification failed: ${String(err)}`))),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("agentSessions")) {
        updateShowHiddenContext();
        refresh();
      }
    }),
    { dispose: () => { disposed = true; if (reloadTimer) clearTimeout(reloadTimer); if (versionCheckTimer) clearTimeout(versionCheckTimer); if (attentionTimer) clearTimeout(attentionTimer); if (notifyTimer) clearTimeout(notifyTimer); machinesWatcher?.close(); tray.dispose(); for (const c of connections.values()) c.dispose(); if (windowRecordsWanted) removeWindowRecord(windowsDir, process.pid).catch((err) => appendLog(`[windows] removing the record of this window failed: ${String(err)}`)); } },
    log,
  );

  await vscode.workspace.fs.createDirectory(context.globalStorageUri);
  watchMachinesFile();

  // Demo mode (scripts/demo-data.mjs, "Run Extension (demo data)"): bring the
  // view up so a screenshot needs no clicks.
  if (process.env.AGENT_SESSIONS_DEMO === "1") {
    void vscode.commands.executeCommand("agentSessions.view.focus");
  }
  if (cfg().get<boolean>("autoConnectOnStartup", true)) {
    connect(LOCAL_ID);
    for (const m of machines.machines) if (m.enabled && m.autoConnect) connect(m.id);
  }
}

export async function deactivate(): Promise<void> {
  try {
    await activeMarksStore?.flush();
  } finally {
    activeMarksStore?.dispose();
    activeMarksStore = undefined;
  }
}
