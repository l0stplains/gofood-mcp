import { RateLimiter, TtlCache } from "../cache.js";
import { loadConfig, LocationStore, type AppConfig } from "../config.js";
import {
  AuthRequiredError,
  InvalidRequestError,
  LocationRequiredError,
  WafChallengeError,
} from "../errors.js";
import {
  parseCuisineCategory,
  parseDishDeal,
  parseOrderSummary,
  parseOutletReviews,
  parseOutletSummary,
  parseResolvedLocation,
  parseRestaurantMenu,
} from "../parsers.js";
import type { GoFoodProvider } from "../providers/types.js";
import { GoFoodWebProvider } from "../providers/web.js";
import type {
  CheckoutEstimate,
  CheckoutItemRequest,
  CuisineCategory,
  DishDeal,
  DishDealsResult,
  OrderHistoryResult,
  OrderSummary,
  OutletPage,
  OutletReviewsResult,
  OutletSummary,
  ProviderStatus,
  RecommendationResult,
  ResolvedLocation,
  RestaurantMenu,
  TasteProfile,
} from "../types.js";
import { buildEstimateRequest, normalizeCheckoutEstimate } from "./checkout.js";
import { buildTasteProfile, rankRecommendations } from "./taste.js";

const DEFAULT_ANCHOR_LAT = -6.175392;
const DEFAULT_ANCHOR_LNG = 106.827153;

const GENERIC_SEARCH_TERMS = new Set([
  "ayam",
  "rice",
  "goreng",
  "lengkap",
  "bakar",
  "menu",
  "besar",
  "kecil",
  "pedas",
  "manis",
  "asam",
  "original",
  "crispy",
  "hot",
  "ice",
  "chicken",
]);

function extractOutletServiceArea(rawOutlet: unknown): { serviceAreaId: string; timezone?: string } | undefined {
  if (!rawOutlet || typeof rawOutlet !== "object") return undefined;
  const outlet = rawOutlet as Record<string, unknown>;
  if (outlet.uid === "bonanza") return undefined;
  const core =
    outlet.core && typeof outlet.core === "object"
      ? (outlet.core as Record<string, unknown>)
      : undefined;
  const sa =
    core?.serviceArea && typeof core.serviceArea === "object"
      ? (core.serviceArea as Record<string, unknown>)
      : undefined;
  const saId = sa?.id;
  const parsedId =
    typeof saId === "number" && Number.isFinite(saId)
      ? Math.trunc(saId)
      : typeof saId === "string" && /^\d+$/.test(saId.trim())
        ? Number.parseInt(saId.trim(), 10)
        : undefined;
  if (parsedId === undefined || parsedId <= 0) return undefined;
  const tz = typeof core?.timeZone === "string" && core.timeZone.trim() ? core.timeZone.trim() : undefined;
  return {
    serviceAreaId: String(parsedId),
    ...(tz ? { timezone: tz } : {}),
  };
}

export interface LocationInput {
  location?: string | undefined;
  latitude?: number | undefined;
  longitude?: number | undefined;
  serviceAreaId?: string | undefined;
  timezone?: string | undefined;
}

export interface NearbyOptions extends LocationInput {
  collection?: string | undefined;
  cuisineCode?: string | undefined;
  sortByDistance?: boolean | undefined;
  maxDeliveryFeeIdr?: number | undefined;
  maxItemPriceIdr?: number | undefined;
  minRating?: number | undefined;
  hasPromo?: boolean | undefined;
  popularOnly?: boolean | undefined;
  pageSize?: number | undefined;
  pageToken?: string | undefined;
}

export interface SearchOptions extends LocationInput {
  pageSize?: number | undefined;
  pageToken?: string | undefined;
}

export interface MenuOptions extends LocationInput {
  offeringToken?: string | undefined;
  query?: string | undefined;
  maxPriceIdr?: number | undefined;
  includeUnavailable?: boolean | undefined;
  limit?: number | undefined;
}

export interface DishDealsOptions extends LocationInput {
  maxPriceIdr?: number | undefined;
  primaryTag?: string | undefined;
  limit?: number | undefined;
}

export interface RecommendationOptions extends LocationInput {
  moodOrCuisine?: string | undefined;
  budgetIdr?: number | undefined;
  excludeRecentDays?: number | undefined;
  limit?: number | undefined;
}

export interface EstimateOptions extends LocationInput {
  applyDiscount?: boolean | undefined;
}

