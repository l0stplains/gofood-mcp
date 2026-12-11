import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { GoFoodProvider } from "../../src/providers/types.js";
import type { ProviderStatus } from "../../src/types.js";

const FIXTURES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../fixtures",
);

function loadFixture<T>(filename: string): T {
  const raw = readFileSync(path.join(FIXTURES_DIR, filename), "utf-8");
  return JSON.parse(raw) as T;
}

function deepClone<T>(value: T): T {
  return structuredClone(value);
}

export interface RecordedCall {
  method: string;
  args: unknown[];
}

/** Deterministic in-memory provider backed by anonymized GoFood protobuf-JSON fixtures. */
export class FakeGoFoodProvider implements GoFoodProvider {
  readonly calls: RecordedCall[] = [];
  readonly loginCalls: number[] = [];
  readonly importCookieCalls: string[] = [];
  private readonly errors = new Map<string, Error>();

  started = false;
  closed = false;
  authenticated = true;
  loginResult = true;
  importCookieResult = true;

  setError(method: string, err: Error | undefined): void {
    if (err) this.errors.set(method, err);
    else this.errors.delete(method);
  }

  private record(method: string, args: unknown[]): void {
    this.calls.push({ method, args: deepClone(args) });
    const err = this.errors.get(method);
    if (err) throw err;
  }

  async start(): Promise<void> {
    this.started = true;
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  async checkStatus(): Promise<ProviderStatus> {
    this.record("checkStatus", []);
    return {
      provider: "fake",
      authenticated: this.authenticated,
      profileExists: true,
      mode: "in-memory-fixture",
      detail: this.authenticated ? "FakeGoFoodProvider active." : "Not authenticated.",
    };
  }

  async interactiveLogin(timeoutSeconds = 300): Promise<boolean> {
    this.loginCalls.push(timeoutSeconds);
    if (this.loginResult) {
      this.authenticated = true;
    }
    return this.loginResult;
  }

  async importCookies(rawCookieInput: string): Promise<boolean> {
    this.importCookieCalls.push(rawCookieInput);
    if (this.importCookieResult) {
      this.authenticated = true;
    }
    return this.importCookieResult;
  }

  async poiSearch(keyword: string, latitude: number, longitude: number): Promise<unknown[]> {
    this.record("poiSearch", [keyword, latitude, longitude]);
    const list = loadFixture<Record<string, unknown>[]>("poi_search.json");
    const q = keyword.trim().toLowerCase();
    const matched = list.filter(
      (item) =>
        String(item.name ?? "").toLowerCase().includes(q) ||
        String(item.address ?? "").toLowerCase().includes(q),
    );
    return deepClone(matched.length > 0 ? matched : list);
  }

  async getCategories(serviceAreaId: string): Promise<Record<string, unknown>> {
    this.record("getCategories", [serviceAreaId]);
    return loadFixture<Record<string, unknown>>("categories.json");
  }

  async listOutlets(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.record("listOutlets", [payload]);
    return loadFixture<Record<string, unknown>>("outlets_list.json");
  }

  async searchOutlets(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.record("searchOutlets", [payload]);
    return loadFixture<Record<string, unknown>>("outlets_list.json");
  }

  async getOutlet(
    uid: string,
    latitude: number,
    longitude: number,
    offeringToken = "",
  ): Promise<Record<string, unknown>> {
    this.record("getOutlet", [uid, latitude, longitude, offeringToken]);
    return loadFixture<Record<string, unknown>>("outlet_detail.json");
  }

  async getOutletReviewsOverview(uid: string): Promise<Record<string, unknown>> {
    this.record("getOutletReviewsOverview", [uid]);
    return {
      highlightedReviews: [
        {
          id: "rev-1",
          text: "Kuahnya gurih, <b>porsi pas</b>!",
          rating: 5,
          createdAt: "2026-12-01T12:00:00Z",
          order: {
            orderedAt: "2026-12-01T11:10:00Z",
            items: [{ id: "item-shoyu", name: "Chicken Shoyu Ramen" }],
          },
          author: {
            fullName: "SECRET REVIEWER NAME",
            initialName: "SR",
            avatarUrl: "https://example.com/avatar.png",
            userSince: "2020-01-01T00:00:00Z",
          },
        },
        {
          id: "rev-2",
          text: "",
          rating: 5,
          order: { items: [] },
        },
      ],
    };
  }

  async getItems(
    params: Record<string, string>,
    latitude: number,
    longitude: number,
    serviceAreaId: string,
    timezone: string,
  ): Promise<Record<string, unknown>> {
    this.record("getItems", [params, latitude, longitude, serviceAreaId, timezone]);
    return loadFixture<Record<string, unknown>>("items_deals.json");
  }

  async getOrders(): Promise<Record<string, unknown>> {
    this.record("getOrders", []);
    return loadFixture<Record<string, unknown>>("orders_list.json");
  }

  async getOrderDetail(orderNumber: string): Promise<Record<string, unknown>> {
    this.record("getOrderDetail", [orderNumber]);
    const list = loadFixture<{ orders: Record<string, unknown>[] }>("orders_list.json").orders;
    return deepClone(list.find((o) => o.number === orderNumber) ?? list[0] ?? {});
  }

  async estimatePricing(
    payload: Record<string, unknown>,
    serviceAreaId: string,
    offeringToken = "",
  ): Promise<Record<string, unknown>> {
    this.record("estimatePricing", [payload, serviceAreaId, offeringToken]);
    return loadFixture<Record<string, unknown>>("pricing_estimate.json");
  }
}
