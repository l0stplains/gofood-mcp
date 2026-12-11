import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { loadConfig, type AppConfig } from "../src/config.js";
import {
  AuthRequiredError,
  InvalidRequestError,
  NotFoundError,
  ProviderError,
  RateLimitError,
  WafChallengeError,
} from "../src/errors.js";
import type { CdpCookieParam } from "../src/providers/cdp.js";
import {
  GoFoodWebProvider,
  type BrowserFetchResult,
  type BrowserLauncherLike,
  type BrowserSessionLike,
  type PageLike,
} from "../src/providers/web.js";

const tempDirs: string[] = [];

function makeConfig(overrides?: Partial<AppConfig>): AppConfig {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gofood-web-"));
  tempDirs.push(dir);
  return { ...loadConfig({ GOFOOD_DATA_DIR: dir }), ...overrides };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

interface RecordedFetch {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

class MockPage implements PageLike {
  currentUrl = "about:blank";
  closed = false;
  htmlContent = "<html><body>GoFood</body></html>";
  readonly fetches: RecordedFetch[] = [];
  readonly setCookieCalls: CdpCookieParam[][] = [];

  constructor(
    private readonly handler: (req: RecordedFetch) => BrowserFetchResult,
    initialUrl = "about:blank",
  ) {
    this.currentUrl = initialUrl;
  }

  url(): string {
    return this.currentUrl;
  }

  isClosed(): boolean {
    return this.closed;
  }

  async goto(url: string): Promise<unknown> {
    this.currentUrl = url;
    return null;
  }

  async content(): Promise<string> {
    return this.htmlContent;
  }

  async evaluate<Arg>(
    _fn: (arg: Arg) => Promise<BrowserFetchResult>,
    arg: Arg,
  ): Promise<BrowserFetchResult> {
    const req = arg as unknown as RecordedFetch;
    this.fetches.push(req);
    return this.handler(req);
  }

  async setCookies(cookies: CdpCookieParam[]): Promise<void> {
    this.setCookieCalls.push(cookies);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

function createMockLauncher(
  page: MockPage,
  options?: { reuseInCdp?: boolean; closePageOnCdpClose?: boolean },
): {
  launcher: BrowserLauncherLike;
  launchCalls: Array<{ userDataDir: string; headless: boolean; browserPath?: string }>;
  cdpCalls: Array<{ cdpUrl: string }>;
  sessionClosed: () => boolean;
} {
  let closed = false;
  const launchCalls: Array<{ userDataDir: string; headless: boolean; browserPath?: string }> = [];
  const cdpCalls: Array<{ cdpUrl: string }> = [];

  const launcher: BrowserLauncherLike = {
    launchManaged: async (launchOpts): Promise<BrowserSessionLike> => {
      launchCalls.push(launchOpts);
      return {
        page,
        close: async () => {
          closed = true;
          await page.close();
        },
      };
    },
    connectOverCdp: async (cdpOpts) => {
      cdpCalls.push({ cdpUrl: cdpOpts.cdpUrl });
      const reusedExistingPage = options?.reuseInCdp ?? cdpOpts.isPreferredUrl(page.url());
      return {
        page,
        reusedExistingPage,
        close: async () => {
          closed = true;
          if (!reusedExistingPage || options?.closePageOnCdpClose) {
            await page.close();
          }
        },
      };
    },
  };

  return {
    launcher,
    launchCalls,
    cdpCalls,
    sessionClosed: () => closed,
  };
}

describe("GoFoodWebProvider", () => {
  it("injects GoFood headers, caches CSRF, and retries once on HTTP 403 CSRF expiry", async () => {
    let csrfCalls = 0;
    let outletPosts = 0;

    const page = new MockPage((req) => {
      if (req.url === "/api/csrf") {
        csrfCalls += 1;
        return {
          status: 200,
          contentType: "application/json",
          text: JSON.stringify({ token: `csrf-${csrfCalls}` }),
        };
      }
      if (req.url === "/api/outlets") {
        outletPosts += 1;
        if (outletPosts === 1) {
          return { status: 403, contentType: "application/json", text: '{"message":"expired"}' };
        }
        return { status: 200, contentType: "application/json", text: '{"outlets":[]}' };
      }
      if (req.url.startsWith("/api/outlets/outlet-1")) {
        return { status: 200, contentType: "application/json", text: '{"uid":"outlet-1"}' };
      }
      return { status: 200, contentType: "application/json", text: "{}" };
    });

    const cfg = makeConfig();
    const mock = createMockLauncher(page);
    const provider = new GoFoodWebProvider(cfg, { launcher: mock.launcher });

    const res = await provider.listOutlets({ code: "NEAR_ME" });
    expect(res).toEqual({ outlets: [] });
    expect(csrfCalls).toBe(2);
    expect(outletPosts).toBe(2);

    const post1 = page.fetches.find((f) => f.url === "/api/outlets");
    const post2 = page.fetches.filter((f) => f.url === "/api/outlets")[1];
    expect(post1?.headers["x-csrf-token"]).toBe("csrf-1");
    expect(post2?.headers["x-csrf-token"]).toBe("csrf-2");
    expect(post2?.headers.tenant).toBe("gofood");
    expect(post2?.headers["x-user-locale"]).toBe("id");
    expect(post2?.headers._activity_source).toBe("gofood");

    await provider.getOutlet("outlet-1", -6.17, 106.82, "tok-abc");
    const getOutletReq = page.fetches.find((f) => f.url === "/api/outlets/outlet-1");
    expect(getOutletReq?.headers["x-location"]).toBe("-6.17, 106.82");
    expect(getOutletReq?.headers["gojek-service-type"]).toBe("5");
    expect(getOutletReq?.headers["offering-token"]).toBe("tok-abc");

    expect(statSync(cfg.profileDir).mode & 0o777).toBe(0o700);
    await provider.close();
    expect(mock.sessionClosed()).toBe(true);
  });

  it("raises WafChallengeError even on HTTP 200 and maps HTTP error codes cleanly", async () => {
    let nextResponse: BrowserFetchResult = {
      status: 200,
      contentType: "text/html",
      text: '<html><script src="https://sg.captcha.qcloud.com/Captcha.js"></script></html>',
    };
    const page = new MockPage((req) => {
      if (req.url === "/api/csrf") {
        return { status: 200, contentType: "application/json", text: '{"token":"csrf-1"}' };
      }
      return nextResponse;
    });
    const mock = createMockLauncher(page);
    const provider = new GoFoodWebProvider(makeConfig(), { launcher: mock.launcher });

    await expect(provider.getOrders()).rejects.toThrow(WafChallengeError);

    nextResponse = { status: 401, contentType: "application/json", text: '{"message":"unauth"}' };
    await expect(provider.getOrders()).rejects.toThrow(AuthRequiredError);

    const status = await provider.checkStatus();
    expect(status.authenticated).toBe(false);
    expect(status.detail).toContain("AUTH_REQUIRED");

    nextResponse = { status: 404, contentType: "application/json", text: "{}" };
    await expect(provider.getOrderDetail("missing")).rejects.toThrow(NotFoundError);

    nextResponse = { status: 429, contentType: "application/json", text: "{}" };
    await expect(provider.getOrders()).rejects.toThrow(RateLimitError);

    nextResponse = {
      status: 400,
      contentType: "application/json",
      text: '{"message":"INVALID_ITEM_PRICE"}',
    };
    await expect(provider.estimatePricing({}, "1")).rejects.toThrow(InvalidRequestError);

    nextResponse = { status: 502, contentType: "text/plain", text: "Bad Gateway" };
    await expect(provider.getOrders()).rejects.toThrow(ProviderError);

    await provider.close();
  });

  it("reuses existing gofood.co.id tab in CDP mode without closing external page", async () => {
    const page = new MockPage(
      () => ({ status: 200, contentType: "application/json", text: '{"orders":[]}' }),
      "https://gofood.co.id/",
    );
    const mock = createMockLauncher(page, { reuseInCdp: true });
    const cfg = makeConfig({ cdpUrl: "http://127.0.0.1:9222" });
    const provider = new GoFoodWebProvider(cfg, { launcher: mock.launcher });

    const status = await provider.checkStatus();
    expect(status.authenticated).toBe(true);
    expect(status.mode).toContain("cdp");

    await provider.close();
    expect(page.isClosed()).toBe(false);
    expect(mock.sessionClosed()).toBe(true);
  });

  it("passes exact origin predicate to CDP launcher so lookalike origins are rejected", async () => {
    const createdPage = new MockPage(
      () => ({ status: 200, contentType: "application/json", text: '{"orders":[]}' }),
      "about:blank",
    );

    const seenPreferredResults: Array<{ url: string; matched: boolean }> = [];
    const launcher: BrowserLauncherLike = {
      launchManaged: async () => ({
        page: createdPage,
        close: async () => createdPage.close(),
      }),
      connectOverCdp: async ({ isPreferredUrl }) => {
        for (const candidate of [
          "https://gofood.co.id.evil.com/",
          "http://gofood.co.id/",
          "https://gofood.co.id/orders",
        ]) {
          seenPreferredResults.push({ url: candidate, matched: isPreferredUrl(candidate) });
        }
        return {
          page: createdPage,
          reusedExistingPage: false,
          close: async () => {
            await createdPage.close();
          },
        };
      },
    };

    const provider = new GoFoodWebProvider(makeConfig({ cdpUrl: "http://127.0.0.1:9222" }), {
      launcher,
    });
    const status = await provider.checkStatus();
    expect(status.authenticated).toBe(true);
    expect(createdPage.currentUrl).toBe("https://gofood.co.id/");
    expect(seenPreferredResults).toEqual([
      { url: "https://gofood.co.id.evil.com/", matched: false },
      { url: "http://gofood.co.id/", matched: false },
      { url: "https://gofood.co.id/orders", matched: true },
    ]);

    await provider.close();
    expect(createdPage.isClosed()).toBe(true);
  });

  it("forwards GOFOOD_BROWSER_PATH, skips home WAF check, and avoids polling /api/orders while on /login", async () => {
    const page = new MockPage((req) => {
      if (req.url === "/api/orders") {
        return { status: 200, contentType: "application/json", text: '{"orders":[]}' };
      }
      return { status: 200, contentType: "application/json", text: "{}" };
    });
    page.htmlContent = '<html><script src="https://sg.captcha.qcloud.com/Captcha.js"></script></html>';

    const cfg = makeConfig({ browserPath: "/opt/custom/brave-browser" });
    const mock = createMockLauncher(page);
    const provider = new GoFoodWebProvider(cfg, { launcher: mock.launcher });

    setTimeout(() => {
      page.currentUrl = "https://gofood.co.id/id";
    }, 1500);

    const loggedIn = await provider.interactiveLogin(15);
    expect(loggedIn).toBe(true);
    expect(mock.launchCalls).toHaveLength(1);
    expect(mock.launchCalls[0]).toEqual({
      userDataDir: cfg.profileDir,
      headless: false,
      browserPath: "/opt/custom/brave-browser",
    });
    expect(page.fetches).toHaveLength(1);
    expect(page.fetches[0]?.url).toBe("/api/orders");
    expect(page.currentUrl).toBe("https://gofood.co.id/id");
  });

  it("does not launch headless Chrome when checkStatus runs on a missing managed profile", async () => {
    const page = new MockPage(() => ({
      status: 200,
      contentType: "application/json",
      text: '{"orders":[]}',
    }));
    const mock = createMockLauncher(page);
    const provider = new GoFoodWebProvider(makeConfig(), { launcher: mock.launcher });

    const status = await provider.checkStatus();
    expect(status.authenticated).toBe(false);
    expect(status.profileExists).toBe(false);
    expect(status.detail).toContain("AUTH_REQUIRED");
    expect(mock.launchCalls).toHaveLength(0);
  });

  it("launches the interactive login window and verifies the saved session on exit", async () => {
    const page = new MockPage((req) => {
      if (req.url === "/api/orders") {
        return { status: 200, contentType: "application/json", text: '{"orders":[]}' };
      }
      return { status: 200, contentType: "application/json", text: "{}" };
    });
    const mock = createMockLauncher(page);
    const cfg = makeConfig({ browserPath: "/opt/custom/chrome" });
    mkdirSync(cfg.profileDir, { recursive: true });
    const staleMarker = path.join(cfg.profileDir, "stale-headless-cookie");
    writeFileSync(staleMarker, "old");

    const plainCalls: Array<{
      userDataDir: string;
      url: string;
      browserPath?: string;
      timeoutMs: number;
    }> = [];
    let staleMarkerExistedDuringLaunch = true;
    mock.launcher.launchInteractiveLoginWindow = async (opts) => {
      staleMarkerExistedDuringLaunch = existsSync(staleMarker);
      plainCalls.push(opts);
      writeFileSync(path.join(opts.userDataDir, "Local State"), "{}");
      return true;
    };

    const provider = new GoFoodWebProvider(cfg, { launcher: mock.launcher });

    const ok = await provider.interactiveLogin(45);
    expect(ok).toBe(true);
    expect(staleMarkerExistedDuringLaunch).toBe(false);
    expect(plainCalls).toEqual([
      {
        userDataDir: cfg.profileDir,
        url: "https://gofood.co.id/login",
        browserPath: "/opt/custom/chrome",
        timeoutMs: 45_000,
      },
    ]);
    expect(mock.launchCalls).toHaveLength(1);
    expect(mock.sessionClosed()).toBe(true);
  });

  it("imports cookies into a clean browser profile, checks /api/orders, and closes cleanly", async () => {
    let ordersStatus = 200;
    const page = new MockPage((req) => {
      if (req.url === "/api/orders") {
        return ordersStatus === 200
          ? { status: 200, contentType: "application/json", text: '{"orders":[{"id":"1"}]}' }
          : { status: ordersStatus, contentType: "application/json", text: '{"message":"unauth"}' };
      }
      return { status: 200, contentType: "application/json", text: "{}" };
    });
    const mock = createMockLauncher(page);
    const cfg = makeConfig();
    mkdirSync(cfg.profileDir, { recursive: true });
    const markerFile = path.join(cfg.profileDir, "old-profile-marker");
    writeFileSync(markerFile, "stale");

    const provider = new GoFoodWebProvider(cfg, { launcher: mock.launcher });

    // Invalid cookie input must fail immediately without wiping profile or launching Chrome.
    await expect(provider.importCookies("no cookies here")).rejects.toThrow(/No valid cookies/i);
    expect(existsSync(markerFile)).toBe(true);
    expect(mock.launchCalls).toHaveLength(0);

    const ok = await provider.importCookies(
      "curl 'https://gofood.co.id/api/orders' -H 'cookie: __Host-sid=secret-tok; csrf=c1'",
    );
    expect(ok).toBe(true);
    expect(existsSync(markerFile)).toBe(false);
    expect(mock.launchCalls).toHaveLength(1);
    expect(mock.sessionClosed()).toBe(true);
    expect(page.url()).toBe("https://gofood.co.id/");
    expect(page.setCookieCalls).toHaveLength(1);
    expect(page.setCookieCalls[0]).toEqual([
      {
        name: "__Host-sid",
        value: "secret-tok",
        url: "https://gofood.co.id/",
        path: "/",
        secure: true,
        expires: expect.any(Number),
      },
      {
        name: "csrf",
        value: "c1",
        url: "https://gofood.co.id/",
        path: "/",
        secure: true,
        expires: expect.any(Number),
      },
    ]);
    for (const c of page.setCookieCalls[0] ?? []) {
      expect(c.domain).toBeUndefined();
    }

    // Expired cookies return false and still close browser cleanly.
    ordersStatus = 401;
    const failed = await provider.importCookies("sid=expired");
    expect(failed).toBe(false);
    expect(mock.sessionClosed()).toBe(true);
  });
});