/** High-level async read-only GoFood client with caching, rate limiting, and personalization. */
export class GoFoodClient {
  readonly config: AppConfig;
  readonly provider: GoFoodProvider;
  readonly locationStore: LocationStore;

  private readonly cache: TtlCache;
  private readonly limiter: RateLimiter;

  constructor(
    provider?: GoFoodProvider,
    options?: { config?: AppConfig; locationStore?: LocationStore },
  ) {
    this.config = options?.config ?? loadConfig();
    this.provider = provider ?? new GoFoodWebProvider(this.config);
    this.locationStore = options?.locationStore ?? new LocationStore(this.config.locationsPath);
    this.cache = new TtlCache({ defaultTtlSeconds: this.config.cacheTtlSeconds });
    this.limiter = new RateLimiter(this.config.minRequestIntervalMs);
  }

  async start(): Promise<void> {
    await this.provider.start();
  }

  async close(): Promise<void> {
    await this.provider.close();
  }

  clearCache(): void {
    this.cache.clear();
  }

  async status(): Promise<ProviderStatus> {
    return this.provider.checkStatus();
  }

  async resolveLocation(
    query: string,
    options?: {
      anchorLatitude?: number;
      anchorLongitude?: number;
      limit?: number;
    },
  ): Promise<ResolvedLocation[]> {
    const cleaned = query.trim();
    if (!cleaned) {
      throw new InvalidRequestError("Location query cannot be empty.");
    }

    const defaultLoc = this.locationStore.getDefault();
    const lat = options?.anchorLatitude ?? defaultLoc?.latitude ?? DEFAULT_ANCHOR_LAT;
    const lng = options?.anchorLongitude ?? defaultLoc?.longitude ?? DEFAULT_ANCHOR_LNG;
    const cacheKey = `poi:${cleaned.toLowerCase()}:${lat.toFixed(3)}:${lng.toFixed(3)}`;

    const rawList = await this.cachedCall(
      cacheKey,
      () => this.provider.poiSearch(cleaned, lat, lng),
      300,
    );
    const limit = Math.max(1, options?.limit ?? 5);
    return rawList.map(parseResolvedLocation).slice(0, limit);
  }

  async listCuisines(serviceAreaId = "1"): Promise<CuisineCategory[]> {
    const raw = await this.cachedCall(
      `categories:${serviceAreaId}`,
      () => this.provider.getCategories(serviceAreaId),
      600,
    );
    const rawCuisines = Array.isArray(raw.cuisines) ? raw.cuisines : [];
    return rawCuisines.map(parseCuisineCategory);
  }

  async getNearbyRestaurants(options: NearbyOptions = {}): Promise<OutletPage> {
    const resolved = await this.resolveCoords(options);

    let code: string;
    if (options.cuisineCode?.trim()) {
      const norm = options.cuisineCode.trim().toUpperCase();
      code = norm.startsWith("TAXO_V2_") ? norm : `TAXO_V2_${norm}`;
    } else {
      const col = (options.collection ?? "NEAR_ME").trim().toUpperCase();
      code = col === "CHEAP" ? "FINAL_CHEAP_WEB_APP" : col;
    }

    const filterParameters: Record<string, string> = {};
    if (options.sortByDistance) filterParameters.sort_by = "distance_asc";
    if (options.maxDeliveryFeeIdr !== undefined) {
      filterParameters.max_delivery_fee = String(options.maxDeliveryFeeIdr);
    }
    if (options.maxItemPriceIdr !== undefined) {
      filterParameters.selling_price_max = String(options.maxItemPriceIdr);
      filterParameters.selling_price_min = "0";
    }
    if (options.minRating !== undefined) {
      filterParameters.avg_rating_min = String(options.minRating);
    }
    if (options.hasPromo) filterParameters.dish_promotion = "true";
    if (options.popularOnly) filterParameters.popular_restos = "true";

    const pageSize = Math.max(1, Math.min(options.pageSize ?? 12, 40));
    const pageToken = options.pageToken?.trim() ?? "";

    const payload: Record<string, unknown> = {
      code,
      location: { latitude: resolved.latitude, longitude: resolved.longitude },
      timezone: resolved.timezone,
      pageSize,
      language: this.config.locale,
      country_code: "ID",
      readMask: ["offerPreviews"],
    };
    if (pageToken) {
      payload.pageToken = pageToken;
    }
    if (Object.keys(filterParameters).length > 0) {
      payload.filterParameters = filterParameters;
    }
    if (code === "FINAL_CHEAP_WEB_APP") {
      payload.feature = { deliveryModeIntent: "CHEAP" };
    }

    const filterKey = Object.entries(filterParameters)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");
    const cacheKey = `outlets:${code}:${resolved.latitude.toFixed(4)}:${resolved.longitude.toFixed(4)}:${pageSize}:${pageToken}:${filterKey}`;

    const raw = await this.cachedCall(cacheKey, () => this.provider.listOutlets(payload));
    const rawOutlets = Array.isArray(raw.outlets) ? raw.outlets : [];
    const outlets = rawOutlets
      .map(parseOutletSummary)
      .filter((o): o is OutletSummary => o !== undefined);

    return {
      outlets,
      nextPageToken:
        typeof raw.nextPageToken === "string" && raw.nextPageToken ? raw.nextPageToken : undefined,
      fetchedAt: new Date().toISOString(),
    };
  }

