import type {
  DishDeal,
  MealPeriod,
  MealTimeHabit,
  OfferPreview,
  OrderSummary,
  OutletSummary,
  RecommendationItem,
  RecommendationResult,
  RecommendationTasteContext,
  RestaurantFrequency,
  TasteProfile,
} from "../types.js";

const STOPWORDS = new Set([
  "add",
  "and",
  "atau",
  "dan",
  "dengan",
  "extra",
  "for",
  "free",
  "hemat",
  "level",
  "minum",
  "nasi",
  "no",
  "of",
  "on",
  "or",
  "paket",
  "pc",
  "pcs",
  "plus",
  "promo",
  "putih",
  "sambal",
  "special",
  "spesial",
  "tanpa",
  "the",
  "with",
]);

const MEAL_PERIOD_ORDER: readonly MealPeriod[] = [
  "breakfast",
  "lunch",
  "afternoon",
  "dinner",
  "late_night",
] as const;

const SEVEN_DAYS_MS = 7 * 86_400_000;
const DAY_MS = 86_400_000;
const GROUP_ORDER_PROMO_RE = /group\s*order|host\s*baru/i;
const BEVERAGE_CUISINE_RE = /kopi|coffee|minuman|beverage|tea|teh|boba|juice|jus/i;

/** Extract a normalized brand prefix by stripping parenthetical tags and branch suffixes. */
export function normalizeBrandName(name: string): string {
  const branchBase = name.split(",")[0] ?? name;
  return branchBase
    .replace(/\([^)]*\)/g, " ")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function isActionableSoloPromo(offer: OfferPreview): boolean {
  const text = `${offer.title} ${offer.description}`;
  return !GROUP_ORDER_PROMO_RE.test(text);
}

function isPureBeverageOutlet(cuisines: string[]): boolean {
  return cuisines.length > 0 && cuisines.every((c) => BEVERAGE_CUISINE_RE.test(c));
}

/** Classify a timestamp into a meal period in the given IANA timezone. */
export function getMealPeriodForDate(date: Date, timeZone = "Asia/Jakarta"): MealPeriod {
  let hourStr: string;
  try {
    hourStr = new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      hour12: false,
      timeZone,
    }).format(date);
  } catch {
    hourStr = new Intl.DateTimeFormat("en-US", {
      hour: "numeric",
      hour12: false,
      timeZone: "Asia/Jakarta",
    }).format(date);
  }
  const parsed = Number.parseInt(hourStr, 10);
  const hour = Number.isFinite(parsed) ? parsed % 24 : 12;
  if (hour >= 5 && hour <= 10) return "breakfast";
  if (hour >= 11 && hour <= 14) return "lunch";
  if (hour >= 15 && hour <= 17) return "afternoon";
  if (hour >= 18 && hour <= 21) return "dinner";
  return "late_night";
}

function computeMedian(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return Math.round(sorted[mid] ?? 0);
  }
  const low = sorted[mid - 1] ?? 0;
  const high = sorted[mid] ?? 0;
  return Math.round((low + high) / 2);
}

interface OutletBucket {
  outletUid: string;
  outletName: string;
  orderCount: number;
  lastOrderedMs: number | undefined;
  lastOrderedAt: string | undefined;
  spends: number[];
  itemCounts: Map<string, number>;
}

interface PeriodBucket {
  orderCount: number;
  spends: number[];
  keywordCounts: Map<string, number>;
  restaurantCounts: Map<string, number>;
}

function extractDishKeywords(dishName: string): string[] {
  return (dishName.toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !STOPWORDS.has(w));
}

function topKeysByCount(counts: Map<string, number>, limit: number): string[] {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([key]) => key);
}

