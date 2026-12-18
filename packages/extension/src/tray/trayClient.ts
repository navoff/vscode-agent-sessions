import { dirname, join, normalize } from "node:path";
import { socketDir } from "../connection/sharedDaemon.js";
import { parseTrayAction, type UriRequest } from "./uriRequest.js";

const CLI_NAMES: Record<string, string> = { vscode: "code", "vscode-insiders": "code-insiders", vscodium: "codium" };

/**
 * The CLI wrapper of this VS Code build (<root>/bin/code), found from
 * vscode.env.appRoot (<root>/resources/app); undefined when the scheme is not
 * a known build or the file is missing.
 */
export function vscodeCliPath(appRoot: string, scheme: string, exists: (p: string) => boolean): string | undefined {
  const name = Object.hasOwn(CLI_NAMES, scheme) ? CLI_NAMES[scheme] : undefined;
  if (name === undefined) return undefined;
  const path = normalize(join(appRoot, "..", "..", "bin", name));
  return exists(path) ? path : undefined;
}

export interface TraySession {
  machine: string;
  machineName: string;
  agent: string;
  id: string;
  title: string;
}

export interface TrayState {
  scheme: string;
  /** The `code` CLI of this VS Code build, which the helper uses to open URIs. */
  cli?: string;
  sessions: TraySession[];
}

export interface TrayNotification {
  title: string;
  body: string;
  /** The session a click opens; absent for a summary, whose click shows the view. */
  session?: { machine: string; agent: string; id: string };
  /** Absolute path of an icon file shown beside the title, such as the agent icon of the tree. */
  icon?: string;
}

/**
 * `actions` tells the helper that this window takes the clicks it hands back
 * (see onAction). A `notify` with an `id` is answered with a `shown` line;
 * `quit` ends a helper older than the one this extension brings.
 */
export type TrayMessage = ({ type: "state"; actions?: boolean } & TrayState) | ({ type: "notify"; id?: string } & TrayNotification) | { type: "quit" };

/** When the helper was built, in Unix seconds, and from which commit. */
export interface TrayBuild {
  build: number;
  commit: string;
}

/**
 * The lines of the helper that are not clicks. `hello` comes first on every
 * connection and tells that the helper answers notifications and takes
 * `quit`; a helper of 0.4.x sends none. `shown` answers a `notify` with an
 * `id`: `reason` is why the system did not show it ("denied" in the system
 * settings, "not-determined", "unavailable", "failed"), `error` its words.
 */
export type TrayReply = ({ type: "hello" } & TrayBuild) | { type: "shown"; id: string; ok: boolean; error?: string; reason?: string };

export function parseTrayReply(line: string): TrayReply | undefined {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof msg !== "object" || msg === null) return undefined;
  const { type, build, commit, id, ok, error, reason } = msg as Record<string, unknown>;
  if (type === "hello") {
    if (typeof build !== "number" || !Number.isFinite(build)) return undefined;
    return { type, build, commit: typeof commit === "string" ? commit : "" };
  }
  if (type === "shown") {
    if (typeof id !== "string" || typeof ok !== "boolean") return undefined;
    return { type, id, ok, error: typeof error === "string" ? error : undefined, reason: typeof reason === "string" ? reason : undefined };
  }
  return undefined;
}

/** The content of build.json, which the build writes next to the helper; undefined when it is not one. */
export function parseTrayBuild(text: string): TrayBuild | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const { build, commit } = value as Record<string, unknown>;
  if (typeof build !== "number" || !Number.isFinite(build)) return undefined;
  return { build, commit: typeof commit === "string" ? commit : "" };
}

/**
 * What became of a notification handed to the helper. Not ok: the caller
 * shows a VS Code message instead. `confirmed` is false for a helper of
 * 0.4.x, which takes the notification and says nothing.
 */
export type TrayDelivery =
  | { ok: true; confirmed: boolean }
  | { ok: false; why: "no-helper" }
  | { ok: false; why: "no-answer" }
  | { ok: false; why: "refused"; reason?: string; error?: string };

export interface TraySocket {
  write(line: string): void;
  /** Each line the helper sends, without the newline. */
  onLine(cb: (line: string) => void): void;
  onClose(cb: () => void): void;
  end(): void;
}

