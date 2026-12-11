import { redactPaymentMethods, sanitizeOrderLocation, stripHtml } from "./sanitize.js";
import type {
  Coordinates,
  CuisineCategory,
  CustomerReview,
  DeliveryOptionEstimate,
  DeliverySummary,
  DiscountApplied,
  DishDeal,
  MenuItem,
  Money,
  OfferPreview,
  OrderItemSummary,
  OrderSummary,
  OutletReviewsResult,
  OutletSummary,
  ResolvedLocation,
  RestaurantMenu,
  ReviewHighlight,
  VariantGroup,
  VariantOption,
} from "./types.js";

const ORDER_STATE_LABELS: Record<number, string> = {
  1: "CREATED",
  2: "CONFIRMED",
  3: "PREPARING",
  4: "COMPLETED",
  5: "CANCELLED",
  6: "ON_THE_WAY",
  100: "CANCELLED",
  101: "CANCELLED",
  105: "COMPLETED",
};

const DELIVERY_OPTION_LABELS: Record<number, string> = {
  0: "UNSPECIFIED",
  1: "REGULAR",
  2: "ECONOMICAL",
  4: "PRIORITY_OR_REGULAR",
  5: "ECONOMICAL",
};

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asOptionalNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function asInt(value: unknown, fallback = 0): number {
  const num = asOptionalNumber(value);
  return num !== undefined ? Math.trunc(num) : fallback;
}

function parsePositiveInt(value: unknown): number | undefined {
  const num = asOptionalNumber(value);
  if (num === undefined) return undefined;
  const intVal = Math.trunc(num);
  return intVal > 0 ? intVal : undefined;
}

function asBoolean(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

export function parseMoney(raw: unknown): Money {
  const obj = asRecord(raw);
  if (!obj) return { currencyCode: "IDR", units: 0 };
  return {
    currencyCode: asString(obj.currencyCode, "IDR") || "IDR",
    units: asInt(obj.units, 0),
  };
}

export function moneyToWire(units: number, currencyCode = "IDR"): Record<string, unknown> {
  return { currencyCode, units: Math.trunc(units), nanos: 0 };
}

export function parseResolvedLocation(raw: unknown): ResolvedLocation {
  const obj = asRecord(raw) ?? {};
  return {
    name: asString(obj.name),
    address: asString(obj.address),
    latitude: asOptionalNumber(obj.latitude) ?? 0,
    longitude: asOptionalNumber(obj.longitude) ?? 0,
    serviceAreaId: String(obj.service_area_id ?? "1"),
    serviceAreaName: asString(obj.service_area_name, "jakarta") || "jakarta",
    localityName: asString(obj.locality_name),
    timezone: asString(obj.timezone, "Asia/Jakarta") || "Asia/Jakarta",
    isServiceable: asBoolean(obj.is_serviceable, true),
  };
}

export function parseCuisineCategory(raw: unknown): CuisineCategory {
  const obj = asRecord(raw) ?? {};
  const copy = asRecord(obj.copywriting);
  const id = asString(obj.id);
  return {
    id,
    code: asString(obj.code),
    nameEn: asString(copy?.en, id),
    nameId: asString(copy?.id, id),
  };
}

function parseOfferPreview(raw: unknown): OfferPreview | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const title = stripHtml(asString(obj.title));
  if (!title) return undefined;
  return {
    uid: asString(obj.uid),
    title,
    description: stripHtml(asString(obj.description)),
  };
}

