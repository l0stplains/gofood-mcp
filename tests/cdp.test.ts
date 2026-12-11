import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

import { ProviderError } from "../src/errors.js";
import {
  findBrowserCandidates,
  findBrowserExecutable,
  findCachedChromiumExecutable,
  resolveBrowserExecutable,
} from "../src/providers/browser-discovery.js";
import { CdpConnection, connectToCdpEndpoint } from "../src/providers/cdp.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

interface MockCdpServer {
  httpBaseUrl: string;
  wsUrl: string;
  commands: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }>;
}

async function startMockCdpServer(options: {
  initialTargets: Array<{ targetId: string; type: string; url: string }>;
  htmlByUrl?: Record<string, string>;
}): Promise<MockCdpServer> {
  const wss = new WebSocketServer({ noServer: true });
  const commands: MockCdpServer["commands"] = [];
  let createdCount = 0;

  let currentServerUrl = "";
  const httpServer: Server = createServer((req, res) => {
    if (req.url === "/json/version") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          Browser: "Chrome/Mock",
          webSocketDebuggerUrl: `${currentServerUrl.replace("http://", "ws://")}/devtools/browser/mock`,
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  httpServer.on("upgrade", (req, socket, head) => {
    if (req.url === "/devtools/browser/mock") {
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    } else {
      socket.destroy();
    }
  });

  wss.on("connection", (ws: WebSocket) => {
    let activePageUrl = "about:blank";
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString("utf8")) as {
        id: number;
        method: string;
        params?: Record<string, unknown>;
        sessionId?: string;
      };
      commands.push({
        method: msg.method,
        params: msg.params ?? {},
        sessionId: msg.sessionId,
      });

      const sendResult = (result: Record<string, unknown>): void => {
        ws.send(
          JSON.stringify({
            id: msg.id,
            ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
            result,
          }),
        );
      };

      if (msg.method === "Target.getTargets") {
        sendResult({ targetInfos: options.initialTargets });
        return;
      }

      if (msg.method === "Target.createTarget") {
        createdCount += 1;
        sendResult({ targetId: `created-target-${createdCount}` });
        return;
      }

      if (msg.method === "Target.attachToTarget") {
        const targetId = String(msg.params?.targetId ?? "");
        const matched = options.initialTargets.find((t) => t.targetId === targetId);
        if (matched) activePageUrl = matched.url;
        sendResult({ sessionId: `session-${targetId}` });
        return;
      }

      if (msg.method === "Page.navigate") {
        const nextUrl = String(msg.params?.url ?? "about:blank");
        activePageUrl = nextUrl;
        sendResult({ frameId: "frame-1", loaderId: "loader-1" });
        setTimeout(() => {
          if (ws.readyState !== ws.OPEN) return;
          ws.send(
            JSON.stringify({
              method: "Page.frameNavigated",
              sessionId: msg.sessionId,
              params: { frame: { id: "frame-1", url: nextUrl } },
            }),
          );
          ws.send(
            JSON.stringify({
              method: "Page.domContentEventFired",
              sessionId: msg.sessionId,
              params: { timestamp: 1234 },
            }),
          );
          ws.send(
            JSON.stringify({
              method: "Page.loadEventFired",
              sessionId: msg.sessionId,
              params: { timestamp: 1235 },
            }),
          );
        }, 10);
        return;
      }

      if (msg.method === "Runtime.evaluate") {
        const expr = String(msg.params?.expression ?? "");
        if (expr.includes("outerHTML")) {
          const html = options.htmlByUrl?.[activePageUrl] ?? "<html><body>Default</body></html>";
          sendResult({ result: { type: "string", value: html } });
          return;
        }
        sendResult({
          result: {
            type: "object",
            value: {
              status: 200,
              contentType: "application/json",
              text: JSON.stringify({ evaluatedOn: activePageUrl }),
            },
          },
        });
        return;
      }

      sendResult({});
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const port = (httpServer.address() as AddressInfo).port;
  currentServerUrl = `http://127.0.0.1:${port}`;

  cleanups.push(async () => {
    for (const client of wss.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  return {
    httpBaseUrl: currentServerUrl,
    wsUrl: `ws://127.0.0.1:${port}/devtools/browser/mock`,
    commands,
  };
}

describe("browser-discovery", () => {
  it("discovers browsers across Linux, macOS, Windows, and Playwright caches", () => {
    const linuxFound = findBrowserExecutable(undefined, {
      platform: "linux",
      env: { PATH: "/usr/local/bin:/usr/bin:/usr/sbin" },
      isExecutable: (p) => p === "/usr/sbin/google-chrome-stable",
      listDir: () => [],
    });
    expect(linuxFound).toBe("/usr/sbin/google-chrome-stable");

    const macBrave = findBrowserExecutable(undefined, {
      platform: "darwin",
      homeDir: "/Users/alice",
      env: {},
      isExecutable: (p) =>
        p === "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      listDir: () => [],
    });
    expect(macBrave).toBe("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser");

    const winEdge = findBrowserExecutable(undefined, {
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: {
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
        PROGRAMFILES: "C:\\Program Files",
      },
      isExecutable: (p) => p === "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
      listDir: () => [],
    });
    expect(winEdge).toBe("C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe");

    const cached = findCachedChromiumExecutable({
      platform: "linux",
      homeDir: "/home/alice",
      env: {},
      listDir: () => ["chromium-1100", "chromium-1243"],
      isExecutable: (p) =>
        p === "/home/alice/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome",
    });
    expect(cached).toBe(
      "/home/alice/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome",
    );
  });

  it("honors explicit GOFOOD_BROWSER_PATH and raises actionable ProviderError when absent", () => {
    const byBinaryName = resolveBrowserExecutable("brave-browser", {
      platform: "linux",
      env: { PATH: "/opt/brave/bin:/usr/bin" },
      isExecutable: (p) => p === "/opt/brave/bin/brave-browser",
      listDir: () => [],
    });
    expect(byBinaryName).toBe("/opt/brave/bin/brave-browser");

    expect(() =>
      resolveBrowserExecutable("/missing/chrome", {
        platform: "linux",
        env: {},
        isExecutable: () => false,
        listDir: () => [],
      }),
    ).toThrow(ProviderError);

    expect(() =>
      resolveBrowserExecutable(undefined, {
        platform: "linux",
        env: {},
        isExecutable: () => false,
        listDir: () => [],
      }),
    ).toThrow("No Chromium-based browser found");
  });

  it("collects ordered multi-candidate fallback paths and never falls back past explicit override", () => {
    const candidates = findBrowserCandidates(undefined, {
      platform: "linux",
      homeDir: "/home/alice",
      env: { PATH: "/usr/bin:/opt/bin" },
      listDir: () => ["chromium-1243"],
      isExecutable: (p) =>
        p === "/usr/bin/google-chrome-stable" ||
        p === "/opt/bin/brave-browser" ||
        p === "/home/alice/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome",
    });
    expect(candidates).toEqual([
      "/usr/bin/google-chrome-stable",
      "/opt/bin/brave-browser",
      "/home/alice/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome",
    ]);

    const explicitCandidates = findBrowserCandidates("/explicit/chrome", {
      platform: "linux",
      homeDir: "/home/alice",
      env: { PATH: "/usr/bin" },
      listDir: () => ["chromium-1243"],
      isExecutable: (p) =>
        p === "/usr/bin/google-chrome-stable" ||
        p === "/home/alice/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome",
    });
    expect(explicitCandidates).toEqual([]);
  });
});

describe("CdpConnection and connectToCdpEndpoint", () => {
  it("handles CDP errors, timeouts, and socket disconnects cleanly", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const port = (wss.address() as AddressInfo).port;

    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { id: number; method: string };
        if (msg.method === "Fail.cmd") {
          ws.send(JSON.stringify({ id: msg.id, error: { message: "boom", data: "bad" } }));
        } else if (msg.method === "Drop.cmd") {
          ws.close();
        }
      });
    });

    cleanups.push(async () => {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    });

    const conn = await CdpConnection.connect(`ws://127.0.0.1:${port}`);
    await expect(conn.send("Fail.cmd")).rejects.toThrow("CDP 'Fail.cmd' error: boom (bad)");
    await expect(conn.send("Hang.cmd", {}, { timeoutMs: 40 })).rejects.toThrow("timed out");
    await expect(conn.send("Drop.cmd")).rejects.toThrow("CDP WebSocket closed");
    await conn.close();
  });

  it("reuses exact-origin tab and detaches instead of closing it", async () => {
    const mock = await startMockCdpServer({
      initialTargets: [
        { targetId: "t-evil", type: "page", url: "https://gofood.co.id.evil.com/" },
        { targetId: "t-good", type: "page", url: "https://gofood.co.id/home" },
      ],
    });

    const session = await connectToCdpEndpoint({
      cdpUrl: mock.httpBaseUrl,
      isPreferredUrl: (u) => {
        try {
          return new URL(u).origin === "https://gofood.co.id";
        } catch {
          return false;
        }
      },
    });

    expect(session.reusedExistingPage).toBe(true);
    expect(session.page.url()).toBe("https://gofood.co.id/home");

    const fetchRes = await session.page.evaluate(
      async (arg) => ({ status: 200, contentType: "text/plain", text: arg.x }),
      { x: "ok" },
    );
    expect(JSON.parse(fetchRes.text)).toEqual({ evaluatedOn: "https://gofood.co.id/home" });

    await session.close();
    const methodNames = mock.commands.map((c) => c.method);
    expect(methodNames).toContain("Target.detachFromTarget");
    expect(methodNames).not.toContain("Target.closeTarget");
    expect(methodNames).not.toContain("Browser.close");
  });

  it("creates and navigates a new tab when no preferred origin exists, then closes target", async () => {
    const mock = await startMockCdpServer({
      initialTargets: [
        { targetId: "t-other", type: "page", url: "https://gofood.co.id.evil.com/" },
      ],
      htmlByUrl: {
        "https://gofood.co.id/": "<html><body>GoFood Ready</body></html>",
      },
    });

    const session = await connectToCdpEndpoint({
      cdpUrl: mock.httpBaseUrl,
      isPreferredUrl: (u) => u.startsWith("https://gofood.co.id/"),
    });

    expect(session.reusedExistingPage).toBe(false);
    await session.page.goto("https://gofood.co.id/");
    expect(session.page.url()).toBe("https://gofood.co.id/");
    expect(await session.page.content()).toContain("GoFood Ready");
    await session.page.goto("https://gofood.co.id/restaurants", { waitUntil: "load" });
    expect(session.page.url()).toBe("https://gofood.co.id/restaurants");

    await session.page.setCookies?.([
      {
        name: "__Host-sid",
        value: "tok123",
        url: "https://gofood.co.id/",
        path: "/",
        secure: true,
        expires: 1_900_000_000,
      },
    ]);
    await session.page.setCookies?.([]);

    await session.close();
    await expect(
      session.page.setCookies?.([
        { name: "after", value: "close", url: "https://gofood.co.id/" },
      ]),
    ).rejects.toThrow("Cannot set cookies: CDP page session is closed.");

    const setCookieCmd = mock.commands.find((c) => c.method === "Network.setCookies");
    expect(setCookieCmd?.params).toEqual({
      cookies: [
        {
          name: "__Host-sid",
          value: "tok123",
          url: "https://gofood.co.id/",
          path: "/",
          secure: true,
          expires: 1_900_000_000,
        },
      ],
    });
    const methodNames = mock.commands.map((c) => c.method);
    expect(methodNames).toContain("Page.enable");
    expect(methodNames).not.toContain("Runtime.enable");
    expect(methodNames).toContain("Target.createTarget");
    expect(methodNames).toContain("Target.closeTarget");
    expect(methodNames).not.toContain("Browser.close");
  });
});