export interface TrayClientOptions {
  socketPath: string;
  /** The helper: an executable on Linux, an application bundle on macOS. Undefined on a platform or architecture without one. */
  binaryPath: string | undefined;
  /** The build of the helper at binaryPath; a running helper older than this is told to quit and replaced. */
  ownBuild?: number;
  /** How long a started helper gets to open its socket. */
  spawnWaitMs?: number;
  connect(path: string): Promise<TraySocket>;
  spawn(binary: string, socketPath: string): Promise<void>;
  log(line: string): void;
  /**
   * A click on a notification or in the menu, which the helper hands to the
   * window heard from last instead of opening a vscode:// URI: VS Code gives
   * a URI to the window focused last, which may be a Remote one.
   */
  onAction?(req: UriRequest): void;
  now?(): number;
  sleep?(ms: number): Promise<void>;
}

export const RETRY_INTERVAL_MS = 60_000;
/** How long the helper has to say what became of a notification. */
export const ACK_TIMEOUT_MS = 3_000;
/** How long a notification sent right after connecting waits for the hello of the helper. */
export const HELLO_GRACE_MS = 300;
const SPAWN_WAIT_MS = 2_000;
/** Starting an application through macOS takes longer than starting a process. */
export const DARWIN_SPAWN_WAIT_MS = 5_000;
const SPAWN_ATTEMPT_GAP_MS = 100;

export function encodeTrayMessage(msg: TrayMessage): string {
  return JSON.stringify(msg) + "\n";
}

/**
 * Next to the shared daemon's socket, in the same private directory. On
 * macOS the path is fixed, whatever XDG_RUNTIME_DIR says: a click on a
 * notification can start the helper with no arguments, and it then listens
 * where the windows look for it (defaultSocketPath in the helper).
 */
export function traySocketPath(env: NodeJS.ProcessEnv, home: string, platform: string): string {
  if (platform === "darwin") return join(home, ".local", "share", "agent-sessions", "tray.sock");
  return join(socketDir(env, home), "tray.sock");
}

/** The helper writes its log next to its socket. */
export function trayLogPath(socketPath: string): string {
  return join(dirname(socketPath), "tray.log");
}

/** Whether this platform has a tray helper at all. */
export function trayPlatform(platform: string): boolean {
  return platform === "linux" || platform === "darwin";
}

/** The executable inside the macOS application bundle. */
export const DARWIN_TRAY_EXECUTABLE = join("Contents", "MacOS", "agent-sessions-tray");

/** The helper for this platform: an executable on Linux, an application bundle (universal) on macOS. */
export function trayBinaryPath(extensionPath: string, platform: string, arch: string): string | undefined {
  if (platform === "darwin") return join(extensionPath, "dist", "tray", "darwin", "AgentSessions.app");
  if (platform !== "linux") return undefined;
  const goarch = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
  if (!goarch) return undefined;
  return join(extensionPath, "dist", "tray", `linux-${goarch}`, "agent-sessions-tray");
}

/**
 * Where the build wrote when and from what the helper of this platform was
 * built. The macOS bundle comes from another build job than the Linux
 * helpers, so it has a record of its own beside it.
 */
export function trayBuildPath(extensionPath: string, platform: string): string {
  return platform === "darwin" ? join(extensionPath, "dist", "tray", "darwin", "build.json") : join(extensionPath, "dist", "tray", "build.json");
}

/**
 * The window's end of the tray helper: one helper per machine, started by
 * whichever window finds none, fed the full attention list by every window.
 * Failures are logged once and retried at most once a minute.
 */
