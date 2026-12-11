import { InvalidRequestError, ProviderError } from "../errors.js";
import {
  indexCatalogItems,
  moneyToWire,
  parseDeliveryOptionEstimate,
  parseMoney,
  selectCheapestOptions,
} from "../parsers.js";
import type {
  CheckoutEstimate,
  CheckoutItemRequest,
  PricedCheckoutItem,
  VariantOption,
} from "../types.js";

export interface BuiltEstimateRequest {
  payload: Record<string, unknown>;
  itemsPriced: PricedCheckoutItem[];
  assumedVariants: string[];
  cartSubtotal: number;
  outletUid: string;
  outletName: string;
  offeringToken: string;
}

/**
 * Validate requested items against the live outlet catalog, auto-pick cheapest
 * available required variants when omitted, and build the exact GoFood wire cart.
 */
export function buildEstimateRequest(params: {
  rawOutlet: Record<string, unknown>;
  outletUid: string;
  deliveryLat: number;
  deliveryLng: number;
  timezone: string;
  locale: string;
  items: CheckoutItemRequest[];
  applyDiscount: boolean;
}): BuiltEstimateRequest {
  if (params.items.length === 0) {
    throw new InvalidRequestError("At least one item is required to estimate checkout.");
  }

  const core =
    params.rawOutlet.core && typeof params.rawOutlet.core === "object"
      ? (params.rawOutlet.core as Record<string, unknown>)
      : {};
  const outletLoc =
    core.location && typeof core.location === "object"
      ? (core.location as Record<string, unknown>)
      : {};
  const outletLat = outletLoc.latitude;
  const outletLng = outletLoc.longitude;
  if (typeof outletLat !== "number" || typeof outletLng !== "number") {
    throw new ProviderError(`Outlet '${params.outletUid}' did not return outlet coordinates.`);
  }

  const resolvedOutletUid =
    typeof params.rawOutlet.uid === "string" && params.rawOutlet.uid
      ? params.rawOutlet.uid
      : params.outletUid;
  const outletName = typeof core.displayName === "string" ? core.displayName : "";
  const offeringToken =
    typeof params.rawOutlet.offeringToken === "string" ? params.rawOutlet.offeringToken : "";

  const { parsedMap } = indexCatalogItems(params.rawOutlet);

  const wireItems: Record<string, unknown>[] = [];
  const itemsPriced: PricedCheckoutItem[] = [];
  const assumedVariants: string[] = [];
  let cartSubtotal = 0;

  for (const req of params.items) {
    if (!Number.isInteger(req.quantity) || req.quantity < 1) {
      throw new InvalidRequestError(
        `Invalid quantity '${String(req.quantity)}' for item '${req.itemUid}'; quantity must be an integer >= 1.`,
      );
    }
    const menuItem = parsedMap.get(req.itemUid);
    if (!menuItem) {
      throw new InvalidRequestError(
        `Item UID '${req.itemUid}' was not found in outlet '${resolvedOutletUid}' catalog.`,
      );
    }
    if (!menuItem.available) {
      throw new InvalidRequestError(`Menu item '${menuItem.name}' is currently out of stock.`);
    }

    const chosenByGroup = new Map<string, string[]>();
    for (const sel of req.variants) {
      const list = chosenByGroup.get(sel.variantUid) ?? [];
      list.push(sel.optionUid);
      chosenByGroup.set(sel.variantUid, list);
    }

    const validGroupUids = new Set(menuItem.variants.map((vg) => vg.uid));
    for (const unknownGroup of chosenByGroup.keys()) {
      if (!validGroupUids.has(unknownGroup)) {
        throw new InvalidRequestError(
          `Variant UID '${unknownGroup}' does not belong to '${menuItem.name}'.`,
        );
      }
    }

    const wireVariants: Record<string, unknown>[] = [];
    const variantSummary: string[] = [];
    let variantExtra = 0;

    for (const vg of menuItem.variants) {
      const optMap = new Map(vg.options.map((opt) => [opt.uid, opt]));
      const requestedOpts = chosenByGroup.get(vg.uid) ?? [];
      let selectedOpts: VariantOption[] = [];

      if (requestedOpts.length > 0) {
        if (vg.minSelection > 0 && requestedOpts.length < vg.minSelection) {
          throw new InvalidRequestError(
            `Variant '${vg.name}' requires at least ${vg.minSelection} option(s).`,
          );
        }
        if (vg.maxSelection > 0 && requestedOpts.length > vg.maxSelection) {
          throw new InvalidRequestError(
            `Variant '${vg.name}' allows at most ${vg.maxSelection} option(s).`,
          );
        }
        for (const optUid of requestedOpts) {
          const opt = optMap.get(optUid);
          if (!opt) {
            throw new InvalidRequestError(
              `Option UID '${optUid}' is invalid for variant '${vg.name}'.`,
            );
          }
          if (!opt.available) {
            throw new InvalidRequestError(
              `Option '${opt.name}' for variant '${vg.name}' is currently out of stock.`,
            );
          }
          selectedOpts.push(opt);
        }
      } else if (vg.required || vg.minSelection > 0) {
        selectedOpts = selectCheapestOptions(vg);
        for (const opt of selectedOpts) {
          assumedVariants.push(
            `${menuItem.name}: ${vg.name} = ${opt.name} (+Rp${opt.priceIdr.toLocaleString("en-US")})`,
          );
        }
      }

      for (const opt of selectedOpts) {
        variantExtra += opt.priceIdr;
        variantSummary.push(`${vg.name}: ${opt.name}`);
        wireVariants.push({
          uid: vg.uid,
          displayName: vg.name,
          optionUid: opt.uid,
          optionName: opt.name,
          price: moneyToWire(opt.priceIdr),
        });
      }
    }

    const unitPrice = menuItem.priceIdr + variantExtra;
    const lineTotal = unitPrice * req.quantity;
    cartSubtotal += lineTotal;

    // GoFood requires item-level `price` and `finalPrice` to hold the UNIT price,
    // while `cart.price` and `cart.finalPrice` hold the aggregated cart subtotal.
    wireItems.push({
      uid: menuItem.uid,
      displayName: menuItem.name,
      quantity: req.quantity,
      price: moneyToWire(unitPrice),
      finalPrice: moneyToWire(unitPrice),
      variants: wireVariants,
      notes: req.notes,
    });

    itemsPriced.push({
      itemUid: menuItem.uid,
      name: menuItem.name,
      quantity: req.quantity,
      unitPriceIdr: unitPrice,
      lineTotalIdr: lineTotal,
      variants: variantSummary,
    });
  }

  const payload: Record<string, unknown> = {
    outletUid: resolvedOutletUid,
    deliveryLocation: { latitude: params.deliveryLat, longitude: params.deliveryLng },
    outletLocation: { latitude: outletLat, longitude: outletLng },
    cart: {
      items: wireItems,
      price: moneyToWire(cartSubtotal),
      finalPrice: moneyToWire(cartSubtotal),
    },
    applyDiscount: params.applyDiscount,
    serviceType: 5,
    language: params.locale,
    timezone: params.timezone,
    location: { latitude: params.deliveryLat, longitude: params.deliveryLng },
  };

  return {
    payload,
    itemsPriced,
    assumedVariants,
    cartSubtotal,
    outletUid: resolvedOutletUid,
    outletName,
    offeringToken,
  };
}