  async searchFood(query: string, options: SearchOptions = {}): Promise<OutletPage> {
    const cleaned = query.trim();
    if (!cleaned) {
      throw new InvalidRequestError("Search query cannot be empty.");
    }

    const resolved = await this.resolveCoords(options);
    const pageSize = Math.max(1, Math.min(options.pageSize ?? 12, 40));
    const pageToken = options.pageToken?.trim() ?? "";

    const payload: Record<string, unknown> = {
      query: cleaned,
      language: this.config.locale,
      timezone: resolved.timezone,
      pageSize,
      location: { latitude: resolved.latitude, longitude: resolved.longitude },
    };
    if (pageToken) {
      payload.pageToken = pageToken;
    }

    const cacheKey = `search:${cleaned.toLowerCase()}:${resolved.latitude.toFixed(4)}:${resolved.longitude.toFixed(4)}:${pageSize}:${pageToken}`;
    const raw = await this.cachedCall(cacheKey, () => this.provider.searchOutlets(payload));
    const rawOutlets = Array.isArray(raw.outlets) ? raw.outlets : [];
    const outlets = rawOutlets
      .map(parseOutletSummary)
      .filter((o): o is OutletSummary => o !== undefined);

    return {
      outlets,
      nextPageToken:
        typeof raw.nextPageToken === "string" && raw.nextPageToken ? raw.nextPageToken : undefined,
      fetchedAt: new Date().toISOString(),
    };
  }

  async getRestaurantMenu(
    restaurantId: string,
    options: MenuOptions = {},
  ): Promise<RestaurantMenu> {
    const uid = restaurantId.trim();
    if (!uid) {
      throw new InvalidRequestError("restaurantId cannot be empty.");
    }

    const resolved = await this.resolveCoords(options);
    const offeringToken = options.offeringToken ?? "";
    const cacheKey = `outlet:${uid}:${resolved.latitude.toFixed(4)}:${resolved.longitude.toFixed(4)}:${offeringToken}`;

    const raw = await this.cachedCall(cacheKey, () =>
      this.provider.getOutlet(uid, resolved.latitude, resolved.longitude, offeringToken),
    );

    return parseRestaurantMenu(raw, {
      query: options.query,
      maxPriceIdr: options.maxPriceIdr,
      includeUnavailable: options.includeUnavailable ?? false,
      limit: Math.max(1, options.limit ?? 50),
      fetchedAt: new Date().toISOString(),
    });
  }

  async getRestaurantReviews(
    restaurantId: string,
    options?: { limit?: number },
  ): Promise<OutletReviewsResult> {
    const uid = restaurantId.trim();
    if (!uid) {
      throw new InvalidRequestError("restaurantId cannot be empty.");
    }
    const raw = await this.cachedCall(
      `reviews:${uid}`,
      () => this.provider.getOutletReviewsOverview(uid),
      300,
    );
    return parseOutletReviews(uid, raw, {
      limit: Math.max(1, options?.limit ?? 8),
      fetchedAt: new Date().toISOString(),
    });
  }