/** Synthesize favorite restaurants, spend statistics, meal-time habits, and recent meals from order history. */
export function buildTasteProfile(
  orders: OrderSummary[],
  now = new Date(),
  timeZone = "Asia/Jakarta",
): TasteProfile {
  const nonCancelled = orders.filter((o) => o.statusLabel !== "CANCELLED");
  const active = nonCancelled.length > 0 ? nonCancelled : orders;
  const fetchedAt = now.toISOString();
  const currentMealPeriod = getMealPeriodForDate(now, timeZone);

  if (active.length === 0) {
    return {
      ordersAnalyzed: 0,
      currentMealPeriod,
      avgOrderIdr: 0,
      medianOrderIdr: 0,
      minOrderIdr: 0,
      maxOrderIdr: 0,
      topRestaurants: [],
      recentItems7d: [],
      recentOutlets7d: [],
      topKeywords: [],
      mealTimeHabits: [],
      fetchedAt,
    };
  }

  const amounts = active.map((o) => o.totalAmountIdr).filter((amt) => amt > 0);
  const avgOrderIdr =
    amounts.length > 0 ? Math.round(amounts.reduce((a, b) => a + b, 0) / amounts.length) : 0;
  const medianOrderIdr = computeMedian(amounts);
  const minOrderIdr = amounts.length > 0 ? Math.min(...amounts) : 0;
  const maxOrderIdr = amounts.length > 0 ? Math.max(...amounts) : 0;

  const nowMs = now.getTime();
  const buckets = new Map<string, OutletBucket>();
  const periodBuckets = new Map<MealPeriod, PeriodBucket>();
  const recentItems7d: string[] = [];
  const recentOutlets7d: string[] = [];
  const keywordCounts = new Map<string, number>();

  for (const order of active) {
    const key = order.outletUid || order.outletName;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        outletUid: order.outletUid,
        outletName: order.outletName,
        orderCount: 0,
        lastOrderedMs: undefined,
        lastOrderedAt: undefined,
        spends: [],
        itemCounts: new Map(),
      };
      buckets.set(key, bucket);
    }

    bucket.orderCount += 1;
    if (order.totalAmountIdr > 0) {
      bucket.spends.push(order.totalAmountIdr);
    }

    const orderMs = order.createdAt ? Date.parse(order.createdAt) : Number.NaN;
    const validMs = Number.isFinite(orderMs);
    if (validMs && (bucket.lastOrderedMs === undefined || orderMs > bucket.lastOrderedMs)) {
      bucket.lastOrderedMs = orderMs;
      bucket.lastOrderedAt = order.createdAt;
    }

    let periodBucket: PeriodBucket | undefined;
    if (validMs) {
      const period = getMealPeriodForDate(new Date(orderMs), timeZone);
      periodBucket = periodBuckets.get(period);
      if (!periodBucket) {
        periodBucket = {
          orderCount: 0,
          spends: [],
          keywordCounts: new Map(),
          restaurantCounts: new Map(),
        };
        periodBuckets.set(period, periodBucket);
      }
      periodBucket.orderCount += 1;
      if (order.totalAmountIdr > 0) {
        periodBucket.spends.push(order.totalAmountIdr);
      }
      if (order.outletName) {
        periodBucket.restaurantCounts.set(
          order.outletName,
          (periodBucket.restaurantCounts.get(order.outletName) ?? 0) + 1,
        );
      }
    }

    const isRecent7d = validMs && nowMs - orderMs <= SEVEN_DAYS_MS;
    if (isRecent7d && order.outletName && !recentOutlets7d.includes(order.outletName)) {
      recentOutlets7d.push(order.outletName);
    }

    for (const item of order.items) {
      if (!item.name) continue;
      const qty = Math.max(1, item.quantity);
      bucket.itemCounts.set(item.name, (bucket.itemCounts.get(item.name) ?? 0) + qty);
      if (isRecent7d && !recentItems7d.includes(item.name)) {
        recentItems7d.push(item.name);
      }
      for (const word of extractDishKeywords(item.name)) {
        keywordCounts.set(word, (keywordCounts.get(word) ?? 0) + 1);
        if (periodBucket) {
          periodBucket.keywordCounts.set(word, (periodBucket.keywordCounts.get(word) ?? 0) + 1);
        }
      }
    }
  }

  const topRestaurants: RestaurantFrequency[] = [...buckets.values()]
    .sort((a, b) => {
      if (a.orderCount !== b.orderCount) return b.orderCount - a.orderCount;
      return (b.lastOrderedMs ?? 0) - (a.lastOrderedMs ?? 0);
    })
    .slice(0, 10)
    .map((b) => {
      const avgSpendIdr =
        b.spends.length > 0
          ? Math.round(b.spends.reduce((sum, x) => sum + x, 0) / b.spends.length)
          : 0;
      const favoriteItems = [...b.itemCounts.entries()]
        .sort((x, y) => y[1] - x[1])
        .slice(0, 5)
        .map(([name]) => name);

      return {
        outletUid: b.outletUid,
        outletName: b.outletName,
        orderCount: b.orderCount,
        lastOrderedAt: b.lastOrderedAt,
        avgSpendIdr,
        favoriteItems,
      };
    });

  const mealTimeHabits: MealTimeHabit[] = [];
  for (const period of MEAL_PERIOD_ORDER) {
    const pb = periodBuckets.get(period);
    if (!pb || pb.orderCount <= 0) continue;
    const avgSpendIdr =
      pb.spends.length > 0
        ? Math.round(pb.spends.reduce((sum, x) => sum + x, 0) / pb.spends.length)
        : 0;
    mealTimeHabits.push({
      period,
      orderCount: pb.orderCount,
      avgSpendIdr,
      topKeywords: topKeysByCount(pb.keywordCounts, 6),
      topRestaurants: topKeysByCount(pb.restaurantCounts, 3),
    });
  }

  return {
    ordersAnalyzed: active.length,
    currentMealPeriod,
    avgOrderIdr,
    medianOrderIdr,
    minOrderIdr,
    maxOrderIdr,
    topRestaurants,
    recentItems7d: recentItems7d.slice(0, 15),
    recentOutlets7d: recentOutlets7d.slice(0, 10),
    topKeywords: topKeysByCount(keywordCounts, 12),
    mealTimeHabits,
    fetchedAt,
  };
}