export function normalizeCheckoutEstimate(
  rawEstimate: Record<string, unknown>,
  context: {
    outletUid: string;
    outletName: string;
    itemsPriced: PricedCheckoutItem[];
    assumedVariants: string[];
    cartSubtotal: number;
    fetchedAt: string;
  },
): CheckoutEstimate {
  const rawTotalCost = parseMoney(rawEstimate.totalCost).units;
  const rawTotalSavings = parseMoney(rawEstimate.totalSavings).units;
  const fallbackPd =
    rawEstimate.priceDetails && typeof rawEstimate.priceDetails === "object"
      ? (rawEstimate.priceDetails as Record<string, unknown>)
      : undefined;

  const rawOptions = Array.isArray(rawEstimate.deliveryOptions) ? rawEstimate.deliveryOptions : [];
  const deliveryOptions = rawOptions
    .filter((opt): opt is Record<string, unknown> => Boolean(opt && typeof opt === "object"))
    .map((opt) =>
      parseDeliveryOptionEstimate(opt, {
        subtotalIdr: context.cartSubtotal,
        fallbackPriceDetails: fallbackPd,
        fallbackTotalCostIdr: rawTotalCost,
      }),
    );

  const enabledOptions = deliveryOptions.filter((opt) => opt.enabled);
  const candidateOptions = enabledOptions.length > 0 ? enabledOptions : deliveryOptions;

  let bestTotalCostIdr: number;
  let bestSavingsIdr: number;
  if (candidateOptions.length > 0) {
    const cheapest = [...candidateOptions].sort((a, b) => a.totalCostIdr - b.totalCostIdr)[0]!;
    bestTotalCostIdr = cheapest.totalCostIdr;
    bestSavingsIdr = cheapest.totalSavingsIdr;
  } else {
    bestTotalCostIdr = rawTotalCost > 0 ? rawTotalCost : context.cartSubtotal;
    bestSavingsIdr = rawTotalSavings;
  }

  const baselineTotalCostIdr =
    rawTotalCost > 0
      ? rawTotalCost + rawTotalSavings
      : candidateOptions.length > 0
        ? bestTotalCostIdr + bestSavingsIdr
        : context.cartSubtotal;

  const deliveryObj =
    rawEstimate.delivery && typeof rawEstimate.delivery === "object"
      ? (rawEstimate.delivery as Record<string, unknown>)
      : {};
  const rawDist = rawEstimate.distanceKm ?? deliveryObj.distanceKm;
  const distanceKm =
    typeof rawDist === "number" && Number.isFinite(rawDist)
      ? Math.round(rawDist * 100) / 100
      : undefined;

  return {
    outletUid:
      typeof rawEstimate.outletUid === "string" && rawEstimate.outletUid
        ? rawEstimate.outletUid
        : context.outletUid,
    outletName: context.outletName,
    distanceKm,
    deliverable: typeof deliveryObj.deliverable === "boolean" ? deliveryObj.deliverable : true,
    itemsPriced: context.itemsPriced,
    assumedVariants: context.assumedVariants,
    baselineTotalCostIdr,
    bestTotalCostIdr,
    bestSavingsIdr,
    deliveryOptions,
    fetchedAt: context.fetchedAt,
  };
}