export function parseDeliverySummary(raw: unknown): DeliverySummary {
  const obj = asRecord(raw);
  if (!obj) {
    return {
      deliverable: false,
      distanceKm: undefined,
      etaMin: undefined,
      etaMax: undefined,
      deliveryFeeOriginal: undefined,
      deliveryFeeFinal: undefined,
      deliveryFeeDiscounted: false,
    };
  }

  const etaRange = asRecord(obj.etaRange);
  let etaMin = asOptionalNumber(etaRange?.min);
  let etaMax = asOptionalNumber(etaRange?.max);
  if (etaMin === undefined) {
    const secs = asOptionalNumber(asRecord(obj.eta)?.seconds);
    if (secs !== undefined && secs > 0) {
      etaMin = Math.round(secs / 60);
      etaMax = etaMin;
    }
  }

  const feeObj = asRecord(obj.deliveryFee);
  let feeOrig = asOptionalNumber(feeObj?.deliveryFeeOriginal);
  let feeFinal = asOptionalNumber(feeObj?.deliveryFeeFinal);
  if (feeOrig === undefined) {
    const fallbackFee = asOptionalNumber(obj.handlingAndDeliveryFee);
    if (fallbackFee !== undefined && fallbackFee > 0) {
      feeOrig = fallbackFee;
      feeFinal = fallbackFee;
    }
  }

  const rawDist = asOptionalNumber(obj.distanceKm);
  return {
    deliverable: asBoolean(obj.deliverable, true),
    distanceKm: rawDist !== undefined ? Math.round(rawDist * 100) / 100 : undefined,
    etaMin: etaMin !== undefined ? Math.trunc(etaMin) : undefined,
    etaMax: etaMax !== undefined ? Math.trunc(etaMax) : undefined,
    deliveryFeeOriginal: feeOrig !== undefined ? Math.trunc(feeOrig) : undefined,
    deliveryFeeFinal: feeFinal !== undefined ? Math.trunc(feeFinal) : undefined,
    deliveryFeeDiscounted: asBoolean(feeObj?.deliveryFeeHighlighted, false),
  };
}

function extractBadges(rawBadges: unknown): string[] {
  const badges: string[] = [];
  for (const badge of asArray(rawBadges)) {
    if (typeof badge === "string" && badge.trim()) {
      badges.push(badge.trim());
    } else {
      const obj = asRecord(badge);
      const label = asString(obj?.title) || asString(obj?.name) || asString(obj?.type);
      if (label.trim()) badges.push(label.trim());
    }
  }
  return badges;
}

function parseOffers(obj: JsonRecord): OfferPreview[] {
  const rawOffers =
    asArray(obj.offerPreviews).length > 0 ? asArray(obj.offerPreviews) : asArray(obj.offers);
  return rawOffers.map(parseOfferPreview).filter((o): o is OfferPreview => o !== undefined);
}

export function parseOutletSummary(raw: unknown): OutletSummary | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const uid = asString(obj.uid);
  const core = asRecord(obj.core);
  // GoFood injects a synthetic `bonanza` sentinel entry on some catalog endpoints.
  if (!uid || uid === "bonanza" || !core) return undefined;

  const ratings = asRecord(obj.ratings);
  const cuisines = asArray(core.tags)
    .map((tag) => asString(asRecord(tag)?.displayName))
    .filter(Boolean);
  const badges = extractBadges(core.badges);
  const isPromoted = Boolean(
    obj.isPromoted ||
      obj.isAd ||
      obj.adInfo ||
      badges.some((b) =>
        ["ad", "iklan", "sponsored", "promoted"].some((kw) => b.toLowerCase().includes(kw)),
      ),
  );

  const offers = parseOffers(obj);
  const token = asString(obj.offeringToken);
  const brandUid = asString(core.brandUid).trim() || asString(asRecord(core.brand)?.uid).trim();
  const serviceAreaNum = parsePositiveInt(asRecord(core.serviceArea)?.id);
  const serviceAreaId = serviceAreaNum !== undefined ? String(serviceAreaNum) : undefined;

  return {
    uid,
    name: asString(core.displayName),
    isOpen: asInt(core.status, 1) === 1,
    rating: asOptionalNumber(ratings?.average),
    ratingCount: parsePositiveInt(ratings?.total),
    priceLevel: obj.priceLevel !== undefined ? asInt(obj.priceLevel) : undefined,
    cuisines,
    badges,
    isPromoted,
    delivery: parseDeliverySummary(obj.delivery),
    offers,
    offeringToken: token || undefined,
    ...(brandUid ? { brandUid } : {}),
    ...(serviceAreaId ? { serviceAreaId } : {}),
  };
}

export function parseVariantOption(raw: unknown): VariantOption {
  const obj = asRecord(raw) ?? {};
  return {
    uid: asString(obj.uid),
    name: asString(obj.displayName),
    priceIdr: parseMoney(obj.price).units,
    available: asInt(obj.status, 1) === 1,
  };
}

export function parseVariantGroup(raw: unknown): VariantGroup {
  const obj = asRecord(raw) ?? {};
  const rules = asRecord(obj.rules);
  const sel = asRecord(rules?.selection);
  const minSelection = asInt(sel?.minQuantity, 0);
  const maxSelection = asInt(sel?.maxQuantity, 1);
  const required = asBoolean(sel?.required, false) || minSelection > 0;
  return {
    uid: asString(obj.uid),
    name: asString(obj.displayName),
    required,
    minSelection,
    maxSelection,
    options: asArray(obj.options).filter((o) => asRecord(o) !== undefined).map(parseVariantOption),
  };
}