export class TrayClient {
  private socket: TraySocket | undefined;
  private lastState: TrayState | undefined;
  /** The last state line written to the current socket. */
  private sentStateLine: string | undefined;
  /** The hello of the helper on the current socket; undefined for a helper of 0.4.x, or before it came. */
  private hello: TrayBuild | undefined;
  private connectedAt = 0;
  private helloWaiters: (() => void)[] = [];
  /** Notifications the helper has not answered yet, by id. */
  private readonly unanswered = new Map<string, (d: TrayDelivery) => void>();
  private notifySeq = 0;
  /** The socket of an older helper that was told to quit; its close starts ours. */
  private replacing: TraySocket | undefined;
  /** Set once an older helper was told to quit, until a helper that is not older answers. */
  private replaceTried = false;
  private enabled = true;
  private connecting: Promise<void> | undefined;
  private lastAttempt = -Infinity;
  private failureLogged = false;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: TrayClientOptions) {
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  get connected(): boolean {
    return this.socket !== undefined;
  }

  /** The build of the connected helper, once it said hello. */
  get helperBuild(): TrayBuild | undefined {
    return this.hello;
  }

  setEnabled(enabled: boolean): void {
    if (enabled && !this.enabled) this.lastAttempt = -Infinity;
    this.enabled = enabled;
    if (!enabled) this.drop(true);
  }

  /** Remembers the state, connects when needed and sends it; resolves once the attempt is over. */
  async setState(state: TrayState): Promise<void> {
    this.lastState = state;
    if (!this.enabled || !this.opts.binaryPath) return;
    if (this.socket) {
      this.sendState();
      return;
    }
    await this.ensureConnected();
  }

  /** Sends a notification; false when the helper did not show it, so the caller shows its own. */
  async notify(n: TrayNotification): Promise<boolean> {
    return (await this.deliver(n)).ok;
  }

  /**
   * Sends a notification and waits, at most ACK_TIMEOUT_MS, for the helper to
   * say what became of it. A helper of 0.4.x does not say: the notification
   * counts as shown, as it did then. Never rejects.
   */
  async deliver(n: TrayNotification): Promise<TrayDelivery> {
    const socket = this.socket;
    if (!socket) return { ok: false, why: "no-helper" };
    // The hello follows the connection at once; a notification sent in
    // between would be taken for one to a helper that gives no answers.
    if (!this.hello) await this.helloOrGrace();
    if (this.socket !== socket) return { ok: false, why: "no-helper" };
    if (!this.hello) return this.write(encodeTrayMessage({ type: "notify", ...n })) ? { ok: true, confirmed: false } : { ok: false, why: "no-helper" };
    const id = String(++this.notifySeq);
    const answer = new Promise<TrayDelivery>((resolve) => this.unanswered.set(id, resolve));
    if (!this.write(encodeTrayMessage({ type: "notify", id, ...n }))) return { ok: false, why: "no-helper" };
    const late = this.sleep(ACK_TIMEOUT_MS).then((): TrayDelivery => ({ ok: false, why: "no-answer" }));
    const result = await Promise.race([answer, late]);
    this.unanswered.delete(id);
    return result;
  }

  /** Tries to connect now, whatever the time since the last failed attempt; for a request of the user. */
  async retry(): Promise<void> {
    if (this.socket || !this.enabled || !this.opts.binaryPath) return;
    if (!this.connecting) {
      this.lastAttempt = -Infinity;
      this.failureLogged = false;
    }
    await this.ensureConnected();
  }

  dispose(): void {
    this.enabled = false;
    this.drop(true);
  }

  private async helloOrGrace(): Promise<void> {
    const left = HELLO_GRACE_MS - (this.now() - this.connectedAt);
    if (left <= 0) return;
    await Promise.race([new Promise<void>((resolve) => this.helloWaiters.push(resolve)), this.sleep(left)]);
  }

  /** Sends the last state unless the current socket already has it. */
  private sendState(): void {
    if (!this.lastState) return;
    const line = encodeTrayMessage({ type: "state", actions: true, ...this.lastState });
    if (line === this.sentStateLine) return;
    if (this.write(line)) this.sentStateLine = line;
  }

  private write(line: string): boolean {
    if (!this.socket) return false;
    try {
      this.socket.write(line);
      return true;
    } catch (err) {
      this.opts.log(`[tray] write failed: ${String(err)}`);
      this.drop(false);
      return false;
    }
  }

  private drop(end: boolean): void {
    const s = this.socket;
    this.socket = undefined;
    this.sentStateLine = undefined;
    this.hello = undefined;
    this.replacing = undefined;
    // Nobody is left to answer: the callers show their own messages.
    const unanswered = [...this.unanswered.values()];
    this.unanswered.clear();
    unanswered.forEach((resolve) => resolve({ ok: false, why: "no-answer" }));
    this.helloWaiters.splice(0).forEach((wake) => wake());
    if (s && end) {
      try {
        s.end();
      } catch {
        // already gone
      }
    }
  }

  private ensureConnected(): Promise<void> {
    if (this.connecting) return this.connecting;
    if (this.now() - this.lastAttempt < RETRY_INTERVAL_MS) return Promise.resolve();
    this.lastAttempt = this.now();
    this.connecting = this.connectOnce().finally(() => {
      this.connecting = undefined;
    });
    return this.connecting;
  }

  private async tryConnect(): Promise<TraySocket | undefined> {
    try {
      return await this.opts.connect(this.opts.socketPath);
    } catch {
      return undefined;
    }
  }

  private async connectOnce(): Promise<void> {
    let socket = await this.tryConnect();
    if (!socket) {
      try {
        await this.opts.spawn(this.opts.binaryPath!, this.opts.socketPath);
      } catch (err) {
        this.logFailure(`cannot start the tray helper: ${String(err)}`);
        return;
      }
      const attempts = Math.ceil((this.opts.spawnWaitMs ?? SPAWN_WAIT_MS) / SPAWN_ATTEMPT_GAP_MS);
      for (let i = 0; i < attempts && !socket; i++) {
        await this.sleep(SPAWN_ATTEMPT_GAP_MS);
        socket = await this.tryConnect();
      }
    }
    if (!socket) {
      this.logFailure("the tray helper did not come up; using the badge and VS Code messages instead");
      return;
    }
    if (!this.enabled) {
      socket.end();
      return;
    }
    this.socket = socket;
    this.sentStateLine = undefined;
    this.connectedAt = this.now();
    this.failureLogged = false;
    socket.onClose(() => {
      if (this.socket !== socket) return;
      const replaced = this.replacing === socket;
      this.drop(false);
      if (!replaced || !this.enabled) return;
      // The older helper is gone, and its socket lock with it: ours starts
      // now, not at the next refresh of the list.
      this.lastAttempt = -Infinity;
      void this.ensureConnected();
    });
    socket.onLine((line) => {
      if (this.socket !== socket) return;
      const req = parseTrayAction(line);
      if (req) {
        this.opts.onAction?.(req);
        return;
      }
      const reply = parseTrayReply(line);
      if (reply?.type === "hello") this.onHello(socket, reply);
      else if (reply?.type === "shown") this.onShown(reply);
      else this.opts.log(`[tray] ignoring line: ${line.slice(0, 200)}`);
    });
    this.sendState();
  }

  private onHello(socket: TraySocket, hello: TrayBuild): void {
    this.hello = { build: hello.build, commit: hello.commit };
    this.helloWaiters.splice(0).forEach((wake) => wake());
    const own = this.opts.ownBuild;
    const older = own !== undefined && hello.build < own;
    this.opts.log(`[tray] connected to helper build ${hello.build} (${hello.commit || "unknown commit"})${older ? `, older than build ${own} of this extension` : ""}`);
    if (!older) {
      this.replaceTried = false;
      return;
    }
    // Strictly older only, and once: windows of two extension versions must
    // not take the helper from each other in turns. When another window
    // brings the older helper back first, it stays until that window reloads.
    if (this.replaceTried) {
      this.opts.log("[tray] the older helper came back, started by a window of an older extension; reload that window to replace it");
      return;
    }
    this.replaceTried = true;
    this.opts.log("[tray] asking the older helper to quit");
    this.replacing = socket;
    this.write(encodeTrayMessage({ type: "quit" }));
  }

  private onShown(shown: { id: string; ok: boolean; error?: string; reason?: string }): void {
    // An answer that came after the wait for it ended has no taker.
    const resolve = this.unanswered.get(shown.id);
    if (!resolve) return;
    this.unanswered.delete(shown.id);
    resolve(shown.ok ? { ok: true, confirmed: true } : { ok: false, why: "refused", reason: shown.reason, error: shown.error });
  }

  private logFailure(message: string): void {
    if (this.failureLogged) return;
    this.failureLogged = true;
    this.opts.log(`[tray] ${message}`);
  }
}
