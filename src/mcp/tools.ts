import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { GoFoodClient } from "../client/index.js";
import {
  AuthRequiredError,
  GoFoodError,
  InvalidRequestError,
  LocationRequiredError,
  ProviderError,
} from "../errors.js";
import { CheckoutItemRequestSchema } from "../types.js";

const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const SETUP_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

function okResult(data: unknown): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
  };
}

async function runTool(fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return okResult(await fn());
  } catch (err) {
    const message =
      err instanceof GoFoodError
        ? err.toUserMessage()
        : err instanceof Error
          ? err.message
          : String(err);
    return {
      content: [{ type: "text", text: message }],
      isError: true,
    };
  }
}

const locationFields = {
  location: z
    .string()
    .optional()
    .describe("Saved location alias (e.g. 'home') or place query. Omit to use default saved location."),
  latitude: z.number().optional().describe("Explicit delivery latitude."),
  longitude: z.number().optional().describe("Explicit delivery longitude."),
  serviceAreaId: z
    .string()
    .optional()
    .describe("Optional Gojek service area ID when passing explicit coordinates (e.g. '2' for Bandung)."),
  timezone: z
    .string()
    .optional()
    .describe("Optional IANA timezone when passing explicit coordinates (e.g. 'Asia/Jakarta')."),
};

