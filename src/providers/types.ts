import type { ProviderStatus } from "../types.js";

/** Pluggable backend interface separating transport/auth from client logic. */
export interface GoFoodProvider {
  start(): Promise<void>;
  close(): Promise<void>;
  checkStatus(): Promise<ProviderStatus>;
  interactiveLogin?(timeoutSeconds?: number): Promise<boolean>;
  importCookies?(rawCookieInput: string): Promise<boolean>;

  poiSearch(keyword: string, latitude: number, longitude: number): Promise<unknown[]>;
  getCategories(serviceAreaId: string): Promise<Record<string, unknown>>;
  listOutlets(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  searchOutlets(payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  getOutlet(
    uid: string,
    latitude: number,
    longitude: number,
    offeringToken?: string,
  ): Promise<Record<string, unknown>>;
  getOutletReviewsOverview(uid: string): Promise<Record<string, unknown>>;
  getItems(
    params: Record<string, string>,
    latitude: number,
    longitude: number,
    serviceAreaId: string,
    timezone: string,
  ): Promise<Record<string, unknown>>;
  getOrders(): Promise<Record<string, unknown>>;
  getOrderDetail(orderNumber: string): Promise<Record<string, unknown>>;
  estimatePricing(
    payload: Record<string, unknown>,
    serviceAreaId: string,
    offeringToken?: string,
  ): Promise<Record<string, unknown>>;
}
