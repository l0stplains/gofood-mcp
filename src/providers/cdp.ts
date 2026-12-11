import { spawn, type ChildProcess } from "node:child_process";
import WebSocket, { type RawData } from "ws";

import { ProviderError } from "../errors.js";
import {
  findBrowserCandidates,
  resolveBrowserExecutable,
} from "./browser-discovery.js";

export interface BrowserFetchResult {
  status: number;
  contentType: string;
  text: string;
}

export interface CdpCookieParam {
  name: string;
  value: string;
  url?: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  sameSite?: "Strict" | "Lax" | "None";
  expires?: number;
}

export interface PageLike {
  url(): string;
  isClosed(): boolean;
  goto(
    url: string,
    options?: { waitUntil?: "load" | "domcontentloaded"; timeout?: number },
  ): Promise<unknown>;
  content(): Promise<string>;
  evaluate<Arg>(
    fn: (arg: Arg) => Promise<BrowserFetchResult>,
    arg: Arg,
  ): Promise<BrowserFetchResult>;
  setCookies?(cookies: CdpCookieParam[]): Promise<void>;
  close(): Promise<void>;
}

export interface BrowserSessionLike {
  page: PageLike;
  close(): Promise<void>;
}

export interface BrowserLauncherLike {
  launchManaged(options: {
    userDataDir: string;
    headless: boolean;
    browserPath?: string;
  }): Promise<BrowserSessionLike>;
  connectOverCdp(options: {
    cdpUrl: string;
    isPreferredUrl: (url: string) => boolean;
  }): Promise<BrowserSessionLike & { reusedExistingPage: boolean }>;
  launchInteractiveLoginWindow?: (options: {
    userDataDir: string;
    url: string;
    browserPath?: string;
    timeoutMs: number;
  }) => Promise<boolean>;
}

interface PendingCommand {
  method: string;
  resolve: (result: Record<string, unknown>) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

type CdpEventListener = (params: Record<string, unknown>, sessionId?: string) => void;

const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const DEVTOOLS_WS_REGEX = /DevTools listening on (ws:\/\/\S+)/;
const STDERR_TAIL_MAX_CHARS = 8192;

function rawDataToUtf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** Minimal JSON-RPC 2.0 WebSocket client for Chrome DevTools Protocol (CDP). */
export class CdpConnection {
  private nextId = 1;
  private closed = false;
  private readonly pending = new Map<number, PendingCommand>();
  private readonly eventListeners = new Map<string, Set<CdpEventListener>>();
  private readonly closeListeners = new Set<() => void>();

  private constructor(private readonly ws: WebSocket) {
    this.ws.on("message", (data) => this.handleMessage(data));
    this.ws.on("close", () => this.handleTransportClosed("CDP WebSocket closed"));
    this.ws.on("error", (err) =>
      this.handleTransportClosed(`CDP WebSocket error: ${err.message}`),
    );
  }

  static connect(wsUrl: string, timeoutMs = 15_000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(wsUrl, { perMessageDeflate: false });
      let settled = false;

      const cleanup = (): void => {
        clearTimeout(timer);
        ws.off("open", onOpen);
        ws.off("error", onError);
        ws.off("close", onCloseBeforeOpen);
      };

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          ws.terminate();
        } catch {
          // Ignore termination errors during handshake cleanup.
        }
        reject(err);
      };