function registerDiscoveryTools(server: McpServer, client: GoFoodClient): void {
  server.registerTool(
    "gofood_status",
    {
      title: "GoFood Status",
      description: "Check GoFood authentication status and list saved local delivery aliases.",
      annotations: READ_ONLY_ANNOTATIONS,
    },
    () =>
      runTool(async () => {
        const provider = await client.status();
        const savedLocations = client.locationStore.list().map((loc) => ({
          alias: loc.alias,
          label: loc.label,
          serviceAreaName: loc.serviceAreaName,
          isDefault: loc.isDefault,
        }));
        return { provider, savedLocations };
      }),
  );

  server.registerTool(
    "gofood_resolve_location",
    {
      title: "Resolve Location",
      description: "Resolve an Indonesian place or street keyword to GoFood coordinates and service area.",
      inputSchema: {
        query: z.string().min(1).describe("Place, landmark, or street name to geocode."),
        anchorLatitude: z.number().optional().describe("Optional search bias latitude."),
        anchorLongitude: z.number().optional().describe("Optional search bias longitude."),
        limit: z.number().int().min(1).max(10).default(5).describe("Maximum matches to return."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      runTool(() =>
        client.resolveLocation(args.query, {
          anchorLatitude: args.anchorLatitude,
          anchorLongitude: args.anchorLongitude,
          limit: args.limit,
        }),
      ),
  );

  server.registerTool(
    "gofood_list_cuisines",
    {
      title: "List Cuisines",
      description: "List official GoFood cuisine filter codes (TAXO_V2_*) for a service area.",
      inputSchema: {
        serviceAreaId: z.string().default("1").describe("Gojek service area ID (1 = Jakarta)."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) => runTool(() => client.listCuisines(args.serviceAreaId)),
  );

  server.registerTool(
    "gofood_nearby_restaurants",
    {
      title: "Nearby Restaurants",
      description: "Discover nearby GoFood restaurants with delivery fees, ETAs, ratings, and promo badges.",
      inputSchema: {
        ...locationFields,
        collection: z
          .string()
          .default("NEAR_ME")
          .describe("Collection code: NEAR_ME or FINAL_CHEAP_WEB_APP (alias: CHEAP)."),
        cuisineCode: z
          .string()
          .optional()
          .describe("Optional cuisine filter e.g. TAXO_V2_JAPANESE or JAPANESE."),
        sortByDistance: z.boolean().default(false).describe("Sort nearest restaurants first."),
        maxDeliveryFeeIdr: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Maximum delivery fee filter in IDR (e.g. 5000)."),
        maxItemPriceIdr: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Maximum item price filter in IDR (e.g. 30000)."),
        minRating: z
          .number()
          .min(0)
          .max(5)
          .optional()
          .describe("Minimum average restaurant rating (e.g. 4.5)."),
        hasPromo: z.boolean().default(false).describe("Filter to outlets running dish promos."),
        popularOnly: z.boolean().default(false).describe("Filter to popular outlets."),
        pageSize: z.number().int().min(1).max(40).default(12).describe("Results per page."),
        pageToken: z.string().optional().describe("Pagination token from a previous page."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      runTool(() =>
        client.getNearbyRestaurants({
          location: args.location,
          latitude: args.latitude,
          longitude: args.longitude,
          serviceAreaId: args.serviceAreaId,
          timezone: args.timezone,
          collection: args.collection,
          cuisineCode: args.cuisineCode,
          sortByDistance: args.sortByDistance,
          maxDeliveryFeeIdr: args.maxDeliveryFeeIdr,
          maxItemPriceIdr: args.maxItemPriceIdr,
          minRating: args.minRating,
          hasPromo: args.hasPromo,
          popularOnly: args.popularOnly,
          pageSize: args.pageSize,
          pageToken: args.pageToken,
        }),
      ),
  );

  server.registerTool(
    "gofood_search",
    {
      title: "Search Food & Restaurants",
      description: "Search GoFood outlets and dishes by keyword around a delivery location.",
      inputSchema: {
        query: z.string().min(1).describe("Dish, cuisine, or restaurant keyword (e.g. 'ramen')."),
        ...locationFields,
        pageSize: z.number().int().min(1).max(40).default(12).describe("Results per page."),
        pageToken: z.string().optional().describe("Pagination token from a previous page."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      runTool(() =>
        client.searchFood(args.query, {
          location: args.location,
          latitude: args.latitude,
          longitude: args.longitude,
          serviceAreaId: args.serviceAreaId,
          timezone: args.timezone,
          pageSize: args.pageSize,
          pageToken: args.pageToken,
        }),
      ),
  );

  server.registerTool(
    "gofood_get_menu",
    {
      title: "Get Restaurant Menu",
      description: "Retrieve a restaurant menu with effective item prices (including required variants) and filters.",
      inputSchema: {
        restaurantId: z.string().min(1).describe("Outlet UID or slug-UID from search/nearby."),
        ...locationFields,
        query: z
          .string()
          .optional()
          .describe("Filter items by keyword matching name, description, or section."),
        maxPriceIdr: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Return only items whose minEffectivePriceIdr <= maxPriceIdr."),
        includeUnavailable: z
          .boolean()
          .default(false)
          .describe("Include currently out-of-stock menu items."),
        limit: z.number().int().min(1).max(200).default(50).describe("Maximum items to return."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      runTool(() =>
        client.getRestaurantMenu(args.restaurantId, {
          location: args.location,
          latitude: args.latitude,
          longitude: args.longitude,
          serviceAreaId: args.serviceAreaId,
          timezone: args.timezone,
          query: args.query,
          maxPriceIdr: args.maxPriceIdr,
          includeUnavailable: args.includeUnavailable,
          limit: args.limit,
        }),
      ),
  );

  server.registerTool(
    "gofood_get_reviews",
    {
      title: "Get Restaurant Reviews",
      description:
        "Retrieve sanitized customer review highlights and ordered dish names for a restaurant (reviewer identities stripped).",
      inputSchema: {
        restaurantId: z.string().min(1).describe("Outlet UID or slug-UID from search/nearby."),
        limit: z.number().int().min(1).max(20).default(8).describe("Maximum reviews to return."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      runTool(() =>
        client.getRestaurantReviews(args.restaurantId, {
          limit: args.limit,
        }),
      ),
  );
}

function registerPersonalizationAndCheckoutTools(server: McpServer, client: GoFoodClient): void {
  server.registerTool(
    "gofood_dish_deals",
    {
      title: "Dish Deals (Menu Murah)",
      description: "Browse discounted dishes near a location with original vs final prices.",
      inputSchema: {
        ...locationFields,
        maxPriceIdr: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Filter deals to finalPriceIdr <= maxPriceIdr."),
        limit: z.number().int().min(1).max(50).default(20).describe("Maximum deals to return."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      runTool(() =>
        client.getDishDeals({
          location: args.location,
          latitude: args.latitude,
          longitude: args.longitude,
          serviceAreaId: args.serviceAreaId,
          timezone: args.timezone,
          maxPriceIdr: args.maxPriceIdr,
          limit: args.limit,
        }),
      ),
  );

  server.registerTool(
    "gofood_order_history",
    {
      title: "Order History",
      description: "Retrieve sanitized recent GoFood orders (restaurants, items, variants, totals, dates).",
      inputSchema: {
        limit: z.number().int().min(1).max(50).default(20).describe("Maximum orders to return."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) => runTool(() => client.getOrderHistory(args.limit)),
  );

  server.registerTool(
    "gofood_taste_profile",
    {
      title: "Taste Profile",
      description:
        "Summarize spend range, meal-time habits, top restaurants, and recent 7-day meals from order history.",
      inputSchema: {
        orderLimit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(50)
          .describe("Number of past orders to analyze."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) => runTool(() => client.getTasteProfile(args.orderLimit)),
  );

  server.registerTool(
    "gofood_recommendations",
    {
      title: "Personalized Recommendations",
      description:
        "Recommend nearby restaurants using order history, meal-time habits, budget, ratings, and live deals (falls back cleanly to live discovery if unauthenticated).",
      inputSchema: {
        ...locationFields,
        moodOrCuisine: z
          .string()
          .optional()
          .describe("Optional cuisine (e.g. 'Japanese') or craving keyword (e.g. 'soto')."),
        budgetIdr: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Optional per-item budget ceiling in IDR."),
        excludeRecentDays: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Exclude outlets ordered within this many recent days."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Maximum recommendations to return."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      runTool(() =>
        client.getRecommendations({
          location: args.location,
          latitude: args.latitude,
          longitude: args.longitude,
          serviceAreaId: args.serviceAreaId,
          timezone: args.timezone,
          moodOrCuisine: args.moodOrCuisine,
          budgetIdr: args.budgetIdr,
          excludeRecentDays: args.excludeRecentDays,
          limit: args.limit,
        }),
      ),
  );

  server.registerTool(
    "gofood_estimate_checkout",
    {
      title: "Estimate Checkout Cost",
      description:
        "Statelessly estimate total landed cost (fees, promos, Gojek PLUS) without mutating your live cart.",
      inputSchema: {
        restaurantId: z.string().min(1).describe("Target restaurant UID."),
        items: z
          .array(CheckoutItemRequestSchema)
          .min(1)
          .describe("Items, quantities, and optional variant selections."),
        ...locationFields,
        applyDiscount: z
          .boolean()
          .default(true)
          .describe("Evaluate automatic promos and Gojek PLUS discounts."),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    (args) =>
      runTool(() =>
        client.estimateCheckout(args.restaurantId, args.items, {
          location: args.location,
          latitude: args.latitude,
          longitude: args.longitude,
          serviceAreaId: args.serviceAreaId,
          timezone: args.timezone,
          applyDiscount: args.applyDiscount,
        }),
      ),
  );
}

function registerSetupTools(server: McpServer, client: GoFoodClient): void {
  server.registerTool(
    "gofood_login",
    {
      title: "Interactive GoFood Login",
      description:
        "Open a visible browser window at gofood.co.id/login so the user can sign in with phone + OTP (and solve any WAF CAPTCHA), then verify the saved session once the user closes the browser window.",
      inputSchema: {
        timeoutSeconds: z
          .number()
          .int()
          .min(30)
          .max(600)
          .default(180)
          .describe("Seconds to wait for the user to finish signing in."),
      },
      annotations: SETUP_ANNOTATIONS,
    },
    (args) =>
      runTool(async () => {
        const current = await client.status();
        if (current.authenticated) {
          return {
            authenticated: true,
            alreadyLoggedIn: true,
            message: "GoFood session is already authenticated.",
          };
        }
        if (!client.provider.interactiveLogin) {
          throw new ProviderError("Active provider does not support interactive browser login.");
        }
        const ok = await client.provider.interactiveLogin(args.timeoutSeconds);
        if (!ok) {
          throw new AuthRequiredError(
            "Interactive login did not complete before timeout or the browser window was closed.",
          );
        }
        client.clearCache();
        return {
          authenticated: true,
          alreadyLoggedIn: false,
          message: "GoFood login confirmed and browser session persisted.",
        };
      }),
  );

  server.registerTool(
    "gofood_save_location",
    {
      title: "Save Delivery Location",
      description:
        "Save a local delivery location alias (such as 'home' or 'office') from either a place name query or explicit latitude/longitude coordinates.",
      inputSchema: {
        alias: z.string().min(1).default("home").describe("Short alias name (e.g. 'home', 'office')."),
        query: z
          .string()
          .optional()
          .describe("Place, area, or street name to geocode when coordinates are not provided."),
        latitude: z.number().min(-90).max(90).optional().describe("Explicit delivery latitude."),
        longitude: z.number().min(-180).max(180).optional().describe("Explicit delivery longitude."),
        serviceAreaId: z.string().optional().describe("Optional Gojek service area ID."),
        serviceAreaName: z.string().optional().describe("Optional Gojek service area slug."),
        localityName: z.string().optional().describe("Optional locality slug."),
        timezone: z.string().optional().describe("Optional IANA timezone."),
        label: z.string().optional().describe("Optional human-readable label."),
        setDefault: z
          .boolean()
          .default(true)
          .describe("Mark this alias as the default delivery location."),
      },
      annotations: SETUP_ANNOTATIONS,
    },
    (args) =>
      runTool(async () => {
        if ((args.latitude === undefined) !== (args.longitude === undefined)) {
          throw new InvalidRequestError("Both `latitude` and `longitude` must be provided together.");
        }

        if (args.latitude !== undefined && args.longitude !== undefined) {
          const inferred = !args.serviceAreaId
            ? await client
                .inferServiceArea(args.latitude, args.longitude)
                .catch(() => undefined)
            : undefined;
          const serviceAreaId = args.serviceAreaId ?? inferred?.serviceAreaId ?? "1";
          const saved = client.locationStore.save({
            alias: args.alias,
            label: args.label?.trim() || args.alias,
            latitude: args.latitude,
            longitude: args.longitude,
            serviceAreaId,
            serviceAreaName: args.serviceAreaName ?? (serviceAreaId === "1" ? "jakarta" : ""),
            localityName: args.localityName ?? "",
            timezone: args.timezone ?? inferred?.timezone ?? client.config.timezone,
            isDefault: args.setDefault,
          });
          return { saved, matchedFromQuery: false };
        }

        const placeQuery = args.query?.trim();
        if (!placeQuery) {
          throw new InvalidRequestError(
            "Provide either a `query` (e.g. 'Kemang, Jakarta') or both `latitude` and `longitude`.",
          );
        }

        const matches = await client.resolveLocation(placeQuery, { limit: 3 });
        const chosen = matches.find((m) => m.isServiceable) ?? matches[0];
        if (!chosen) {
          throw new LocationRequiredError(`No GoFood delivery location matched '${placeQuery}'.`);
        }

        const saved = client.locationStore.save({
          alias: args.alias,
          label: args.label?.trim() || chosen.name || placeQuery,
          latitude: chosen.latitude,
          longitude: chosen.longitude,
          serviceAreaId: args.serviceAreaId ?? chosen.serviceAreaId,
          serviceAreaName: args.serviceAreaName ?? chosen.serviceAreaName,
          localityName: args.localityName ?? chosen.localityName,
          timezone: args.timezone ?? chosen.timezone,
          isDefault: args.setDefault,
        });
        return { saved, matchedFromQuery: true, candidatesCount: matches.length };
      }),
  );
}

/** Register all GoFood read-only and onboarding tools on an `McpServer` instance. */
export function registerGoFoodTools(server: McpServer, client: GoFoodClient): void {
  registerDiscoveryTools(server, client);
  registerPersonalizationAndCheckoutTools(server, client);
  registerSetupTools(server, client);
}