/** Pick the cheapest available options required by a variant group. */
export function selectCheapestOptions(group: VariantGroup): VariantOption[] {
  if (!group.required && group.minSelection <= 0) return [];
  const needed = group.required ? Math.max(1, group.minSelection) : group.minSelection;
  const available = group.options.filter((o) => o.available);
  const pool = available.length > 0 ? available : group.options;
  if (pool.length === 0) return [];
  return [...pool].sort((a, b) => a.priceIdr - b.priceIdr).slice(0, needed);
}

/** Return item base price plus the cheapest available selections for required variant groups. */
export function computeMinEffectivePrice(basePriceIdr: number, variants: VariantGroup[]): number {
  let extra = 0;
  for (const group of variants) {
    for (const opt of selectCheapestOptions(group)) {
      extra += opt.priceIdr;
    }
  }
  return basePriceIdr + extra;
}

export function parseMenuItem(raw: unknown, sectionName = ""): MenuItem {
  const obj = asRecord(raw) ?? {};
  const baseMoney = parseMoney(obj.price);
  const sellingRaw = asRecord(obj.sellingPrice) ?? asRecord(obj.discountedPrice);
  const hasSellingUnits = sellingRaw !== undefined && asOptionalNumber(sellingRaw.units) !== undefined;
  const sellingMoney = hasSellingUnits ? parseMoney(sellingRaw) : undefined;
  const applySelling =
    sellingMoney !== undefined && (sellingMoney.units > 0 || baseMoney.units === 0);
  const priceIdr = applySelling ? sellingMoney.units : baseMoney.units;
  const originalPriceIdr =
    applySelling && baseMoney.units > sellingMoney.units ? baseMoney.units : undefined;
  const variants = asArray(obj.variants)
    .filter((v) => asRecord(v) !== undefined)
    .map(parseVariantGroup);

  return {
    uid: asString(obj.uid),
    name: asString(obj.displayName),
    description: stripHtml(asString(obj.description)),
    section: sectionName,
    priceIdr,
    originalPriceIdr,
    minEffectivePriceIdr: computeMinEffectivePrice(priceIdr, variants),
    available: asInt(obj.status, 1) === 1,
    isLiked: asBoolean(obj.isLiked, false),
    orderCount: obj.orderCount !== undefined ? asInt(obj.orderCount) : undefined,
    variants,
  };
}

export function indexCatalogItems(rawOutlet: unknown): {
  rawMap: Map<string, JsonRecord>;
  parsedMap: Map<string, MenuItem>;
} {
  const rawMap = new Map<string, JsonRecord>();
  const parsedMap = new Map<string, MenuItem>();

  const outlet = asRecord(rawOutlet);
  const catalog = asRecord(outlet?.catalog);
  for (const secVal of asArray(catalog?.sections)) {
    const sec = asRecord(secVal);
    if (!sec) continue;
    const secName = asString(sec.displayName);
    for (const itemVal of asArray(sec.items)) {
      const item = asRecord(itemVal);
      if (!item) continue;
      const uid = asString(item.uid);
      if (!uid) continue;
      rawMap.set(uid, item);
      parsedMap.set(uid, parseMenuItem(item, secName));
    }
  }
  return { rawMap, parsedMap };
}

export function parseReviewHighlights(raw: unknown): ReviewHighlight[] {
  const highlights: ReviewHighlight[] = [];
  for (const entry of asArray(raw)) {
    const obj = asRecord(entry);
    if (!obj) continue;
    const label = stripHtml(asString(obj.description));
    if (!label) continue;
    const countText = stripHtml(asString(obj.countText));
    highlights.push({ label, countText });
  }
  return highlights;
}

/**
 * Parse customer reviews from `/api/outlets/{uid}/reviews-overview`.
 * Strips all reviewer `author` PII fields (`fullName`, `initialName`, `avatarUrl`, `userSince`).
 */