/**
 * Score and annotate live discovery candidates with order history, meal-time habits,
 * taste keywords (even in a new city), budget fit, ratings, and matching dish deals.
 */
export function rankRecommendations(params: {
  candidates: OutletSummary[];
  historyOrders: OrderSummary[];
  dealsByOutlet: Map<string, DishDeal[]>;
  excludeRecentDays?: number;
  limit: number;
  hasHistory: boolean;
  notes: string[];
  timeZone?: string;
  budgetIdr?: number;
  now?: Date;
}): RecommendationResult {
  const now = params.now ?? new Date();
  const nowMs = now.getTime();
  const currentMealPeriod = getMealPeriodForDate(now, params.timeZone);

  const profile = params.hasHistory
    ? buildTasteProfile(params.historyOrders, now, params.timeZone)
    : undefined;
  const tasteKeywords = profile ? profile.topKeywords.slice(0, 8) : [];
  const currentPeriodKeywords =
    profile?.mealTimeHabits.find((h) => h.period === currentMealPeriod)?.topKeywords.slice(0, 6) ??
    [];

  const orderCounts = new Map<string, number>();
  const lastOrderMsMap = new Map<string, number>();
  const brandOrderCounts = new Map<string, number>();
  const brandLastOrderMsMap = new Map<string, number>();
  for (const order of params.historyOrders) {
    if (order.statusLabel === "CANCELLED" || !order.outletUid) continue;
    orderCounts.set(order.outletUid, (orderCounts.get(order.outletUid) ?? 0) + 1);
    const brand = normalizeBrandName(order.outletName);
    if (brand) {
      brandOrderCounts.set(brand, (brandOrderCounts.get(brand) ?? 0) + 1);
    }
    const ms = order.createdAt ? Date.parse(order.createdAt) : Number.NaN;
    if (Number.isFinite(ms)) {
      const prev = lastOrderMsMap.get(order.outletUid);
      if (prev === undefined || ms > prev) {
        lastOrderMsMap.set(order.outletUid, ms);
      }
      if (brand) {
        const prevBrand = brandLastOrderMsMap.get(brand);
        if (prevBrand === undefined || ms > prevBrand) {
          brandLastOrderMsMap.set(brand, ms);
        }
      }
    }
  }

  const seenUids = new Set<string>();
  const scored: Array<{ score: number; item: RecommendationItem }> = [];

  for (const outlet of params.candidates) {
    if (seenUids.has(outlet.uid)) continue;
    seenUids.add(outlet.uid);

    const brandName = normalizeBrandName(outlet.name);
    const outletCount = orderCounts.get(outlet.uid) ?? 0;
    const brandCount = brandName ? (brandOrderCounts.get(brandName) ?? 0) : 0;
    const count = outletCount > 0 ? outletCount : brandCount;
    const outletLastMs = lastOrderMsMap.get(outlet.uid);
    const brandLastMs = brandName ? brandLastOrderMsMap.get(brandName) : undefined;
    const lastMs =
      outletLastMs !== undefined && brandLastMs !== undefined
        ? Math.max(outletLastMs, brandLastMs)
        : (outletLastMs ?? brandLastMs);
    const daysSinceLastOrder =
      lastMs !== undefined ? Math.max(0, Math.floor((nowMs - lastMs) / DAY_MS)) : undefined;

    if (
      params.excludeRecentDays !== undefined &&
      daysSinceLastOrder !== undefined &&
      daysSinceLastOrder <= params.excludeRecentDays
    ) {
      continue;
    }

    const matchingDeals = (params.dealsByOutlet.get(outlet.uid) ?? []).slice(0, 3);
    const reasonTags: string[] = [];
    let score = 0;

    if (outlet.isOpen && outlet.delivery.deliverable) {
      score += 100;
    } else if (outlet.isOpen) {
      score += 40;
    }

    if (outlet.isPromoted) {
      score -= 10;
      reasonTags.push("promoted_listing");
    }

    if (count > 0) {
      score += Math.min(35, count * 10);
      reasonTags.push(`ordered_${count}x_before`);
    }
    if (daysSinceLastOrder !== undefined) {
      reasonTags.push(`ordered_${daysSinceLastOrder}d_ago`);
      if (daysSinceLastOrder >= 14) {
        score += 8;
      }
    }

    if (profile) {
      const haystack = [
        outlet.name,
        ...outlet.cuisines,
        ...matchingDeals.map((d) => d.name),
      ]
        .join(" ")
        .toLowerCase();

      const matchedTaste = tasteKeywords.filter((kw) => haystack.includes(kw));
      if (matchedTaste.length > 0) {
        score += matchedTaste.length > 1 ? 18 : 12;
        for (const kw of matchedTaste.slice(0, 2)) {
          reasonTags.push(`matches_taste:${kw}`);
        }
      }

      if (currentPeriodKeywords.some((kw) => haystack.includes(kw))) {
        score += 10;
        reasonTags.push(`matches_${currentMealPeriod}_habit`);
      }
    }

    const effectiveBudget =
      params.budgetIdr ??
      (profile && profile.medianOrderIdr > 0 ? profile.medianOrderIdr : undefined);
    if (effectiveBudget !== undefined) {
      if (matchingDeals.some((d) => d.finalPriceIdr <= effectiveBudget)) {
        score += 8;
        reasonTags.push("under_budget_deal");
      } else if (
        outlet.priceLevel !== undefined &&
        outlet.priceLevel <= 2 &&
        effectiveBudget <= 50_000
      ) {
        score += 5;
        reasonTags.push("budget_friendly");
      }
    }

    if (matchingDeals.length > 0) {
      score += 18;
      reasonTags.push("has_dish_deals");
    }
    if (outlet.offers.some(isActionableSoloPromo)) {
      score += 8;
      reasonTags.push("has_merchant_promo");
    }
    if (
      profile &&
      (currentMealPeriod === "dinner" || currentMealPeriod === "late_night") &&
      isPureBeverageOutlet(outlet.cuisines) &&
      !tasteKeywords.some((kw) => /kopi|coffee|tea|teh|boba|minuman/.test(kw))
    ) {
      score -= 8;
    }
    if (outlet.rating !== undefined) {
      score += outlet.rating * 3;
      if (outlet.rating >= 4.7) {
        reasonTags.push("top_rated");
      }
    }
    if (outlet.delivery.distanceKm !== undefined) {
      score -= Math.min(10, outlet.delivery.distanceKm);
    }

    scored.push({
      score,
      item: {
        outlet,
        reasonTags,
        orderedBeforeCount: count,
        daysSinceLastOrder,
        matchingDeals,
      },
    });
  }

  scored.sort((a, b) => b.score - a.score);
  const limit = Math.max(1, params.limit);
  const seenBrandUids = new Set<string>();
  const seenBrandNames = new Set<string>();
  const selected: RecommendationItem[] = [];

  for (const entry of scored) {
    const brandUid = entry.item.outlet.brandUid?.trim() ?? "";
    const brandName = normalizeBrandName(entry.item.outlet.name);
    if (brandUid && seenBrandUids.has(brandUid)) continue;
    if (brandName && seenBrandNames.has(brandName)) continue;

    if (brandUid) seenBrandUids.add(brandUid);
    if (brandName) seenBrandNames.add(brandName);
    selected.push(entry.item);
    if (selected.length >= limit) break;
  }

  const tasteContext: RecommendationTasteContext = profile
    ? {
        currentMealPeriod,
        ...(profile.medianOrderIdr > 0 ? { medianOrderIdr: profile.medianOrderIdr } : {}),
        ...(tasteKeywords.length > 0 ? { topKeywords: tasteKeywords } : {}),
        ...(currentPeriodKeywords.length > 0 ? { currentPeriodKeywords } : {}),
        ...(profile.recentOutlets7d.length > 0 ? { recentOutlets7d: profile.recentOutlets7d } : {}),
      }
    : { currentMealPeriod };

  return {
    recommendations: selected,
    personalizationSource: params.hasHistory
      ? "order_history+live_discovery"
      : "live_discovery_only",
    tasteContext,
    notes: [
      ...params.notes,
      "Recommendations combine user order history and meal-time habits with live nearby discovery and deals from gofood.co.id.",
    ],
    fetchedAt: now.toISOString(),
  };
}
