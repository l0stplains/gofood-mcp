import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { normalizeCheckoutEstimate } from "../src/client/checkout.js";
import {
  computeMinEffectivePrice,
  parseDeliveryOptionEstimate,
  parseMenuItem,
  parseMoney,
  parseOrderSummary,
  parseOutletReviews,
  parseOutletSummary,
  parseRestaurantMenu,
} from "../src/parsers.js";
import {
  looksLikeWafChallenge,
  redactPaymentMethods,
  sanitizeOrderLocation,
  stripHtml,
} from "../src/sanitize.js";

const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function readFixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(FIXTURES_DIR, name), "utf-8")) as Record<string, unknown>;
}

describe("sanitize helpers", () => {
  it("strips HTML tags and decodes named/numeric entities cleanly", () => {
    expect(stripHtml('<span style="color: #0F0F0F;">Diskon &amp; Hemat&#39;s &#x2605;</span>')).toBe(
      "Diskon & Hemat's ★",
    );
    expect(stripHtml("  <b>Spicy</b>&nbsp;Ramen  ")).toBe("Spicy Ramen");
    expect(stripHtml(null)).toBe("");
  });

  it("redacts wallet balances, payment tokens, and card identifiers", () => {
    const labels = redactPaymentMethods([
      {
        method: 4,
        title: "GoPay",
        amount: { currencyCode: "IDR", units: 987654 },
        token: "SECRET_TOKEN",
        maskedCardNumber: "4111-XXXX-XXXX-1111",
        transactionId: "TXN-1",
        userId: 99,
      },
      { method: 4, title: "GoPay" },
      { method: 16 },
      { method: 1 },
    ]);

    expect(labels).toEqual(["GoPay", "QRIS", "Cash"]);
  });

  it("strips coordinates, street labels, and notes from order locations", () => {
    const clean = sanitizeOrderLocation({
      label: "Secret Apt 99B",
      notes: "Gate code 4421",
      location: { latitude: -6.999999, longitude: 106.999999 },
      addressInfo: { locality: "Menteng", city: "Jakarta Pusat" },
    });
    expect(clean).toBe("Menteng, Jakarta Pusat");
    expect(sanitizeOrderLocation({ label: "Private Street", notes: "Door 3" })).toBeUndefined();
  });

  it("detects Tencent Cloud WAF challenge HTML regardless of casing", () => {
    expect(looksLikeWafChallenge('<script src="https://sg.captcha.qcloud.com/Captcha.js"></script>')).toBe(
      true,
    );
    expect(looksLikeWafChallenge('loadXMLDoc("/WafCaptcha", content)')).toBe(true);
    expect(looksLikeWafChallenge('{"orders": []}')).toBe(false);
  });
});