export function parseOutletReviews(
  restaurantUid: string,
  raw: unknown,
  options: { limit: number; fetchedAt: string },
): OutletReviewsResult {
  const obj = asRecord(raw) ?? {};
  const reviews: CustomerReview[] = [];

  for (const entry of asArray(obj.highlightedReviews)) {
    const rev = asRecord(entry);
    if (!rev) continue;
    const text = stripHtml(asString(rev.text));
    const order = asRecord(rev.order);
    const orderedItems: string[] = [];
    for (const itemVal of asArray(order?.items)) {
      const name = stripHtml(asString(asRecord(itemVal)?.name));
      if (name && !orderedItems.includes(name)) {
        orderedItems.push(name);
      }
    }
    if (!text && orderedItems.length === 0) continue;

    const createdAtRaw = asString(rev.createdAt).trim();
    reviews.push({
      rating: asOptionalNumber(rev.rating),
      text,
      createdAt: createdAtRaw || undefined,
      orderedItems,
    });
  }

  const capped = reviews.slice(0, Math.max(1, options.limit));
  return {
    restaurantUid,
    reviews: capped,
    totalReturned: capped.length,
    fetchedAt: options.fetchedAt,
  };
}

export function parseRestaurantMenu(
  rawOutlet: unknown,
  options: {
    query?: string;
    maxPriceIdr?: number;
    includeUnavailable: boolean;
    limit: number;
    fetchedAt: string;
  },
): RestaurantMenu {
  const obj = asRecord(rawOutlet) ?? {};
  const core = asRecord(obj.core) ?? {};
  const loc = asRecord(core.location);
  const ratings = asRecord(obj.ratings);
  const addrObj = asRecord(core.address);

  const areaParts: string[] = [];
  if (addrObj) {
    for (const key of ["locality", "district", "city"] as const) {
      const val = asString(addrObj[key]).trim();
      if (val && !areaParts.includes(val)) areaParts.push(val);
    }
    if (areaParts.length === 0) {
      const rowParts: string[] = [];
      for (const row of asArray(addrObj.rows)) {
        const cleaned = typeof row === "string" ? stripHtml(row).trim() : "";
        if (cleaned && !rowParts.includes(cleaned)) {
          rowParts.push(cleaned);
        }
      }
      areaParts.push(...rowParts.slice(-2));
    }
  }

  const { parsedMap } = indexCatalogItems(obj);
  const allItems = [...parsedMap.values()];
  let filtered = allItems;
  if (!options.includeUnavailable) {
    filtered = filtered.filter((item) => item.available);
  }
  const needle = options.query?.trim().toLowerCase() ?? "";
  if (needle) {
    filtered = filtered.filter(
      (item) =>
        item.name.toLowerCase().includes(needle) ||
        item.description.toLowerCase().includes(needle) ||
        item.section.toLowerCase().includes(needle),
    );
  }
  if (options.maxPriceIdr !== undefined) {
    const maxPrice = options.maxPriceIdr;
    filtered = filtered.filter((item) => item.minEffectivePriceIdr <= maxPrice);
  }
  if (needle) {
    const relevanceTier = (item: MenuItem): number => {
      if (item.name.toLowerCase().includes(needle)) return 2;
      if (item.section.toLowerCase().includes(needle)) return 1;
      return 0;
    };
    filtered = [...filtered].sort((a, b) => {
      const tierDiff = relevanceTier(b) - relevanceTier(a);
      if (tierDiff !== 0) return tierDiff;
      return (b.orderCount ?? 0) - (a.orderCount ?? 0);
    });
  }

  const capped = filtered.slice(0, Math.max(1, options.limit));
  const offers = parseOffers(obj);
  const reviewHighlights = parseReviewHighlights(obj.cannedReviews);
  const coordinates: Coordinates = {
    latitude: asOptionalNumber(loc?.latitude) ?? 0,
    longitude: asOptionalNumber(loc?.longitude) ?? 0,
  };
  const token = asString(obj.offeringToken);

  return {
    uid: asString(obj.uid),
    name: asString(core.displayName),
    isOpen: asInt(core.status, 1) === 1,
    addressArea: stripHtml(areaParts.join(", ")),
    location: coordinates,
    rating: asOptionalNumber(ratings?.average),
    ratingCount: parsePositiveInt(ratings?.total),
    priceLevel: obj.priceLevel !== undefined ? asInt(obj.priceLevel) : undefined,
    delivery: parseDeliverySummary(obj.delivery),
    offers,
    reviewHighlights,
    offeringToken: token || undefined,
    totalItemsInCatalog: allItems.length,
    returnedItemsCount: capped.length,
    items: capped,
    fetchedAt: options.fetchedAt,
  };
}