      const onOpen = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(new CdpConnection(ws));
      };

      const onError = (err: Error): void => {
        fail(new Error(`Failed to connect CDP WebSocket (${wsUrl}): ${err.message}`));
      };

      const onCloseBeforeOpen = (): void => {
        fail(new Error(`CDP WebSocket closed before handshake completed (${wsUrl}).`));
      };

      const timer = setTimeout(() => {
        fail(new Error(`Timed out connecting to CDP WebSocket (${wsUrl}) after ${timeoutMs}ms.`));
      }, timeoutMs);

      ws.once("open", onOpen);
      ws.once("error", onError);
      ws.once("close", onCloseBeforeOpen);
    });
  }

  isClosed(): boolean {
    return this.closed || this.ws.readyState !== WebSocket.OPEN;
  }

  on(method: string, listener: CdpEventListener): () => void {
    let set = this.eventListeners.get(method);
    if (!set) {
      set = new Set();
      this.eventListeners.set(method, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.eventListeners.delete(method);
      }
    };
  }

  onClose(listener: () => void): () => void {
    if (this.closed) {
      listener();
      return () => {};
    }
    this.closeListeners.add(listener);
    return () => {
      this.closeListeners.delete(listener);
    };
  }

  send(
    method: string,
    params: Record<string, unknown> = {},
    options?: { sessionId?: string; timeoutMs?: number },
  ): Promise<Record<string, unknown>> {
    if (this.isClosed()) {
      return Promise.reject(new Error(`Cannot send '${method}': CDP connection is closed.`));
    }

    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = options?.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;

    const payload: Record<string, unknown> = { id, method, params };
    if (options?.sessionId) {
      payload.sessionId = options.sessionId;
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new Error(`CDP command '${method}' timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.pending.set(id, { method, resolve, reject, timer });

      try {
        this.ws.send(JSON.stringify(payload), (err) => {
          if (!err) return;
          const entry = this.pending.get(id);
          if (!entry) return;
          clearTimeout(entry.timer);
          this.pending.delete(id);
          reject(new Error(`Failed to send CDP command '${method}': ${err.message}`));
        });
      } catch (err) {
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): Promise<void> {
    if (this.closed || this.ws.readyState === WebSocket.CLOSED) {
      this.handleTransportClosed("CDP WebSocket closed");
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(fallbackTimer);
        this.ws.off("close", finish);
        this.handleTransportClosed("CDP WebSocket closed");
        resolve();
      };

      const fallbackTimer = setTimeout(() => {
        try {
          this.ws.terminate();
        } catch {
          // Ignore terminate error on closing socket.
        }
        finish();
      }, 1000);

      this.ws.once("close", finish);
      try {
        this.ws.close();
      } catch {
        finish();
      }
    });
  }

  private handleMessage(raw: RawData): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawDataToUtf8(raw));
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return;
    }

    const msg = parsed as Record<string, unknown>;
    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        const message = typeof errObj.message === "string" ? errObj.message : "Unknown CDP error";
        const data = typeof errObj.data === "string" && errObj.data ? ` (${errObj.data})` : "";
        entry.reject(new Error(`CDP '${entry.method}' error: ${message}${data}`));
        return;
      }

      entry.resolve(asRecord(msg.result));
      return;
    }

    if (typeof msg.method === "string") {
      const listeners = this.eventListeners.get(msg.method);
      if (!listeners || listeners.size === 0) return;
      const params = asRecord(msg.params);
      const sessionId = typeof msg.sessionId === "string" ? msg.sessionId : undefined;
      for (const listener of [...listeners]) {
        listener(params, sessionId);
      }
    }
  }

  private handleTransportClosed(reason: string): void {
    if (this.closed) return;
    this.closed = true;

    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`${reason} while waiting for '${entry.method}'.`));
    }
    this.pending.clear();

    for (const listener of [...this.closeListeners]) {
      listener();
    }
    this.closeListeners.clear();
  }
}

/** Thin CDP page session implementing `PageLike` over a flattened target session. */
export class CdpPageSession implements PageLike {
  private currentUrl: string;
  private closed = false;
  private readonly unsubscribers: Array<() => void> = [];

  constructor(
    private readonly conn: CdpConnection,
    private readonly targetId: string,
    private readonly sessionId: string,
    initialUrl: string,
    private readonly closeTargetOnClose: boolean,
  ) {
    this.currentUrl = initialUrl;

    this.unsubscribers.push(
      conn.on("Page.frameNavigated", (params, evSessionId) => {
        if (evSessionId !== this.sessionId) return;
        const frame = asRecord(params.frame);
        if (!frame.parentId && typeof frame.url === "string") {
          this.currentUrl = frame.url;
        }
      }),
      conn.on("Page.navigatedWithinDocument", (params, evSessionId) => {
        if (evSessionId === this.sessionId && typeof params.url === "string") {
          this.currentUrl = params.url;
        }
      }),
      conn.on("Target.detachedFromTarget", (params) => {
        if (params.sessionId === this.sessionId) {
          this.markClosed();
        }
      }),
      conn.on("Target.targetDestroyed", (params) => {
        if (params.targetId === this.targetId) {
          this.markClosed();
        }
      }),
      conn.onClose(() => this.markClosed()),
    );
  }

  async init(): Promise<void> {
    await this.send("Page.enable");
  }

  url(): string {
    return this.currentUrl;
  }

  isClosed(): boolean {
    return this.closed || this.conn.isClosed();
  }

  async goto(
    url: string,
    options?: { waitUntil?: "load" | "domcontentloaded"; timeout?: number },
  ): Promise<unknown> {
    if (this.isClosed()) {
      throw new Error("Cannot navigate: CDP page session is closed.");
    }

    const waitUntil = options?.waitUntil ?? "domcontentloaded";
    const timeoutMs = options?.timeout ?? DEFAULT_COMMAND_TIMEOUT_MS;
    const primaryEvent =
      waitUntil === "load" ? "Page.loadEventFired" : "Page.domContentEventFired";
    const lifecycleEvents =
      waitUntil === "load"
        ? ["Page.loadEventFired"]
        : ["Page.domContentEventFired", "Page.loadEventFired"];

    const waitCleanups: Array<() => void> = [];
    let waitTimer: NodeJS.Timeout | undefined;
    let rejectWait: ((err: Error) => void) | undefined;

    const lifecyclePromise = new Promise<void>((resolve, reject) => {
      rejectWait = reject;
      for (const eventName of lifecycleEvents) {
        waitCleanups.push(
          this.conn.on(eventName, (_params, evSessionId) => {
            if (evSessionId === this.sessionId) {
              resolve();
            }
          }),
        );
      }
      waitCleanups.push(
        this.conn.on("Target.detachedFromTarget", (params) => {
          if (params.sessionId === this.sessionId) {
            reject(new Error(`Page target detached while navigating to ${url}.`));
          }
        }),
        this.conn.onClose(() => {
          reject(new Error(`CDP connection closed while navigating to ${url}.`));
        }),
      );
      waitTimer = setTimeout(() => {
        reject(
          new Error(`Navigation to ${url} timed out waiting for ${primaryEvent} (${timeoutMs}ms).`),
        );
      }, timeoutMs);
    });
    // Prevent unhandled rejection if `Page.navigate` itself throws before awaiting `lifecyclePromise`.
    lifecyclePromise.catch(() => {});

    let redirectedUrl: string | undefined;
    const offFrameNav = this.conn.on("Page.frameNavigated", (params, evSessionId) => {
      if (evSessionId !== this.sessionId) return;
      const frame = asRecord(params.frame);
      if (!frame.parentId && typeof frame.url === "string") {
        redirectedUrl = frame.url;
      }
    });

    try {
      const navResult = await this.send("Page.navigate", { url }, timeoutMs);
      if (typeof navResult.errorText === "string" && navResult.errorText) {
        rejectWait?.(new Error(`Navigation error: ${navResult.errorText}`));
        throw new Error(`Navigation to ${url} failed: ${navResult.errorText}`);
      }
      if (navResult.loaderId !== undefined) {
        await lifecyclePromise;
      }
      this.currentUrl = redirectedUrl ?? url;
      return navResult;
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
      offFrameNav();
      for (const off of waitCleanups) {
        off();
      }
    }
  }

  async content(): Promise<string> {
    const val = await this.evaluateRaw(
      "document.documentElement ? document.documentElement.outerHTML : ''",
    );
    return typeof val === "string" ? val : "";
  }

  async evaluate<Arg>(
    fn: (arg: Arg) => Promise<BrowserFetchResult>,
    arg: Arg,
  ): Promise<BrowserFetchResult> {
    const expression = `(${fn.toString()})(${JSON.stringify(arg)})`;
    const value = await this.evaluateRaw(expression, true);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("CDP Runtime.evaluate returned an unexpected non-object fetch result.");
    }
    return value as BrowserFetchResult;
  }

  async setCookies(cookies: CdpCookieParam[]): Promise<void> {
    if (this.isClosed()) {
      throw new Error("Cannot set cookies: CDP page session is closed.");
    }
    if (cookies.length === 0) {
      return;
    }
    await this.send("Network.setCookies", { cookies });
  }

  async close(): Promise<void> {
    const wasClosed = this.closed;
    this.markClosed();
    if (wasClosed || this.conn.isClosed()) return;

    if (this.closeTargetOnClose) {
      await this.conn.send("Target.closeTarget", { targetId: this.targetId }).catch(() => {});
    } else {
      await this.conn
        .send("Target.detachFromTarget", { sessionId: this.sessionId })
        .catch(() => {});
    }
  }

  private send(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    return this.conn.send(method, params, { sessionId: this.sessionId, timeoutMs });
  }

  private async evaluateRaw(expression: string, awaitPromise = false): Promise<unknown> {
    if (this.isClosed()) {
      throw new Error("Cannot evaluate script: CDP page session is closed.");
    }
    const res = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise,
      returnByValue: true,
    });
    if (res.exceptionDetails && typeof res.exceptionDetails === "object") {
      const details = res.exceptionDetails as Record<string, unknown>;
      const exc = asRecord(details.exception);
      const msg =
        (typeof exc.description === "string" && exc.description) ||
        (typeof details.text === "string" && details.text) ||
        "Script evaluation failed";
      throw new Error(`CDP evaluation error: ${msg}`);
    }
    return asRecord(res.result).value;
  }

  private markClosed(): void {
    this.closed = true;
    while (this.unsubscribers.length > 0) {
      const unsub = this.unsubscribers.pop();
      unsub?.();
    }
  }
}

/** Resolve an HTTP/HTTPS DevTools URL (`/json/version`) or direct `ws://` URL to a WebSocket endpoint. */
export async function resolveBrowserWsUrl(
  cdpUrl: string,
  timeoutMs = 10_000,
): Promise<string> {
  const trimmed = cdpUrl.trim();
  if (trimmed.startsWith("ws://") || trimmed.startsWith("wss://")) {
    return trimmed;
  }

  const normalized = trimmed.replace(/\/+$/, "");
  const versionUrl = normalized.endsWith("/json/version")
    ? normalized
    : `${normalized}/json/version`;

  const resp = await fetch(versionUrl, { signal: AbortSignal.timeout(timeoutMs) });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} from ${versionUrl}`);
  }
  const data = asRecord(await resp.json());
  if (typeof data.webSocketDebuggerUrl !== "string" || !data.webSocketDebuggerUrl) {
    throw new Error(`Missing webSocketDebuggerUrl in response from ${versionUrl}`);
  }
  return data.webSocketDebuggerUrl;
}

async function attachOrCreatePage(
  conn: CdpConnection,
  isPreferredUrl: (url: string) => boolean,
  reuseAnyPage: boolean,
): Promise<{ page: CdpPageSession; reusedExistingPage: boolean }> {
  const targetsRes = await conn.send("Target.getTargets");
  const targetInfos = Array.isArray(targetsRes.targetInfos) ? targetsRes.targetInfos : [];
  const pageTargets = targetInfos
    .map(asRecord)
    .filter(
      (t) =>
        t.type === "page" &&
        typeof t.targetId === "string" &&
        typeof t.url === "string" &&
        !t.url.startsWith("devtools://"),
    );

  const preferred = pageTargets.find((t) => isPreferredUrl(t.url as string));
  if (preferred) {
    const targetId = preferred.targetId as string;
    const attachRes = await conn.send("Target.attachToTarget", { targetId, flatten: true });
    const sessionId = attachRes.sessionId;
    if (typeof sessionId !== "string" || !sessionId) {
      throw new Error("Target.attachToTarget returned an empty sessionId.");
    }
    const page = new CdpPageSession(conn, targetId, sessionId, preferred.url as string, false);
    await page.init();
    return { page, reusedExistingPage: true };
  }

  const candidate = reuseAnyPage ? pageTargets[0] : undefined;
  let targetId: string;
  let initialUrl: string;

  if (candidate) {
    targetId = candidate.targetId as string;
    initialUrl = candidate.url as string;
  } else {
    const created = await conn.send("Target.createTarget", { url: "about:blank" });
    if (typeof created.targetId !== "string" || !created.targetId) {
      throw new Error("Target.createTarget did not return a targetId.");
    }
    targetId = created.targetId;
    initialUrl = "about:blank";
  }

  const attachRes = await conn.send("Target.attachToTarget", { targetId, flatten: true });
  const sessionId = attachRes.sessionId;
  if (typeof sessionId !== "string" || !sessionId) {
    throw new Error("Target.attachToTarget returned an empty sessionId.");
  }

  const page = new CdpPageSession(conn, targetId, sessionId, initialUrl, true);
  await page.init();
  return { page, reusedExistingPage: false };
}

/** Attach to an already-running Chrome instance exposing DevTools over HTTP or WebSocket. */
export async function connectToCdpEndpoint(options: {
  cdpUrl: string;
  isPreferredUrl: (url: string) => boolean;
}): Promise<BrowserSessionLike & { reusedExistingPage: boolean }> {
  const wsUrl = await resolveBrowserWsUrl(options.cdpUrl);
  const conn = await CdpConnection.connect(wsUrl);
  try {
    const { page, reusedExistingPage } = await attachOrCreatePage(
      conn,
      options.isPreferredUrl,
      false,
    );
    return {
      page,
      reusedExistingPage,
      close: async () => {
        await page.close().catch(() => {});
        await conn.close().catch(() => {});
      },
    };
  } catch (err) {
    await conn.close().catch(() => {});
    throw err;
  }
}

function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

async function terminateChildProcess(child: ChildProcess): Promise<void> {
  if (await waitForProcessExit(child, 3000)) return;
  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  if (await waitForProcessExit(child, 1500)) return;
  try {
    child.kill("SIGKILL");
  } catch {
    // Process may have exited between signal attempts.
  }
}

function spawnBrowserAndWaitForWsUrl(
  executablePath: string,
  userDataDir: string,
  headless: boolean,
): Promise<{ child: ChildProcess; wsUrl: string }> {
  const args = [
    `--user-data-dir=${userDataDir}`,
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-sync",
    // Keep navigator.webdriver false; it otherwise reads true whenever Chrome is
    // driven over the DevTools protocol, which is an anti-bot signal.
    "--disable-blink-features=AutomationControlled",
    "--window-size=1280,800",
  ];
  if (headless) {
    args.push("--disable-background-networking", "--headless=new");
  }
  args.push("about:blank");

  const child = spawn(executablePath, args, {
    stdio: ["ignore", "ignore", "pipe"],
  });

  return new Promise((resolve, reject) => {
    let settled = false;
    let stderrTail = "";
    const timer = setTimeout(() => {
      settled = true;
      void terminateChildProcess(child);
      reject(
        new ProviderError(
          `Timed out waiting for Chromium DevTools endpoint from ${executablePath}.`,
          {
            actionableHint: stderrTail.trim()
              ? `Browser stderr: ${stderrTail.trim().slice(-400)}`
              : "Check if another Chromium instance is locking the profile directory.",
          },
        ),
      );
    }, 20_000);

    const failEarly = (err: Error, cause?: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new ProviderError(err.message, {
          cause,
          actionableHint:
            `Ensure no other browser process is using profile directory '${userDataDir}', or set GOFOOD_CDP_URL.`,
        }),
      );
    };

    // Keep draining stderr for the full lifetime of the child so pipe buffers never stall Chrome.
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail += chunk.toString("utf8");
      if (stderrTail.length > STDERR_TAIL_MAX_CHARS) {
        stderrTail = stderrTail.slice(-STDERR_TAIL_MAX_CHARS);
      }
      if (settled) return;
      const match = DEVTOOLS_WS_REGEX.exec(stderrTail);
      if (match?.[1]) {
        settled = true;
        clearTimeout(timer);
        child.off("error", onError);
        child.off("exit", onExit);
        child.on("error", () => {});
        resolve({ child, wsUrl: match[1].trim() });
      }
    });

    const onError = (err: Error): void => {
      child.off("exit", onExit);
      failEarly(new Error(`Failed to spawn browser '${executablePath}': ${err.message}`), err);
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
      child.off("error", onError);
      const detail = stderrTail.trim().slice(-400);
      failEarly(
        new Error(
          `Browser exited before DevTools became ready (code=${code ?? "null"}, signal=${signal ?? "null"})${
            detail ? `: ${detail}` : ""
          }`,
        ),
      );
    };

    child.once("error", onError);
    child.once("exit", onExit);
  });
}

function isMissingBinaryLaunchError(err: unknown): boolean {
  const lowered = String(err).toLowerCase();
  return (
    lowered.includes("enoent") ||
    lowered.includes("code=127") ||
    lowered.includes("no such file or directory")
  );
}

async function launchManagedCandidate(
  executablePath: string,
  options: { userDataDir: string; headless: boolean },
): Promise<BrowserSessionLike> {
  const { child, wsUrl } = await spawnBrowserAndWaitForWsUrl(
    executablePath,
    options.userDataDir,
    options.headless,
  );

  let conn: CdpConnection | undefined;
  let page: CdpPageSession | undefined;
  let closed = false;

  const cleanup = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (conn && !conn.isClosed()) {
      // Ask Chrome to exit cleanly first so profile state and cookies flush before process teardown.
      await conn.send("Browser.close", {}, { timeoutMs: 3000 }).catch(() => {});
      await conn.close().catch(() => {});
    }
    page = undefined;
    conn = undefined;
    await terminateChildProcess(child);
  };

  try {
    conn = await CdpConnection.connect(wsUrl);
    const attached = await attachOrCreatePage(conn, () => false, true);
    page = attached.page;
    return {
      page,
      close: cleanup,
    };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/** Launch a managed Chromium binary with a persistent profile directory and attach via raw CDP. */
export async function launchManagedBrowser(options: {
  userDataDir: string;
  headless: boolean;
  browserPath?: string;
}): Promise<BrowserSessionLike> {
  const candidates = options.browserPath?.trim()
    ? [resolveBrowserExecutable(options.browserPath)]
    : findBrowserCandidates();

  if (candidates.length === 0) {
    // Throw the standardized actionable ProviderError.
    resolveBrowserExecutable(undefined);
  }

  let lastErr: unknown;
  for (let i = 0; i < candidates.length; i += 1) {
    const executablePath = candidates[i]!;
    try {
      return await launchManagedCandidate(executablePath, options);
    } catch (err) {
      lastErr = err;
      const hasMore = i + 1 < candidates.length;
      if (!hasMore || !isMissingBinaryLaunchError(err)) {
        throw err;
      }
    }
  }

  throw lastErr instanceof Error ? lastErr : new ProviderError(String(lastErr));
}

const LOGIN_READY_POLL_MS = 500;
const LOGIN_READY_ATTEMPT_MS = 20_000;
const LOGIN_READY_ATTEMPTS = 3;

/**
 * The GoFood login page appends the Tencent CAPTCHA bootstrap script from a React
 * effect inside the phone form. If the phone form is submitted before that effect
 * runs (fresh profile, slow first paint) the page fabricates a `trerror_...` ticket
 * and posts it, which the Tencent WAF answers with a 403 block page. Poll until the
 * script has executed and its container exists, opening the "Masuk" form if needed.
 */
async function isLoginCaptchaReady(page: PageLike): Promise<boolean> {
  try {
    const res = await page.evaluate(async () => {
      const ready =
        typeof (window as unknown as { TencentCaptcha?: unknown }).TencentCaptcha === "function" &&
        document.getElementById("tencent-captcha-container") !== null &&
        document.querySelector('script[src*="TJNCaptcha-global.js"]') !== null;
      return {
        status: ready ? 200 : 0,
        contentType: "text/plain",
        text: ready ? "ready" : "pending",
      };
    }, null);
    return res.status === 200;
  } catch {
    return false;
  }
}

/** Open the phone-entry screen when the landing page only shows the "Masuk" button. */
async function openLoginForm(page: PageLike): Promise<boolean> {
  try {
    const res = await page.evaluate(async () => {
      const visible = (el: Element): boolean =>
        Boolean(
          (el as HTMLElement).offsetWidth ||
            (el as HTMLElement).offsetHeight ||
            el.getClientRects().length,
        );
      const input = Array.from(document.querySelectorAll("input")).find(
        (el) =>
          (el.type === "tel" || el.type === "text" || el.type === "number") && visible(el),
      );
      if (input) {
        return { status: 200, contentType: "text/plain", text: "open" };
      }
      const button = Array.from(document.querySelectorAll("button, [role=button], a")).find(
        (el) => /^masuk$/i.test((el.textContent ?? "").trim()) && visible(el),
      );
      if (!button) {
        return { status: 0, contentType: "text/plain", text: "missing" };
      }
      (button as HTMLElement).click();
      return { status: 200, contentType: "text/plain", text: "clicked" };
    }, null);
    return res.status === 200;
  } catch {
    return false;
  }
}

/** Detect the Tencent WAF block page that replaces the page after a rejected submission. */
async function isWafBlockPage(page: PageLike): Promise<boolean> {
  try {
    const res = await page.evaluate(async () => {
      const text = `${document.title}\n${document.body?.innerText ?? ""}`.toLowerCase();
      const blocked =
        text.includes("waf block page") || location.pathname.toLowerCase().includes("wafcaptcha");
      return {
        status: blocked ? 200 : 0,
        contentType: "text/plain",
        text: blocked ? "blocked" : "ok",
      };
    }, null);
    return res.status === 200;
  } catch {
    return false;
  }
}

async function waitForCaptchaReady(page: PageLike, deadline: number): Promise<boolean> {
  let nextFormOpenAttempt = 0;
  while (Date.now() < deadline) {
    if (page.isClosed()) return false;
    if (await isLoginCaptchaReady(page)) return true;
    if (Date.now() >= nextFormOpenAttempt) {
      await openLoginForm(page);
      nextFormOpenAttempt = Date.now() + 1500;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, LOGIN_READY_POLL_MS));
  }
  return false;
}

/**
 * Launch a visible Chrome window for interactive login. The window is held at the
 * login page until the Tencent CAPTCHA script and the page's own bootstrap have
 * finished, so the first phone submission uses a real ticket instead of the
 * synthetic `trerror_` ticket that produces a WAF 403 block page.
 *
 * The browser still looks like a normal user window: no `--enable-automation`,
 * a standard UA, and `navigator.webdriver` disabled.
 */
export async function launchPlainLoginBrowser(options: {
  userDataDir: string;
  url: string;
  browserPath?: string;
  timeoutMs: number;
}): Promise<boolean> {
  const session = await launchManagedBrowser({
    userDataDir: options.userDataDir,
    headless: false,
    browserPath: options.browserPath,
  });

  try {
    const page = session.page;
    let ready = false;

    for (let attempt = 0; attempt < LOGIN_READY_ATTEMPTS && !ready; attempt += 1) {
      if (page.isClosed()) return true;
      try {
        await page.goto(options.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      } catch (err) {
        if (page.isClosed()) return true;
        if (attempt === LOGIN_READY_ATTEMPTS - 1) {
          throw new ProviderError(
            `Failed to load the GoFood login page for interactive login: ${String(err)}`,
            { cause: err },
          );
        }
      }
      ready = await waitForCaptchaReady(page, Date.now() + LOGIN_READY_ATTEMPT_MS);
    }

    if (!ready) {
      if (page.isClosed()) return true;
      throw new ProviderError(
        "GoFood's login CAPTCHA did not finish loading, so a phone submission would be rejected by the WAF.",
        {
          actionableHint:
            "Check that the browser can reach https://ca.turing.captcha.qcloud.com/ and retry, or import an existing session with `gofood-mcp login --import-cookie`.",
        },
      );
    }

    const deadline = Date.now() + options.timeoutMs;
    while (Date.now() < deadline) {
      if (page.isClosed()) return true;
      if (await isWafBlockPage(page)) {
        // A submission was already rejected. Reload a fresh, warmed-up form so the
        // user can retry instead of being stuck on the WAF block page.
        try {
          await page.goto(options.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
          await waitForCaptchaReady(page, Date.now() + LOGIN_READY_ATTEMPT_MS);
        } catch {
          if (page.isClosed()) return true;
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 1000));
    }
    return false;
  } finally {
    await session.close().catch(() => {});
  }
}

export function createDefaultCdpLauncher(): BrowserLauncherLike {
  return {
    launchManaged: launchManagedBrowser,
    connectOverCdp: connectToCdpEndpoint,
    launchInteractiveLoginWindow: launchPlainLoginBrowser,
  };
}