  async getDishDeals(options: DishDealsOptions = {}): Promise<DishDealsResult> {
    const resolved = await this.resolveCoords(options, { inferServiceArea: true });
    const primaryTag = options.primaryTag ?? "MAKAN_MURAAAH_35K_SKU_TAG";
    const params: Record<string, string> = {
      primary_tag: primaryTag,
      delivery_mode_intent: "cheap",
      intent: "dish",
      source: "SHUFFLE",
    };

    const cacheKey = `items:${primaryTag}:${resolved.latitude.toFixed(4)}:${resolved.longitude.toFixed(4)}:${resolved.serviceAreaId}`;
    const raw = await this.cachedCall(cacheKey, () =>
      this.provider.getItems(
        params,
        resolved.latitude,
        resolved.longitude,
        resolved.serviceAreaId,
        resolved.timezone,
      ),
    );

    const rawItems = Array.isArray(raw.menu_items) ? raw.menu_items : [];
    let deals = rawItems.map(parseDishDeal);
    if (options.maxPriceIdr !== undefined) {
      const maxPrice = options.maxPriceIdr;
      deals = deals.filter((d) => d.finalPriceIdr <= maxPrice);
    }

    return {
      deals: deals.slice(0, Math.max(1, options.limit ?? 20)),
      fetchedAt: new Date().toISOString(),
    };
  }

  async getOrderHistory(limit = 20): Promise<OrderHistoryResult> {
    const shortTtl = Math.min(this.config.cacheTtlSeconds, 60);
    const raw = await this.cachedCall("orders:list", () => this.provider.getOrders(), shortTtl);
    const rawOrders = Array.isArray(raw.orders) ? raw.orders : [];
    const parsed = rawOrders.map(parseOrderSummary).sort((a, b) => {
      const aMs = a.createdAt ? Date.parse(a.createdAt) : 0;
      const bMs = b.createdAt ? Date.parse(b.createdAt) : 0;
      return bMs - aMs;
    });

    const capped = parsed.slice(0, Math.max(1, limit));
    return {
      orders: capped,
      totalReturned: capped.length,
      fetchedAt: new Date().toISOString(),
    };
  }

  async getOrderDetail(orderNumber: string): Promise<OrderSummary> {
    const num = orderNumber.trim();
    if (!num) {
      throw new InvalidRequestError("orderNumber cannot be empty.");
    }
    const raw = await this.cachedCall(
      `orders:detail:${num}`,
      () => this.provider.getOrderDetail(num),
      300,
    );
    return parseOrderSummary(raw);
  }

  async getTasteProfile(orderLimit = 50): Promise<TasteProfile> {
    const history = await this.getOrderHistory(orderLimit);
    return buildTasteProfile(history.orders, new Date(), this.config.timezone);
  }

