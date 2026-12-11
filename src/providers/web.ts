import { existsSync, readdirSync, rmSync } from "node:fs";

import { ensureSecureDir, loadConfig, type AppConfig } from "../config.js";
import {
  AuthRequiredError,
  GoFoodError,
  InvalidRequestError,
  NotFoundError,
  ProviderError,
  RateLimitError,
  WafChallengeError,
} from "../errors.js";
import { looksLikeWafChallenge } from "../sanitize.js";
import type { ProviderStatus } from "../types.js";
import {
  createDefaultCdpLauncher,
  type BrowserFetchResult,
  type BrowserLauncherLike,
  type BrowserSessionLike,
  type CdpCookieParam,
  type PageLike,
} from "./cdp.js";
import { parseCookieInput } from "./cookie-import.js";
import type { GoFoodProvider } from "./types.js";

export type {
  BrowserFetchResult,
  BrowserLauncherLike,
  BrowserSessionLike,
  PageLike,
} from "./cdp.js";

export const GOFOOD_BASE_URL = "https://gofood.co.id";

interface FetchInput {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
}

async function inPageFetch(req: FetchInput): Promise<BrowserFetchResult> {
  const init: RequestInit = {
    method: req.method,
    credentials: "include",
    headers: req.headers,
  };
  if (req.body !== undefined) {
    init.body = req.body;
  }
  const resp = await fetch(req.url, init);
  return {
    status: resp.status,
    contentType: resp.headers.get("content-type") ?? "",
    text: await resp.text(),
  };
}

function isGoFoodOrigin(url: string): boolean {
  try {
    return new URL(url).origin === GOFOOD_BASE_URL;
  } catch {
    return false;
  }
}

function isLoginOrChallengeUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.origin !== GOFOOD_BASE_URL) {
      return true;
    }
    return /^(\/(id|en))?\/(login|wafcaptcha)(\/|$)/i.test(parsed.pathname);
  } catch {
    return true;
  }
}

function extractUpstreamErrorMessage(text: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      const msg = obj.message ?? obj.error;
      if (typeof msg === "string" && msg.trim()) {
        return msg.trim();
      }
    }
  } catch {
    // Upstream returned non-JSON error text.
  }
  return undefined;
}

/**
 * CDP-backed BFF transport over `https://gofood.co.id`.
 * Uses a local Chromium browser purely as an authenticated same-origin JSON fetch bridge.
 */
export class GoFoodWebProvider implements GoFoodProvider {
  private readonly config: AppConfig;
  private readonly launcher: BrowserLauncherLike;

  private session: BrowserSessionLike | undefined;
  private csrfToken: string | undefined;
  private startPromise: Promise<void> | undefined;
  private csrfPromise: Promise<string> | undefined;

  constructor(
    config: AppConfig = loadConfig(),
    options?: { launcher?: BrowserLauncherLike },
  ) {
    this.config = config;
    this.launcher = options?.launcher ?? createDefaultCdpLauncher();
  }

  private get activePage(): PageLike | undefined {
    return this.session?.page;
  }

  async start(): Promise<void> {
    if (this.activePage && !this.activePage.isClosed()) return;
    if (!this.startPromise) {
      this.startPromise = this.initBrowser(this.config.headless).finally(() => {
        this.startPromise = undefined;
      });
    }
    await this.startPromise;
  }

  async close(): Promise<void> {
    this.csrfToken = undefined;
    if (this.session) {
      await this.session.close().catch(() => {});
      this.session = undefined;
    }
  }

  async checkStatus(): Promise<ProviderStatus> {
    const profileExists =
      existsSync(this.config.profileDir) && readdirSync(this.config.profileDir).length > 0;
    const mode = this.config.cdpUrl
      ? `cdp (${this.config.cdpUrl})`
      : `profile (${this.config.profileDir})`;

    // Never launch HeadlessChrome on an empty profile; that creates headless-tainted WAF cookies before setup/login.
    if (!this.config.cdpUrl && !profileExists && !this.activePage) {
      return {
        provider: "web",
        authenticated: false,
        profileExists: false,
        mode,
        detail: new AuthRequiredError().toUserMessage(),
      };
    }

    try {
      const data = await this.getOrders();
      const orders = Array.isArray(data.orders) ? data.orders : [];
      return {
        provider: "web",
        authenticated: true,
        profileExists,
        mode,
        detail: `Authenticated session active (${orders.length} recent orders accessible).`,
      };
    } catch (err) {
      const detail = err instanceof GoFoodError ? err.toUserMessage() : String(err);
      return {
        provider: "web",
        authenticated: false,
        profileExists,
        mode,
        detail,
      };
    }
  }