export function parseDishDeal(raw: unknown): DishDeal {
  const obj = asRecord(raw) ?? {};
  const rest = asRecord(obj.restaurant_info) ?? {};
  const dd = asRecord(rest.delivery_details);
  const eta = asRecord(dd?.meal_eta);
  const disc = asRecord(rest.consolidated_discount);

  const orig = asInt(obj.original_price, 0);
  const final = obj.final_price !== undefined ? asInt(obj.final_price, orig) : orig;
  const pct = orig > 0 && final <= orig ? Math.max(0, Math.round((1 - final / orig) * 100)) : 0;
  const dist = asOptionalNumber(dd?.distance_in_km);

  return {
    itemUid: asString(obj.id),
    name: asString(obj.name),
    originalPriceIdr: orig,
    finalPriceIdr: final,
    discountPercent: pct,
    rating: asOptionalNumber(obj.average_rating),
    restaurantUid: asString(rest.id),
    restaurantName: asString(rest.name),
    distanceKm: dist !== undefined ? Math.round(dist * 100) / 100 : undefined,
    etaMin: eta?.min !== undefined ? asInt(eta.min) : undefined,
    etaMax: eta?.max !== undefined ? asInt(eta.max) : undefined,
    promoTagline: stripHtml(asString(disc?.tagline) || asString(disc?.short_tagline)),
  };
}

function parseOrderItem(raw: unknown): OrderItemSummary {
  const obj = asRecord(raw) ?? {};
  const variants: string[] = [];
  for (const vVal of asArray(obj.variants)) {
    const v = asRecord(vVal);
    if (!v) continue;
    const vName = asString(v.displayName).trim();
    const oName = asString(v.optionName).trim();
    if (vName && oName) variants.push(`${vName}: ${oName}`);
    else if (oName) variants.push(oName);
  }
  return {
    uid: asString(obj.uid),
    name: asString(obj.displayName),
    quantity: Math.max(1, asInt(obj.quantity, 1)),
    unitPriceIdr: parseMoney(obj.price).units,
    variants,
  };
}

export function parseOrderSummary(raw: unknown): OrderSummary {
  const obj = asRecord(raw) ?? {};
  const outlet = asRecord(obj.outlet);
  const cart = asRecord(obj.cart);
  const rawState = obj.state;
  const hasCancelReason = asRecord(obj.cancelReason) !== undefined;
  const stage = asOptionalNumber(obj.stage);
  const statusLabel = hasCancelReason
    ? "CANCELLED"
    : typeof rawState === "number"
      ? (ORDER_STATE_LABELS[rawState] ?? (stage === 4 ? "COMPLETED" : `STATE_${rawState}`))
      : asString(rawState, "UNKNOWN") || "UNKNOWN";

  const rawTime = asString(obj.createTime).trim();
  let createdAt: string | undefined;
  if (rawTime) {
    const parsedMs = Date.parse(rawTime);
    if (!Number.isNaN(parsedMs)) {
      createdAt = new Date(parsedMs).toISOString();
    }
  }

  return {
    orderNumber: asString(obj.number),
    outletUid: asString(obj.outletUid) || asString(outlet?.uid),
    outletName: asString(outlet?.displayName),
    createdAt,
    statusLabel,
    totalAmountIdr: parseMoney(obj.totalAmount).units,
    destinationArea: sanitizeOrderLocation(obj.destination),
    items: asArray(cart?.items).filter((it) => asRecord(it) !== undefined).map(parseOrderItem),
  };
}

function parseDiscountApplied(raw: unknown): DiscountApplied {
  const obj = asRecord(raw) ?? {};
  return {
    uid: asString(obj.uid),
    title: stripHtml(asString(obj.title)),
    totalDiscountIdr: parseMoney(obj.amount).units,
    cartDiscountIdr: parseMoney(obj.cartAmount).units,
    deliveryDiscountIdr: parseMoney(obj.deliveryAmount).units,
  };
}

function feeAmount(priceDetails: JsonRecord | undefined, key: string, original = false): number {
  const node = asRecord(priceDetails?.[key]);
  if (!node) return 0;
  const target = original ? (asRecord(node.originalAmount) ?? asRecord(node.amount)) : asRecord(node.amount);
  return parseMoney(target).units;
}