describe("parsers and strict PII/secret redaction", () => {
  it("parses numeric and string protobuf Money units", () => {
    expect(parseMoney({ currencyCode: "IDR", units: 42000 })).toEqual({
      currencyCode: "IDR",
      units: 42000,
    });
    expect(parseMoney({ currencyCode: "IDR", units: "45000" })).toEqual({
      currencyCode: "IDR",
      units: 45000,
    });
    expect(parseMoney(undefined)).toEqual({ currencyCode: "IDR", units: 0 });
  });

  it("filters out bonanza sentinel and identifies promoted listings", () => {
    const raw = readFixture("outlets_list.json");
    const list = (raw.outlets as unknown[])
      .map(parseOutletSummary)
      .filter((o): o is NonNullable<typeof o> => o !== undefined);

    expect(list.map((o) => o.uid)).toEqual([
      "outlet-ramen-001",
      "outlet-sate-002",
      "outlet-closed-003",
    ]);
    expect(list[0]?.isPromoted).toBe(false);
    expect(list[1]?.isPromoted).toBe(true);
    expect(list[2]?.isOpen).toBe(false);

    // Listing endpoints report protobuf default `total: 0` when count is omitted; parser drops it.
    const zeroCountOutlet = parseOutletSummary({
      uid: "outlet-zero-count",
      core: { displayName: "Zero Total", status: 1 },
      ratings: { average: 4.9, total: 0 },
    });
    expect(zeroCountOutlet?.ratingCount).toBeUndefined();
  });

  it("computes minEffectivePriceIdr using cheapest available required variants", () => {
    const price = computeMinEffectivePrice(30000, [
      {
        uid: "v1",
        name: "Required Size",
        required: true,
        minSelection: 1,
        maxSelection: 1,
        options: [
          { uid: "o1", name: "Free Sold Out", priceIdr: 0, available: false },
          { uid: "o2", name: "Large", priceIdr: 5000, available: true },
          { uid: "o3", name: "XL", priceIdr: 10000, available: true },
        ],
      },
      {
        uid: "v2",
        name: "Optional Topping",
        required: false,
        minSelection: 0,
        maxSelection: 2,
        options: [{ uid: "o4", name: "Egg", priceIdr: 7000, available: true }],
      },
    ]);
    expect(price).toBe(35000);

    const parsedMenu = parseRestaurantMenu(readFixture("outlet_detail.json"), {
      includeUnavailable: false,
      limit: 50,
      fetchedAt: "2026-12-10T00:00:00.000Z",
    });
    expect(parsedMenu.totalItemsInCatalog).toBe(4);
    expect(parsedMenu.returnedItemsCount).toBe(3);
    const shoyu = parsedMenu.items.find((it) => it.uid === "item-shoyu");
    expect(shoyu?.priceIdr).toBe(36000);
    expect(shoyu?.originalPriceIdr).toBe(42000);
    expect(shoyu?.minEffectivePriceIdr).toBe(36000);
    expect(shoyu?.description).toBe("Savory broth with grilled chicken.");
  });

  it("excludes all wallet tokens, balances, UIDs, and delivery notes from serialized outputs", () => {
    const ordersRaw = readFixture("orders_list.json").orders as unknown[];
    const sanitizedOrders = ordersRaw.map(parseOrderSummary);
    const ordersJson = JSON.stringify(sanitizedOrders);

    expect(ordersJson).not.toContain("CUST-SECRET-001");
    expect(ordersJson).not.toContain("DRV-SECRET-002");
    expect(ordersJson).not.toContain("My Secret Home Apt 99B");
    expect(ordersJson).not.toContain("4421");
    expect(ordersJson).not.toContain("-6.999999");
    expect(sanitizedOrders[0]?.destinationArea).toBe("Menteng, Jakarta Pusat");

    const estRaw = readFixture("pricing_estimate.json");
    const est = normalizeCheckoutEstimate(estRaw, {
      outletUid: "outlet-ramen-001",
      outletName: "Ichiban Sample Ramen, Gambir",
      itemsPriced: [],
      assumedVariants: [],
      cartSubtotal: 72000,
      fetchedAt: "2026-12-10T00:00:00.000Z",
    });
    const estJson = JSON.stringify(est);

    expect(estJson).not.toContain("SECRET_SYNTHETIC_WALLET_TOKEN_DO_NOT_LEAK");
    expect(estJson).not.toContain("987654");
    expect(estJson).not.toContain("4111-XXXX-XXXX-1111");
    expect(estJson).not.toContain("TXN-SECRET-999");
    expect(estJson).not.toContain("1234567");
    expect(estJson).not.toContain("<span");
    expect(est.deliveryOptions[0]?.paymentMethods).toEqual(["GoPay"]);
    expect(est.deliveryOptions[0]?.subscriptionHint).toBe("Diskonmu 10rb. Tambah 20rb lagi ya");
    expect(parseMenuItem({ uid: "x", displayName: "Tea", price: { units: 5000 } }).minEffectivePriceIdr).toBe(
      5000,
    );

    // Empty or 0-unit sellingPrice must not clobber a non-zero base price.
    expect(
      parseMenuItem({
        uid: "y",
        displayName: "Rice",
        price: { units: 10000 },
        sellingPrice: {},
      }).priceIdr,
    ).toBe(10000);
    expect(
      parseMenuItem({
        uid: "z",
        displayName: "Rice",
        price: { units: 10000 },
        sellingPrice: { units: 0 },
      }).priceIdr,
    ).toBe(10000);

    // Genuine 0-IDR payment option ranks first; non-primitive disableReason is ignored.
    const freeOptionEst = parseDeliveryOptionEstimate(
      {
        deliveryOptionType: 4,
        enabled: true,
        disableReason: { unexpected: true },
        paymentOptions: [
          { orderDisabled: false, totalCost: { units: 15000 }, paymentMethods: [{ method: 4 }] },
          { orderDisabled: false, totalCost: { units: 0 }, paymentMethods: [{ method: 1 }] },
        ],
      },
      { subtotalIdr: 0, fallbackTotalCostIdr: 0 },
    );
    expect(freeOptionEst.paymentMethods).toEqual(["Cash"]);
    expect(freeOptionEst.disableReason).toBeUndefined();
  });

  it("ranks menu query matches by name/section relevance, parses cannedReviews, and strips reviewer PII", () => {
    const rawWithHighlights = {
      uid: "outlet-rank-test",
      core: { displayName: "Rank Test", status: 1 },
      ratings: { average: 4.9, total: 0 },
      cannedReviews: [
        { description: "<b>Rasa enak</b>", countText: "200+ rating" },
        { description: "", countText: "ignored" },
      ],
      catalog: {
        sections: [
          {
            displayName: "Hampers",
            items: [
              {
                uid: "hamp-1",
                displayName: "Holiday Package",
                description: "Includes 2 bakmi portions",
                status: 1,
                price: { units: 250000 },
                orderCount: 5,
              },
            ],
          },
          {
            displayName: "Main Noodles",
            items: [
              {
                uid: "noodle-low",
                displayName: "Bakmi Goreng Basic",
                status: 1,
                price: { units: 30000 },
                orderCount: 20,
              },
              {
                uid: "noodle-top",
                displayName: "Bakmi Spesial",
                status: 1,
                price: { units: 35000 },
                orderCount: 150,
              },
            ],
          },
        ],
      },
    };

    const menu = parseRestaurantMenu(rawWithHighlights, {
      query: "bakmi",
      includeUnavailable: false,
      limit: 2,
      fetchedAt: "2026-12-10T00:00:00Z",
    });
    expect(menu.ratingCount).toBeUndefined();
    expect(menu.reviewHighlights).toEqual([{ label: "Rasa enak", countText: "200+ rating" }]);
    expect(menu.items.map((i) => i.uid)).toEqual(["noodle-top", "noodle-low"]);

    const reviews = parseOutletReviews(
      "outlet-rank-test",
      {
        highlightedReviews: [
          {
            text: "<b>Mantap</b> porsinya!",
            rating: 5,
            createdAt: "2026-12-01T12:00:00Z",
            order: { items: [{ name: "Bakmi Spesial" }] },
            author: { fullName: "PRIVATE AUTHOR", initialName: "PA", avatarUrl: "https://secret" },
          },
          { text: "", order: { items: [] } },
        ],
      },
      { limit: 5, fetchedAt: "2026-12-10T00:00:00Z" },
    );
    expect(reviews.reviews).toEqual([
      {
        rating: 5,
        text: "Mantap porsinya!",
        createdAt: "2026-12-01T12:00:00Z",
        orderedItems: ["Bakmi Spesial"],
      },
    ]);
    expect(JSON.stringify(reviews)).not.toContain("PRIVATE AUTHOR");
  });

  it("maps order states 100/101/105, derives addressArea from address.rows, extracts brandUid/serviceAreaId, and computes gross checkout baseline", () => {
    expect(parseOrderSummary({ number: "1", state: 105 }).statusLabel).toBe("COMPLETED");
    expect(parseOrderSummary({ number: "2", state: 100 }).statusLabel).toBe("CANCELLED");
    expect(parseOrderSummary({ number: "3", state: 101 }).statusLabel).toBe("CANCELLED");
    expect(parseOrderSummary({ number: "4", state: 999, stage: 4 }).statusLabel).toBe("COMPLETED");
    expect(
      parseOrderSummary({ number: "5", state: 105, cancelReason: { code: "USER" } }).statusLabel,
    ).toBe("CANCELLED");

    const parsedOutlet = parseOutletSummary({
      uid: "outlet-sa-brand",
      core: {
        displayName: "Burger King, Ciwalk",
        status: 1,
        brandUid: "brand-bk-1",
        serviceArea: { id: 2, name: "" },
      },
    });
    expect(parsedOutlet?.brandUid).toBe("brand-bk-1");
    expect(parsedOutlet?.serviceAreaId).toBe("2");

    const menuFromRows = parseRestaurantMenu(
      {
        uid: "outlet-rows",
        core: {
          displayName: "BK",
          status: 1,
          address: {
            locality: "",
            district: "",
            city: "",
            rows: ["Mall GF 01", "Jl. Cihampelas No.160", "Cihampelas", "Bandung"],
          },
        },
      },
      { includeUnavailable: false, limit: 10, fetchedAt: "2026-12-10T00:00:00Z" },
    );
    expect(menuFromRows.addressArea).toBe("Cihampelas, Bandung");

    const checkoutWithSavings = normalizeCheckoutEstimate(
      {
        outletUid: "outlet-1",
        totalCost: { units: 35501 },
        totalSavings: { units: 6999 },
        deliveryOptions: [
          {
            deliveryOptionType: 5,
            enabled: true,
            paymentOptions: [
              {
                orderDisabled: false,
                totalCost: { units: 35501 },
                totalSavings: { units: 6999 },
                priceDetail: {
                  outletFee: { amount: { units: 4500 } },
                  deliveryFee: { originalAmount: { units: 7000 }, amount: { units: 1 } },
                  platformFee: { amount: { units: 0 } },
                  reimbursementFee: { amount: { units: 2000 } },
                },
              },
            ],
          },
        ],
      },
      {
        outletUid: "outlet-1",
        outletName: "BK",
        itemsPriced: [],
        assumedVariants: [],
        cartSubtotal: 29000,
        fetchedAt: "2026-12-10T00:00:00Z",
      },
    );
    expect(checkoutWithSavings.bestTotalCostIdr).toBe(35501);
    expect(checkoutWithSavings.baselineTotalCostIdr).toBe(42500);
    expect(checkoutWithSavings.bestSavingsIdr).toBe(6999);
  });
});