  /**
   * Launch a visible Chromium window at `/login` and wait for the user to complete
   * phone + OTP authentication (plus any interactive WAF challenge if prompted).
   */
  async interactiveLogin(timeoutSeconds = 300): Promise<boolean> {
    await this.close();
    const timeoutMs = Math.max(10, timeoutSeconds) * 1000;

    if (!this.config.cdpUrl && this.launcher.launchInteractiveLoginWindow) {
      // Start from a clean profile so an earlier headless probe cannot leave
      // unauthenticated WAF/session state behind for the interactive login.
      rmSync(this.config.profileDir, { recursive: true, force: true });
      ensureSecureDir(this.config.dataDir);
      ensureSecureDir(this.config.profileDir);
      const exitedCleanly = await this.launcher.launchInteractiveLoginWindow({
        userDataDir: this.config.profileDir,
        url: `${GOFOOD_BASE_URL}/login`,
        browserPath: this.config.browserPath,
        timeoutMs,
      });
      if (!exitedCleanly) {
        return false;
      }
      const status = await this.checkStatus();
      await this.close();
      return status.authenticated;
    }

    await this.initBrowser(false, { skipHomeNavigation: true });
    const page = this.activePage;
    if (!page) {
      throw new ProviderError("Browser page failed to initialize for interactive login.");
    }

    await page.goto(`${GOFOOD_BASE_URL}/login`, {
      waitUntil: "domcontentloaded",
      timeout: 30_000,
    });

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!this.activePage || this.activePage.isClosed()) {
        return false;
      }
      // Do not hit auth-only APIs or run page JS while user is still completing phone/OTP/CAPTCHA.
      if (isLoginOrChallengeUrl(this.activePage.url())) {
        await new Promise<void>((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      try {
        const res = await this.browserFetch("GET", "/api/orders", this.baseHeaders());
        if (res.status === 200) {
          const parsed: unknown = JSON.parse(res.text);
          if (
            parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as Record<string, unknown>).orders)
          ) {
            await this.close();
            return true;
          }
        }
      } catch {
        // Keep polling gently until session cookies finish settling after redirect.
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 2000));
    }

    await this.close();
    return false;
  }

  /**
   * Import an authenticated GoFood session from pasted cookies or Chrome "Copy as cURL"
   * into the managed browser profile, then verify via `/api/orders`.
   */
  async importCookies(rawCookieInput: string): Promise<boolean> {
    const parsedCookies = parseCookieInput(rawCookieInput);
    await this.close();

    if (!this.config.cdpUrl) {
      rmSync(this.config.profileDir, { recursive: true, force: true });
    }

    const expires = Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60;
    const cdpCookies: CdpCookieParam[] = parsedCookies.map((cookie) => ({
      name: cookie.name,
      value: cookie.value,
      url: `${GOFOOD_BASE_URL}/`,
      path: "/",
      secure: true,
      expires,
    }));

    try {
      await this.initBrowser(this.config.headless, { skipHomeNavigation: true });
      const page = this.activePage;
      if (!page) {
        throw new ProviderError("Browser page failed to initialize for cookie import.");
      }
      if (!page.setCookies) {
        throw new ProviderError("Active browser session does not support cookie injection.");
      }
      await page.setCookies(cdpCookies);
      await this.navigateHome(page);
      const status = await this.checkStatus();
      return status.authenticated;
    } finally {
      await this.close();
    }
  }

  async poiSearch(keyword: string, latitude: number, longitude: number): Promise<unknown[]> {
    const data = await this.requestJson("GET", "/api/poi/search", {
      params: { keyword, latitude: String(latitude), longitude: String(longitude) },
    });
    return Array.isArray(data) ? data : [];
  }

  async getCategories(serviceAreaId: string): Promise<Record<string, unknown>> {
    const data = await this.requestJson("GET", "/api/categories", {
      params: { serviceAreaId },
    });
    return asRecordOrEmpty(data);
  }

  async listOutlets(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const data = await this.requestJson("POST", "/api/outlets", {
      body: payload,
      requireCsrf: true,
    });
    return asRecordOrEmpty(data);
  }

  async searchOutlets(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const data = await this.requestJson("POST", "/api/outlets/search", {
      body: payload,
      requireCsrf: true,
    });
    return asRecordOrEmpty(data);
  }

  async getOutlet(
    uid: string,
    latitude: number,
    longitude: number,
    offeringToken = "",
  ): Promise<Record<string, unknown>> {
    const data = await this.requestJson("GET", `/api/outlets/${encodeURIComponent(uid)}`, {
      extraHeaders: {
        "x-location": `${latitude}, ${longitude}`,
        "gojek-service-type": "5",
        "offering-token": offeringToken,
      },
    });
    return asRecordOrEmpty(data);
  }

  async getOutletReviewsOverview(uid: string): Promise<Record<string, unknown>> {
    const data = await this.requestJson(
      "GET",
      `/api/outlets/${encodeURIComponent(uid)}/reviews-overview`,
    );
    return asRecordOrEmpty(data);
  }

  async getItems(
    params: Record<string, string>,
    latitude: number,
    longitude: number,
    serviceAreaId: string,
    timezone: string,
  ): Promise<Record<string, unknown>> {
    const data = await this.requestJson("GET", "/api/items", {
      params,
      extraHeaders: {
        "x-location": `${latitude}, ${longitude}`,
        "gojek-service-area": String(serviceAreaId),
        "gojek-timezone": timezone,
      },
    });
    return asRecordOrEmpty(data);
  }

  async getOrders(): Promise<Record<string, unknown>> {
    const data = await this.requestJson("GET", "/api/orders");
    return asRecordOrEmpty(data);
  }

  async getOrderDetail(orderNumber: string): Promise<Record<string, unknown>> {
    const data = await this.requestJson("GET", `/api/orders/${encodeURIComponent(orderNumber)}`);
    return asRecordOrEmpty(data);
  }

  async estimatePricing(
    payload: Record<string, unknown>,
    serviceAreaId: string,
    offeringToken = "",
  ): Promise<Record<string, unknown>> {
    const data = await this.requestJson("POST", "/api/pricing/estimate", {
      body: payload,
      extraHeaders: {
        "gojek-service-area": String(serviceAreaId),
        "offering-token": offeringToken,
      },
      requireCsrf: true,
    });
    return asRecordOrEmpty(data);
  }

  private baseHeaders(): Record<string, string> {
    return {
      tenant: "gofood",
      "x-user-locale": this.config.locale,
      _activity_source: "gofood",
    };
  }

  private async initBrowser(
    headless: boolean,
    options?: { skipHomeNavigation?: boolean },
  ): Promise<void> {
    if (this.session) {
      await this.session.close().catch(() => {});
      this.session = undefined;
    }

    let session: BrowserSessionLike;
    if (this.config.cdpUrl) {
      try {
        session = await this.launcher.connectOverCdp({
          cdpUrl: this.config.cdpUrl,
          isPreferredUrl: isGoFoodOrigin,
        });
      } catch (err) {
        if (err instanceof GoFoodError) throw err;
        throw new ProviderError(
          `Failed to connect to Chrome CDP at ${this.config.cdpUrl}: ${String(err)}`,
          {
            actionableHint:
              "Start Chrome with --remote-debugging-port or unset GOFOOD_CDP_URL to use the managed persistent profile.",
            cause: err,
          },
        );
      }
    } else {
      ensureSecureDir(this.config.dataDir);
      ensureSecureDir(this.config.profileDir);
      try {
        session = await this.launcher.launchManaged({
          userDataDir: this.config.profileDir,
          headless,
          browserPath: this.config.browserPath,
        });
      } catch (err) {
        if (err instanceof GoFoodError) throw err;
        throw new ProviderError(`Failed to launch browser context: ${String(err)}`, {
          actionableHint:
            "Install Google Chrome, Brave, Microsoft Edge, or Chromium, or set GOFOOD_BROWSER_PATH or GOFOOD_CDP_URL.",
          cause: err,
        });
      }
    }

    this.session = session;
    if (!options?.skipHomeNavigation && !isGoFoodOrigin(session.page.url())) {
      await this.navigateHome(session.page);
    }
  }

  private async navigateHome(page: PageLike): Promise<void> {
    let html: string;
    try {
      await page.goto(`${GOFOOD_BASE_URL}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
      html = await page.content();
    } catch (err) {
      throw new ProviderError(`Failed to load ${GOFOOD_BASE_URL}: ${String(err)}`, {
        cause: err,
      });
    }
    if (looksLikeWafChallenge(html)) {
      throw new WafChallengeError();
    }
  }

  private async ensurePage(): Promise<PageLike> {
    if (!this.activePage || this.activePage.isClosed()) {
      await this.start();
    }
    const page = this.activePage;
    if (!page) {
      throw new ProviderError("Browser page is unavailable.");
    }
    return page;
  }

  private async browserFetch(
    method: string,
    url: string,
    headers: Record<string, string>,
    body?: string,
  ): Promise<BrowserFetchResult> {
    const page = await this.ensurePage();
    try {
      return await page.evaluate(inPageFetch, { url, method, headers, body });
    } catch (err) {
      throw new ProviderError(`Browser fetch failed for ${url}: ${String(err)}`, { cause: err });
    }
  }

  private async ensureCsrf(forceRefresh = false): Promise<string> {
    if (this.csrfToken && !forceRefresh) return this.csrfToken;
    if (!this.csrfPromise || forceRefresh) {
      this.csrfPromise = this.fetchCsrfToken().finally(() => {
        this.csrfPromise = undefined;
      });
    }
    return this.csrfPromise;
  }

  private async fetchCsrfToken(): Promise<string> {
    const res = await this.browserFetch("GET", "/api/csrf", this.baseHeaders());
    if (looksLikeWafChallenge(res.text)) {
      throw new WafChallengeError();
    }
    if (res.status !== 200) {
      throw new ProviderError(`Failed to fetch CSRF token (HTTP ${res.status}).`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(res.text);
    } catch (err) {
      throw new ProviderError("Invalid JSON received from /api/csrf.", { cause: err });
    }
    const token =
      parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>).token : undefined;
    if (typeof token !== "string" || !token) {
      throw new ProviderError("Missing CSRF token in /api/csrf response.");
    }
    this.csrfToken = token;
    return token;
  }

  private async requestJson(
    method: string,
    apiPath: string,
    options?: {
      body?: Record<string, unknown>;
      params?: Record<string, string>;
      extraHeaders?: Record<string, string>;
      requireCsrf?: boolean;
    },
  ): Promise<unknown> {
    let url = apiPath;
    if (options?.params) {
      const qs = new URLSearchParams(options.params).toString();
      if (qs) url = `${apiPath}?${qs}`;
    }

    const bodyJson = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
    const headers: Record<string, string> = {
      ...this.baseHeaders(),
      ...options?.extraHeaders,
    };
    if (bodyJson !== undefined) {
      headers["content-type"] = "application/json";
    }

    const requireCsrf = options?.requireCsrf ?? false;
    const maxAttempts = requireCsrf ? 2 : 1;
    let res: BrowserFetchResult = { status: 0, contentType: "", text: "" };

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const attemptHeaders = requireCsrf
        ? { ...headers, "x-csrf-token": await this.ensureCsrf(attempt > 0) }
        : headers;
      res = await this.browserFetch(method, url, attemptHeaders, bodyJson);
      if (looksLikeWafChallenge(res.text)) {
        throw new WafChallengeError();
      }
      if (res.status === 403 && requireCsrf && attempt === 0) {
        continue;
      }
      break;
    }

    if (res.status === 401 || res.status === 403) {
      throw new AuthRequiredError();
    }
    if (res.status === 404) {
      throw new NotFoundError(`GoFood resource not found: ${apiPath}`);
    }
    if (res.status === 429) {
      throw new RateLimitError();
    }
    if (res.status === 400 || res.status === 422) {
      const detail =
        extractUpstreamErrorMessage(res.text) ?? `Bad request (${res.status}) for ${apiPath}`;
      throw new InvalidRequestError(detail);
    }
    if (res.status < 200 || res.status >= 300) {
      const detail = extractUpstreamErrorMessage(res.text) ?? res.text.slice(0, 200);
      throw new ProviderError(`GoFood upstream HTTP ${res.status} on ${apiPath}: ${detail}`);
    }

    try {
      return JSON.parse(res.text);
    } catch (err) {
      throw new ProviderError(`Invalid JSON payload from ${apiPath}.`, { cause: err });
    }
  }
}

function asRecordOrEmpty(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
