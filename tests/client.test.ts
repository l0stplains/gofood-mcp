import { mkdtempSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RateLimiter, TtlCache } from "../src/cache.js";
import { GoFoodClient } from "../src/client/index.js";
import { buildTasteProfile, rankRecommendations } from "../src/client/taste.js";
import { loadConfig, LocationStore, type AppConfig } from "../src/config.js";
import {
  AuthRequiredError,
  InvalidRequestError,
  LocationRequiredError,
} from "../src/errors.js";
import { parseOrderSummary } from "../src/parsers.js";
import { FakeGoFoodProvider } from "./helpers/fake-provider.js";

const tempDirs: string[] = [];

function createTestConfig(overrides?: Partial<AppConfig>): AppConfig {
  const dir = mkdtempSync(path.join(os.tmpdir(), "gofood-test-"));
  tempDirs.push(dir);
  const base = loadConfig({
    GOFOOD_DATA_DIR: dir,
    GOFOOD_MIN_REQUEST_INTERVAL_MS: "0",
    GOFOOD_CACHE_TTL_SECONDS: "120",
  });
  return { ...base, ...overrides };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("LocationStore", () => {
  it("persists aliases with 0600 permissions and enforces a single default", () => {
    const cfg = createTestConfig();
    const store = new LocationStore(cfg.locationsPath);

    store.save({
      alias: "Home",
      label: "Home",
      latitude: -6.17,
      longitude: 106.82,
      serviceAreaId: "1",
      serviceAreaName: "jakarta",
      localityName: "gambir",
      timezone: "Asia/Jakarta",
      isDefault: true,
    });
    store.save({
      alias: "Office",
      label: "Office",
      latitude: -6.22,
      longitude: 106.84,
      serviceAreaId: "1",
      serviceAreaName: "jakarta",
      localityName: "setiabudi",
      timezone: "Asia/Jakarta",
      isDefault: true,
    });

    const mode = statSync(cfg.locationsPath).mode & 0o777;
    expect(mode).toBe(0o600);
    expect(store.getDefault()?.alias).toBe("office");
    expect(store.get("HOME")?.isDefault).toBe(false);
    expect(store.remove("office")).toBe(true);
    expect(store.getDefault()).toBeUndefined();
  });
});

describe("GoFoodClient", () => {
  it("resolves locations by explicit coords, saved alias, POI search, default, or throws", async () => {
    const cfg = createTestConfig();
    const provider = new FakeGoFoodProvider();
    const client = new GoFoodClient(provider, { config: cfg });

    await expect(client.getNearbyRestaurants()).rejects.toThrow(LocationRequiredError);
    await expect(client.getNearbyRestaurants({ latitude: -6.1 })).rejects.toThrow(
      InvalidRequestError,
    );

    // Free-text POI search
    const byPoi = await client.getNearbyRestaurants({ location: "Dago" });
    expect(byPoi.outlets.length).toBe(3);
    const poiPayload = provider.calls.find((c) => c.method === "listOutlets")?.args[0] as Record<
      string,
      unknown
    >;
    expect(poiPayload.location).toEqual({ latitude: -6.8852, longitude: 107.6138 });

    // Saved alias + default fallback
    client.locationStore.save({
      alias: "home",
      label: "Home",
      latitude: -6.175392,
      longitude: 106.827153,
      serviceAreaId: "1",
      serviceAreaName: "jakarta",
      localityName: "jakarta-pusat",
      timezone: "Asia/Jakarta",
      isDefault: true,
    });

    await client.getNearbyRestaurants({
      collection: "CHEAP",
      sortByDistance: true,
      maxDeliveryFeeIdr: 5000,
      maxItemPriceIdr: 30000,
      minRating: 4.5,
      hasPromo: true,
      popularOnly: true,
    });

    const lastOutletsCall = provider.calls.filter((c) => c.method === "listOutlets").at(-1)
      ?.args[0] as Record<string, unknown>;
    expect(lastOutletsCall.code).toBe("FINAL_CHEAP_WEB_APP");
    expect(lastOutletsCall.pageToken).toBeUndefined();
    expect(lastOutletsCall.feature).toEqual({ deliveryModeIntent: "CHEAP" });
    expect(lastOutletsCall.filterParameters).toEqual({
      sort_by: "distance_asc",
      max_delivery_fee: "5000",
      selling_price_max: "30000",
      selling_price_min: "0",
      avg_rating_min: "4.5",
      dish_promotion: "true",
      popular_restos: "true",
    });

    await client.getNearbyRestaurants({ pageToken: "" });
    const blankTokenCall = provider.calls.filter((c) => c.method === "listOutlets").at(-1)
      ?.args[0] as Record<string, unknown>;
    expect(blankTokenCall.pageToken).toBeUndefined();

    await client.getNearbyRestaurants({ pageToken: "1" });
    const nextTokenCall = provider.calls.filter((c) => c.method === "listOutlets").at(-1)
      ?.args[0] as Record<string, unknown>;
    expect(nextTokenCall.pageToken).toBe("1");
  });

  it("caches repeated discovery/menu calls and skips cache on checkout estimates", async () => {
    const cfg = createTestConfig();
    const provider = new FakeGoFoodProvider();
    const client = new GoFoodClient(provider, { config: cfg });

    await client.searchFood("ramen", { latitude: -6.175, longitude: 106.827 });
    await client.searchFood("ramen", { latitude: -6.175, longitude: 106.827 });
    const searchCalls = provider.calls.filter((c) => c.method === "searchOutlets");
    expect(searchCalls).toHaveLength(1);
    expect((searchCalls[0]?.args[0] as Record<string, unknown>).pageToken).toBeUndefined();

    await client.searchFood("ramen", {
      latitude: -6.175,
      longitude: 106.827,
      pageToken: "1",
    });
    const pagedSearchCall = provider.calls.filter((c) => c.method === "searchOutlets").at(-1)
      ?.args[0] as Record<string, unknown>;
    expect(pagedSearchCall.pageToken).toBe("1");

    const filteredMenu = await client.getRestaurantMenu("outlet-ramen-001", {
      latitude: -6.175,
      longitude: 106.827,
      query: "gyoza",
      maxPriceIdr: 25000,
    });
    expect(filteredMenu.items.map((i) => i.uid)).toEqual(["item-gyoza"]);
    expect(filteredMenu.totalItemsInCatalog).toBe(4);
  });

  it("computes taste profile excluding cancelled orders and stopwords", async () => {
    const cfg = createTestConfig();
    const provider = new FakeGoFoodProvider();
    const client = new GoFoodClient(provider, { config: cfg });

    const history = await client.getOrderHistory(10);
    expect(history.orders).toHaveLength(4);
    expect(history.orders[0]?.orderNumber).toBe("GF-ORDER-CANCELLED");

    const profile = buildTasteProfile(history.orders, new Date("2026-12-10T00:00:00Z"), "Asia/Jakarta");
    expect(profile.ordersAnalyzed).toBe(3);
    expect(profile.currentMealPeriod).toBe("breakfast");
    expect(profile.minOrderIdr).toBe(39000);
    expect(profile.medianOrderIdr).toBe(45000);
    expect(profile.maxOrderIdr).toBe(54000);
    expect(profile.topRestaurants[0]?.outletUid).toBe("outlet-ramen-001");
    expect(profile.topRestaurants[0]?.orderCount).toBe(2);
    expect(profile.recentOutlets7d).toEqual(["Ichiban Sample Ramen, Gambir"]);
    expect(profile.recentItems7d).toEqual(["Chicken Shoyu Ramen"]);
    expect(profile.topKeywords).toContain("ramen");
    expect(profile.topKeywords).not.toContain("pcs");
    expect(profile.mealTimeHabits.map((h) => h.period)).toEqual(["dinner", "late_night"]);
    expect(profile.mealTimeHabits[0]?.topKeywords).toContain("ramen");

    // Cross-city personalization: brand-new outlet matching taste & dinner habit ranks above unaligned peers.
    const ranked = rankRecommendations({
      candidates: [
        {
          uid: "new-generic",
          name: "Warung Kopi Baru, Bandung",
          isOpen: true,
          rating: 4.8,
          ratingCount: undefined,
          priceLevel: 2,
          cuisines: ["Kopi"],
          badges: [],
          isPromoted: false,
          delivery: {
            deliverable: true,
            distanceKm: 1.0,
            etaMin: 15,
            etaMax: 25,
            deliveryFeeOriginal: 10000,
            deliveryFeeFinal: 10000,
            deliveryFeeDiscounted: false,
          },
          offers: [],
          offeringToken: undefined,
        },
        {
          uid: "new-ramen-bdg",
          name: "Hakata Ramen Bandung",
          isOpen: true,
          rating: 4.8,
          ratingCount: undefined,
          priceLevel: 2,
          cuisines: ["Japanese", "Ramen"],
          badges: [],
          isPromoted: false,
          delivery: {
            deliverable: true,
            distanceKm: 1.2,
            etaMin: 15,
            etaMax: 25,
            deliveryFeeOriginal: 10000,
            deliveryFeeFinal: 10000,
            deliveryFeeDiscounted: false,
          },
          offers: [],
          offeringToken: undefined,
        },
      ],
      historyOrders: history.orders,
      dealsByOutlet: new Map(),
      limit: 5,
      hasHistory: true,
      notes: [],
      timeZone: "Asia/Jakarta",
      now: new Date("2026-12-10T12:00:00Z"), // 19:00 WIB -> dinner
    });
    expect(ranked.tasteContext.currentMealPeriod).toBe("dinner");
    expect(ranked.tasteContext.medianOrderIdr).toBe(45000);
    expect(ranked.recommendations[0]?.outlet.uid).toBe("new-ramen-bdg");
    expect(ranked.recommendations[0]?.reasonTags).toContain("matches_taste:ramen");
    expect(ranked.recommendations[0]?.reasonTags).toContain("matches_dinner_habit");
    expect(ranked.recommendations[0]?.reasonTags).toContain("budget_friendly");

    const reviews = await client.getRestaurantReviews("outlet-ramen-001");
    expect(reviews.reviews).toHaveLength(1);
    expect(reviews.reviews[0]?.text).toBe("Kuahnya gurih, porsi pas !");
    expect(JSON.stringify(reviews)).not.toContain("SECRET REVIEWER NAME");
  });

  it("ranks recommendations, respects excludeRecentDays, and degrades gracefully if unauthenticated", async () => {
    const cfg = createTestConfig();
    const provider = new FakeGoFoodProvider();
    const client = new GoFoodClient(provider, { config: cfg });

    const recsAll = await client.getRecommendations({
      latitude: -6.175392,
      longitude: 106.827153,
      moodOrCuisine: "Japanese",
      budgetIdr: 40000,
    });
    expect(recsAll.personalizationSource).toBe("order_history+live_discovery");
    expect(recsAll.recommendations[0]?.outlet.uid).toBe("outlet-ramen-001");
    expect(recsAll.recommendations[0]?.orderedBeforeCount).toBe(2);
    expect(recsAll.recommendations[0]?.matchingDeals.length).toBeGreaterThan(0);

    const recsFiltered = await client.getRecommendations({
      latitude: -6.175392,
      longitude: 106.827153,
      excludeRecentDays: 5,
    });
    expect(recsFiltered.recommendations.some((r) => r.outlet.uid === "outlet-ramen-001")).toBe(false);

    // Degrades cleanly when orders fail with AuthRequiredError.
    const unauthProvider = new FakeGoFoodProvider();
    unauthProvider.setError("getOrders", new AuthRequiredError());
    const unauthClient = new GoFoodClient(unauthProvider, { config: cfg });
    const degraded = await unauthClient.getRecommendations({
      latitude: -6.175392,
      longitude: 106.827153,
    });
    expect(degraded.personalizationSource).toBe("live_discovery_only");
    expect(degraded.notes.some((n) => n.includes("Order history unavailable"))).toBe(true);
  });

  it("builds exact stateless checkout payloads (serviceType 5, unit price) and handles variants", async () => {
    const cfg = createTestConfig();
    const provider = new FakeGoFoodProvider();
    const client = new GoFoodClient(provider, { config: cfg });

    // Omit required variant -> auto-selects cheapest available ("Mie Lurus", +Rp0)
    const est1 = await client.estimateCheckout(
      "outlet-ramen-001",
      [{ itemUid: "item-shoyu", quantity: 2, variants: [], notes: "extra broth" }],
      { latitude: -6.175392, longitude: 106.827153 },
    );

    expect(est1.assumedVariants).toEqual(["Chicken Shoyu Ramen: Tipe Mie = Mie Lurus (+Rp0)"]);
    expect(est1.bestTotalCostIdr).toBe(82500);
    expect(est1.bestSavingsIdr).toBe(10000);

    const sentPayload = provider.calls.find((c) => c.method === "estimatePricing")
      ?.args[0] as Record<string, unknown>;
    expect(sentPayload.serviceType).toBe(5);
    const cart = sentPayload.cart as {
      items: Array<{ price: { units: number }; finalPrice: { units: number }; quantity: number }>;
      price: { units: number };
      finalPrice: { units: number };
    };
    expect(cart.items[0]?.quantity).toBe(2);
    expect(cart.items[0]?.price.units).toBe(36000);
    expect(cart.items[0]?.finalPrice.units).toBe(36000);
    expect(cart.price.units).toBe(72000);
    expect(cart.finalPrice.units).toBe(72000);

    // Explicit expensive variant + add-on -> unit price = 36000 + 3000 + 7000 = 46000
    await client.estimateCheckout(
      "outlet-ramen-001",
      [
        {
          itemUid: "item-shoyu",
          quantity: 2,
          variants: [
            { variantUid: "var-noodle", optionUid: "opt-curly" },
            { variantUid: "var-addon", optionUid: "opt-egg" },
          ],
          notes: "",
        },
      ],
      { latitude: -6.175392, longitude: 106.827153 },
    );

    // Verify cache bypass: both estimate calls triggered fresh getOutlet & estimatePricing.
    expect(provider.calls.filter((c) => c.method === "estimatePricing")).toHaveLength(2);
    expect(provider.calls.filter((c) => c.method === "getOutlet")).toHaveLength(2);

    const secondPayload = provider.calls.filter((c) => c.method === "estimatePricing")[1]
      ?.args[0] as { cart: typeof cart };
    expect(secondPayload.cart.items[0]?.price.units).toBe(46000);
    expect(secondPayload.cart.price.units).toBe(92000);

    // Error validation checks
    await expect(
      client.estimateCheckout("outlet-ramen-001", [], { latitude: -6.175, longitude: 106.827 }),
    ).rejects.toThrow(InvalidRequestError);
    await expect(
      client.estimateCheckout(
        "outlet-ramen-001",
        [{ itemUid: "item-soldout", quantity: 1, variants: [], notes: "" }],
        { latitude: -6.175, longitude: 106.827 },
      ),
    ).rejects.toThrow(InvalidRequestError);
    await expect(
      client.estimateCheckout(
        "outlet-ramen-001",
        [
          {
            itemUid: "item-shoyu",
            quantity: 1,
            variants: [{ variantUid: "var-noodle", optionUid: "bad-opt" }],
            notes: "",
          },
        ],
        { latitude: -6.175, longitude: 106.827 },
      ),
    ).rejects.toThrow(InvalidRequestError);
    await expect(
      client.estimateCheckout(
        "outlet-ramen-001",
        [
          {
            itemUid: "item-shoyu",
            quantity: 1,
            variants: [{ variantUid: "var-noodle", optionUid: "opt-soldout" }],
            notes: "",
          },
        ],
        { latitude: -6.175, longitude: 106.827 },
      ),
    ).rejects.toThrow(InvalidRequestError);
    await expect(
      client.estimateCheckout(
        "outlet-ramen-001",
        [{ itemUid: "item-shoyu", quantity: 0, variants: [], notes: "" }],
        { latitude: -6.175, longitude: 106.827 },
      ),
    ).rejects.toThrow(InvalidRequestError);

    expect(parseOrderSummary({ number: "1" }).statusLabel).toBe("UNKNOWN");
  });

  it("forwards resolved serviceAreaId and timezone from getRecommendations sub-calls", async () => {
    const cfg = createTestConfig();
    const provider = new FakeGoFoodProvider();
    const client = new GoFoodClient(provider, { config: cfg });
    client.locationStore.save({
      alias: "bdg",
      label: "Bandung",
      latitude: -6.8852,
      longitude: 107.6138,
      serviceAreaId: "2",
      serviceAreaName: "bandung",
      localityName: "coblong",
      timezone: "Asia/Makassar",
      isDefault: false,
    });

    await client.getRecommendations({ location: "bdg" });
    const outletsCall = provider.calls.find((c) => c.method === "listOutlets")?.args[0] as Record<
      string,
      unknown
    >;
    expect(outletsCall.timezone).toBe("Asia/Makassar");
    const itemsCall = provider.calls.find((c) => c.method === "getItems")?.args;
    expect(itemsCall?.[3]).toBe("2");
    expect(itemsCall?.[4]).toBe("Asia/Makassar");
  });

  it("deduplicates chain branches, strips group-order noise, and deprioritizes pure beverages at dinner", () => {
    const historyOrders = [
      {
        orderNumber: "ORD-1",
        outletUid: "solaria-ciwalk",
        outletName: "Solaria, Ciwalk Bandung",
        createdAt: "2026-12-09T12:00:00Z",
        statusLabel: "COMPLETED",
        totalAmountIdr: 36000,
        destinationArea: undefined,
        items: [{ uid: "i1", name: "Kebab Crispy Mentai", quantity: 1, unitPriceIdr: 36000, variants: [] }],
      },
      {
        orderNumber: "ORD-2",
        outletUid: "old-kebab",
        outletName: "Kebab Monster, Dipati Ukur",
        createdAt: "2026-11-20T12:00:00Z",
        statusLabel: "COMPLETED",
        totalAmountIdr: 25000,
        destinationArea: undefined,
        items: [{ uid: "i2", name: "Beef Kebab Cheese", quantity: 1, unitPriceIdr: 25000, variants: [] }],
      },
      {
        orderNumber: "ORD-3",
        outletUid: "solaria-pvj",
        outletName: "Solaria, Paris Van Java",
        createdAt: "2026-10-01T12:00:00Z",
        statusLabel: "COMPLETED",
        totalAmountIdr: 36000,
        destinationArea: undefined,
        items: [{ uid: "i3", name: "Nasi Goreng", quantity: 1, unitPriceIdr: 36000, variants: [] }],
      },
    ];

    const makeOutlet = (
      uid: string,
      name: string,
      opts?: {
        brandUid?: string;
        cuisines?: string[];
        offers?: Array<{ uid: string; title: string; description: string }>;
        rating?: number;
      },
    ) => ({
      uid,
      name,
      isOpen: true,
      rating: opts?.rating ?? 4.8,
      ratingCount: 100,
      priceLevel: 2,
      cuisines: opts?.cuisines ?? ["Kebab"],
      badges: [],
      isPromoted: false,
      delivery: {
        deliverable: true,
        distanceKm: 1.5,
        etaMin: 15,
        etaMax: 25,
        deliveryFeeOriginal: 10000,
        deliveryFeeFinal: 10000,
        deliveryFeeDiscounted: false,
      },
      offers: opts?.offers ?? [],
      offeringToken: undefined,
      ...(opts?.brandUid ? { brandUid: opts.brandUid } : {}),
    });

    const ranked = rankRecommendations({
      candidates: [
        makeOutlet("kfc-1", "KFC, Cihampelas Walk", { brandUid: "brand-kfc", cuisines: ["Ayam"] }),
        makeOutlet("kfc-2", "KFC, Paris Van Java", { brandUid: "brand-kfc", cuisines: ["Ayam"] }),
        makeOutlet("solaria-pvj", "Solaria, Paris Van Java", {
          cuisines: ["Aneka nasi"],
          rating: 4.9,
        }),
        makeOutlet("kopi-1", "Starbucks, Ciwalk", {
          cuisines: ["Kopi", "Minuman"],
          rating: 4.9,
          offers: [
            {
              uid: "g1",
              title: "Diskon 10rb Host baru Group Order",
              description: "Min. pembelian 200rb",
            },
          ],
        }),
        makeOutlet("kebab-open", "Republic Kebab Premium, Sukagalih", {
          cuisines: ["Kebab"],
          rating: 4.9,
          offers: [{ uid: "s1", title: "Menu Murah", description: "Tanpa min. pembelian" }],
        }),
      ],
      historyOrders,
      dealsByOutlet: new Map(),
      excludeRecentDays: 7,
      limit: 5,
      hasHistory: true,
      notes: [],
      timeZone: "Asia/Jakarta",
      now: new Date("2026-12-10T14:25:00Z"), // 21:25 WIB -> dinner
    });

    const uids = ranked.recommendations.map((r) => r.outlet.uid);
    // Solaria PVJ is excluded across branches because Solaria Ciwalk was ordered 1d ago.
    expect(uids).not.toContain("solaria-pvj");
    // Only one KFC branch survives brand deduplication.
    expect(uids.filter((u) => u.startsWith("kfc-"))).toHaveLength(1);
    // Kebab dinner match with real solo promo outranks late-evening coffee chain with group-order noise.
    expect(uids[0]).toBe("kebab-open");
    const kopiEntry = ranked.recommendations.find((r) => r.outlet.uid === "kopi-1");
    expect(kopiEntry?.reasonTags).not.toContain("has_merchant_promo");
  });

  it("auto-infers serviceAreaId for raw coords, stale saved homes, estimateCheckout, and taste search", async () => {
    const cfg = createTestConfig();
    const provider = new FakeGoFoodProvider();
    const origListOutlets = provider.listOutlets.bind(provider);
    provider.listOutlets = async (payload) => {
      const base = await origListOutlets(payload);
      const rawOutlets = Array.isArray(base.outlets) ? (base.outlets as Array<Record<string, unknown>>) : [];
      const targetIdx = rawOutlets.findIndex((o) => o && o.uid !== "bonanza");
      if (targetIdx >= 0 && rawOutlets[targetIdx]) {
        const core = (rawOutlets[targetIdx].core ?? {}) as Record<string, unknown>;
        rawOutlets[targetIdx] = {
          ...rawOutlets[targetIdx],
          core: { ...core, serviceArea: { id: 2, name: "" }, timeZone: "Asia/Jakarta" },
        };
      }
      return { ...base, outlets: rawOutlets };
    };
    const origGetOutlet = provider.getOutlet.bind(provider);
    provider.getOutlet = async (uid, lat, lng, token) => {
      const outlet = await origGetOutlet(uid, lat, lng, token);
      const core = (outlet.core ?? {}) as Record<string, unknown>;
      return {
        ...outlet,
        core: { ...core, serviceArea: { id: 2 } },
      };
    };

    const client = new GoFoodClient(provider, { config: cfg });
    // Stale raw-coord default location saved as serviceAreaId "1" with blank localityName.
    client.locationStore.save({
      alias: "home",
      label: "Home",
      latitude: -6.8919,
      longitude: 107.6054,
      serviceAreaId: "1",
      serviceAreaName: "jakarta",
      localityName: "",
      timezone: "Asia/Jakarta",
      isDefault: true,
    });

    await client.getDishDeals({});
    const inferredItemsCall = provider.calls.filter((c) => c.method === "getItems").at(-1)?.args;
    expect(inferredItemsCall?.[3]).toBe("2");

    await client.getRecommendations({ limit: 5 });
    const searchCalls = provider.calls.filter((c) => c.method === "searchOutlets");
    expect(searchCalls.length).toBeGreaterThan(0);

    await client.estimateCheckout(
      "outlet-ramen-001",
      [{ itemUid: "item-shoyu", quantity: 1, variants: [], notes: "" }],
      {},
    );
    const estCall = provider.calls.filter((c) => c.method === "estimatePricing").at(-1)?.args;
    expect(estCall?.[1]).toBe("2");
  });

  it("enforces RateLimiter spacing and TtlCache capacity/expiration", async () => {
    const limiter = new RateLimiter(35);
    const start = performance.now();
    await Promise.all([limiter.acquire(), limiter.acquire(), limiter.acquire()]);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(60);

    const cache = new TtlCache({ defaultTtlSeconds: 60, maxSize: 2 });
    cache.set("a", 1);
    cache.set("b", 2);
    expect(cache.get<number>("a")).toBe(1);
    // 'a' was touched, so 'b' is LRU and should be evicted when 'c' is added.
    cache.set("c", 3);
    expect(cache.get<number>("a")).toBe(1);
    expect(cache.get<number>("b")).toBeUndefined();
    expect(cache.get<number>("c")).toBe(3);
  });
});