  async getRecommendations(options: RecommendationOptions = {}): Promise<RecommendationResult> {
    const resolved = await this.resolveCoords(options, { inferServiceArea: true });
    const limit = Math.max(1, options.limit ?? 10);
    const notes: string[] = [];

    let historyOrders: OrderSummary[] = [];
    let hasHistory = false;
    try {
      const history = await this.getOrderHistory(50);
      historyOrders = history.orders;
      hasHistory = historyOrders.length > 0;
    } catch (err) {
      if (err instanceof AuthRequiredError || err instanceof WafChallengeError) {
        notes.push(
          "Order history unavailable (unauthenticated or WAF gated); falling back to live discovery and deals only.",
        );
      } else {
        throw err;
      }
    }

    let candidates: OutletSummary[] = [];
    let effectiveServiceAreaId = resolved.serviceAreaId;
    const term = options.moodOrCuisine?.trim();
    if (term) {
      const matchedCuisine = await this.matchCuisineCode(term, effectiveServiceAreaId);
      if (matchedCuisine) {
        const page = await this.getNearbyRestaurants({
          latitude: resolved.latitude,
          longitude: resolved.longitude,
          serviceAreaId: effectiveServiceAreaId,
          timezone: resolved.timezone,
          cuisineCode: matchedCuisine,
          maxItemPriceIdr: options.budgetIdr,
          pageSize: Math.max(limit * 2, 16),
        });
        candidates = page.outlets;
      } else {
        const page = await this.searchFood(term, {
          latitude: resolved.latitude,
          longitude: resolved.longitude,
          serviceAreaId: effectiveServiceAreaId,
          timezone: resolved.timezone,
          pageSize: Math.max(limit * 2, 16),
        });
        candidates = page.outlets;
      }
    } else {
      const page = await this.getNearbyRestaurants({
        latitude: resolved.latitude,
        longitude: resolved.longitude,
        serviceAreaId: effectiveServiceAreaId,
        timezone: resolved.timezone,
        collection: "NEAR_ME",
        maxItemPriceIdr: options.budgetIdr,
        pageSize: Math.max(limit * 2, 20),
      });
      candidates = [...page.outlets];

      if (!options.serviceAreaId) {
        effectiveServiceAreaId =
          candidates.find((c) => c.serviceAreaId)?.serviceAreaId ?? effectiveServiceAreaId;
      }

      if (hasHistory) {
        const profile = buildTasteProfile(historyOrders, new Date(), resolved.timezone);
        const periodKeywords =
          profile.mealTimeHabits.find((h) => h.period === profile.currentMealPeriod)?.topKeywords ??
          [];
        const searchTerms: string[] = [];
        for (const kw of [...periodKeywords, ...profile.topKeywords]) {
          const normalized = kw.trim().toLowerCase();
          if (
            !normalized ||
            GENERIC_SEARCH_TERMS.has(normalized) ||
            searchTerms.includes(normalized)
          ) {
            continue;
          }
          searchTerms.push(normalized);
          if (searchTerms.length >= 2) break;
        }
        // Fallback when all taste keywords were generic proteins/modifiers (e.g. only "ayam").
        if (searchTerms.length === 0) {
          for (const kw of [...periodKeywords, ...profile.topKeywords]) {
            const normalized = kw.trim().toLowerCase();
            if (!normalized || searchTerms.includes(normalized)) continue;
            searchTerms.push(normalized);
            if (searchTerms.length >= 1) break;
          }
        }
        for (const kw of searchTerms) {
          try {
            const searchPage = await this.searchFood(kw, {
              latitude: resolved.latitude,
              longitude: resolved.longitude,
              serviceAreaId: effectiveServiceAreaId,
              timezone: resolved.timezone,
              pageSize: 8,
            });
            candidates.push(...searchPage.outlets);
          } catch {
            // Taste keyword enrichment is best-effort and should not fail recommendations.
          }
        }
      }
    }

    const dealsByOutlet = new Map<string, DishDeal[]>();
    try {
      const dealsRes = await this.getDishDeals({
        latitude: resolved.latitude,
        longitude: resolved.longitude,
        serviceAreaId: effectiveServiceAreaId,
        timezone: resolved.timezone,
        maxPriceIdr: options.budgetIdr,
        limit: 30,
      });
      for (const deal of dealsRes.deals) {
        if (!deal.restaurantUid) continue;
        const list = dealsByOutlet.get(deal.restaurantUid) ?? [];
        list.push(deal);
        dealsByOutlet.set(deal.restaurantUid, list);
      }
    } catch {
      // Dish deals enrich recommendations when available but are non-fatal if unavailable.
    }

    return rankRecommendations({
      candidates,
      historyOrders,
      dealsByOutlet,
      excludeRecentDays: options.excludeRecentDays,
      limit,
      hasHistory,
      notes,
      timeZone: resolved.timezone,
      budgetIdr: options.budgetIdr,
    });
  }

  async estimateCheckout(
    restaurantId: string,
    items: CheckoutItemRequest[],
    options: EstimateOptions = {},
  ): Promise<CheckoutEstimate> {
    const uid = restaurantId.trim();
    if (!uid) {
      throw new InvalidRequestError("restaurantId cannot be empty.");
    }

    const resolved = await this.resolveCoords(options);

    // Always bypass cache for outlet catalog and estimate so fees, stock, and offeringToken are live.
    const rawOutlet = await this.uncachedCall(() =>
      this.provider.getOutlet(uid, resolved.latitude, resolved.longitude),
    );
    const built = buildEstimateRequest({
      rawOutlet,
      outletUid: uid,
      deliveryLat: resolved.latitude,
      deliveryLng: resolved.longitude,
      timezone: resolved.timezone,
      locale: this.config.locale,
      items,
      applyDiscount: options.applyDiscount ?? true,
    });

    const rawEstimate = await this.uncachedCall(() =>
      this.provider.estimatePricing(
        built.payload,
        options.serviceAreaId ??
          extractOutletServiceArea(rawOutlet)?.serviceAreaId ??
          resolved.serviceAreaId,
        built.offeringToken,
      ),
    );

    return normalizeCheckoutEstimate(rawEstimate, {
      outletUid: built.outletUid,
      outletName: built.outletName,
      itemsPriced: built.itemsPriced,
      assumedVariants: built.assumedVariants,
      cartSubtotal: built.cartSubtotal,
      fetchedAt: new Date().toISOString(),
    });
  }

  private async cachedCall<T>(
    key: string,
    fn: () => Promise<T>,
    ttlSeconds?: number,
  ): Promise<T> {
    const hit = this.cache.get<T>(key);
    if (hit !== undefined) return hit;
    await this.limiter.acquire();
    const result = await fn();
    this.cache.set(key, result, ttlSeconds);
    return result;
  }