export function parseDeliveryOptionEstimate(
  raw: unknown,
  options: {
    subtotalIdr: number;
    fallbackPriceDetails?: JsonRecord;
    fallbackTotalCostIdr: number;
  },
): DeliveryOptionEstimate {
  const obj = asRecord(raw) ?? {};
  const typeVal = obj.deliveryOptionType;
  const optionType =
    typeof typeVal === "number"
      ? (DELIVERY_OPTION_LABELS[typeVal] ?? `OPTION_${typeVal}`)
      : asString(typeVal, "UNKNOWN") || "UNKNOWN";

  const etaSecs = asOptionalNumber(asRecord(obj.eta)?.seconds);
  const etaMinutes = etaSecs !== undefined && etaSecs > 0 ? Math.round(etaSecs / 60) : undefined;

  const paymentOptions = asArray(obj.paymentOptions)
    .map(asRecord)
    .filter((po): po is JsonRecord => po !== undefined);

  let chosenPo: JsonRecord | undefined;
  if (paymentOptions.length > 0) {
    // Prefer an enabled payment option with the lowest total cost.
    chosenPo = [...paymentOptions].sort((a, b) => {
      const aDisabled = asBoolean(a.orderDisabled, false) ? 1 : 0;
      const bDisabled = asBoolean(b.orderDisabled, false) ? 1 : 0;
      if (aDisabled !== bDisabled) return aDisabled - bDisabled;
      const aCost =
        asOptionalNumber(asRecord(a.totalCost)?.units) ?? Number.MAX_SAFE_INTEGER;
      const bCost =
        asOptionalNumber(asRecord(b.totalCost)?.units) ?? Number.MAX_SAFE_INTEGER;
      return aCost - bCost;
    })[0];
  }

  const priceDetails = asRecord(chosenPo?.priceDetail) ?? options.fallbackPriceDetails;
  const outletFeeIdr = feeAmount(priceDetails, "outletFee");
  const deliveryFeeOriginalIdr = feeAmount(priceDetails, "deliveryFee", true);
  const deliveryFeeFinalIdr = feeAmount(priceDetails, "deliveryFee", false);
  const platformFeeIdr = feeAmount(priceDetails, "platformFee");
  const otherFeeIdr = feeAmount(priceDetails, "reimbursementFee");

  const discounts = asArray(chosenPo?.discounts)
    .filter((d) => asRecord(d) !== undefined)
    .map(parseDiscountApplied);
  const cartDiscounts = discounts.reduce((sum, d) => sum + d.cartDiscountIdr, 0);

  let totalSavingsIdr = parseMoney(chosenPo?.totalSavings).units;
  if (totalSavingsIdr === 0 && discounts.length > 0) {
    totalSavingsIdr = discounts.reduce((sum, d) => sum + d.totalDiscountIdr, 0);
  }

  const poTotal = parseMoney(chosenPo?.totalCost).units;
  let totalCostIdr: number;
  if (poTotal > 0) {
    totalCostIdr = poTotal;
  } else if (options.fallbackTotalCostIdr > 0 && !chosenPo) {
    totalCostIdr = options.fallbackTotalCostIdr;
  } else {
    totalCostIdr = Math.max(
      0,
      options.subtotalIdr +
        outletFeeIdr +
        deliveryFeeFinalIdr +
        platformFeeIdr +
        otherFeeIdr -
        cartDiscounts,
    );
  }

  const sub = asRecord(chosenPo?.subscription);
  const subHint = stripHtml(asString(sub?.text)) || undefined;
  const disableRaw = obj.disableReason;
  const disableReason =
    (typeof disableRaw === "string" && disableRaw.trim() !== "") ||
    (typeof disableRaw === "number" && disableRaw !== 0)
      ? String(disableRaw)
      : undefined;

  return {
    optionType,
    enabled: asBoolean(obj.enabled, true),
    disableReason,
    etaMinutes,
    paymentMethods: redactPaymentMethods(chosenPo?.paymentMethods),
    subtotalIdr: options.subtotalIdr,
    outletFeeIdr,
    deliveryFeeOriginalIdr,
    deliveryFeeFinalIdr,
    platformFeeIdr,
    otherFeeIdr,
    totalSavingsIdr,
    totalCostIdr,
    discounts,
    subscriptionApplied: asBoolean(sub?.applied, false),
    subscriptionHint: subHint,
  };
}