  private async uncachedCall<T>(fn: () => Promise<T>): Promise<T> {
    await this.limiter.acquire();
    return fn();
  }

  private async matchCuisineCode(term: string, serviceAreaId: string): Promise<string | undefined> {
    const normalized = term.trim().toLowerCase();
    try {
      const cuisines = await this.listCuisines(serviceAreaId);
      const match = cuisines.find((c) =>
        [c.id, c.code, c.nameEn, c.nameId].some((candidate) => candidate.toLowerCase() === normalized),
      );
      return match?.code;
    } catch {
      return undefined;
    }
  }

  /** Infer Gojek serviceAreaId and timezone from nearby discovery metadata for raw coordinates. */
  async inferServiceArea(
    latitude: number,
    longitude: number,
  ): Promise<{ serviceAreaId: string; timezone?: string } | undefined> {
    const cacheKey = `serviceArea:${latitude.toFixed(2)}:${longitude.toFixed(2)}`;
    try {
      return await this.cachedCall(
        cacheKey,
        async () => {
          const raw = await this.provider.listOutlets({
            code: "NEAR_ME",
            location: { latitude, longitude },
            timezone: this.config.timezone,
            pageSize: 3,
            language: this.config.locale,
            country_code: "ID",
          });
          const rawOutlets = Array.isArray(raw.outlets) ? raw.outlets : [];
          for (const item of rawOutlets) {
            const inferred = extractOutletServiceArea(item);
            if (inferred) return inferred;
          }
          return undefined;
        },
        600,
      );
    } catch {
      return undefined;
    }
  }

  private async resolveCoords(
    input: LocationInput,
    options?: { inferServiceArea?: boolean },
  ): Promise<{
    latitude: number;
    longitude: number;
    serviceAreaId: string;
    timezone: string;
  }> {
    if ((input.latitude === undefined) !== (input.longitude === undefined)) {
      throw new InvalidRequestError("Both `latitude` and `longitude` must be provided together.");
    }
    if (input.latitude !== undefined && input.longitude !== undefined) {
      const inferred =
        options?.inferServiceArea && !input.serviceAreaId
          ? await this.inferServiceArea(input.latitude, input.longitude)
          : undefined;
      return {
        latitude: input.latitude,
        longitude: input.longitude,
        serviceAreaId: input.serviceAreaId ?? inferred?.serviceAreaId ?? "1",
        timezone: input.timezone ?? inferred?.timezone ?? this.config.timezone,
      };
    }

    if (input.location?.trim()) {
      const saved = this.locationStore.get(input.location);
      if (saved) {
        const shouldInfer =
          Boolean(options?.inferServiceArea) &&
          !input.serviceAreaId &&
          saved.serviceAreaId === "1" &&
          saved.localityName === "";
        const inferred = shouldInfer
          ? await this.inferServiceArea(saved.latitude, saved.longitude)
          : undefined;
        return {
          latitude: saved.latitude,
          longitude: saved.longitude,
          serviceAreaId: input.serviceAreaId ?? inferred?.serviceAreaId ?? saved.serviceAreaId,
          timezone: input.timezone ?? (saved.timezone || inferred?.timezone || this.config.timezone),
        };
      }
      const matches = await this.resolveLocation(input.location, { limit: 5 });
      const chosen = matches.find((m) => m.isServiceable) ?? matches[0];
      if (!chosen) {
        throw new LocationRequiredError(
          `Could not resolve delivery location '${input.location.trim()}'.`,
        );
      }
      return {
        latitude: chosen.latitude,
        longitude: chosen.longitude,
        serviceAreaId: input.serviceAreaId ?? chosen.serviceAreaId,
        timezone: input.timezone ?? chosen.timezone,
      };
    }

    const defaultLoc = this.locationStore.getDefault();
    if (defaultLoc) {
      const shouldInfer =
        Boolean(options?.inferServiceArea) &&
        !input.serviceAreaId &&
        defaultLoc.serviceAreaId === "1" &&
        defaultLoc.localityName === "";
      const inferred = shouldInfer
        ? await this.inferServiceArea(defaultLoc.latitude, defaultLoc.longitude)
        : undefined;
      return {
        latitude: defaultLoc.latitude,
        longitude: defaultLoc.longitude,
        serviceAreaId: input.serviceAreaId ?? inferred?.serviceAreaId ?? defaultLoc.serviceAreaId,
        timezone:
          input.timezone ?? (defaultLoc.timezone || inferred?.timezone || this.config.timezone),
      };
    }

    throw new LocationRequiredError();
  }
}
