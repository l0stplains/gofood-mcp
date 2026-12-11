import { z } from "zod";

export interface Money {
  currencyCode: string;
  units: number;
}

export interface Coordinates {
  latitude: number;
  longitude: number;
}

export interface ResolvedLocation {
  name: string;
  address: string;
  latitude: number;
  longitude: number;
  serviceAreaId: string;
  serviceAreaName: string;
  localityName: string;
  timezone: string;
  isServiceable: boolean;
}

export interface CuisineCategory {
  id: string;
  code: string;
  nameEn: string;
  nameId: string;
}

export interface OfferPreview {
  uid: string;
  title: string;
  description: string;
}

export interface DeliverySummary {
  deliverable: boolean;
  distanceKm: number | undefined;
  etaMin: number | undefined;
  etaMax: number | undefined;
  deliveryFeeOriginal: number | undefined;
  deliveryFeeFinal: number | undefined;
  deliveryFeeDiscounted: boolean;
}

export interface OutletSummary {
  uid: string;
  name: string;
  isOpen: boolean;
  rating: number | undefined;
  ratingCount: number | undefined;
  priceLevel: number | undefined;
  cuisines: string[];
  badges: string[];
  isPromoted: boolean;
  delivery: DeliverySummary;
  offers: OfferPreview[];
  offeringToken: string | undefined;
  brandUid?: string | undefined;
  serviceAreaId?: string | undefined;
}

export interface OutletPage {
  outlets: OutletSummary[];
  nextPageToken: string | undefined;
  fetchedAt: string;
}

export interface VariantOption {
  uid: string;
  name: string;
  priceIdr: number;
  available: boolean;
}

export interface VariantGroup {
  uid: string;
  name: string;
  required: boolean;
  minSelection: number;
  maxSelection: number;
  options: VariantOption[];
}

export interface MenuItem {
  uid: string;
  name: string;
  description: string;
  section: string;
  priceIdr: number;
  originalPriceIdr: number | undefined;
  minEffectivePriceIdr: number;
  available: boolean;
  isLiked: boolean;
  orderCount: number | undefined;
  variants: VariantGroup[];
}

export interface ReviewHighlight {
  label: string;
  countText: string;
}

export interface CustomerReview {
  rating: number | undefined;
  text: string;
  createdAt: string | undefined;
  orderedItems: string[];
}

export interface OutletReviewsResult {
  restaurantUid: string;
  reviews: CustomerReview[];
  totalReturned: number;
  fetchedAt: string;
}

export interface RestaurantMenu {
  uid: string;
  name: string;
  isOpen: boolean;
  addressArea: string;
  location: Coordinates;
  rating: number | undefined;
  ratingCount: number | undefined;
  priceLevel: number | undefined;
  delivery: DeliverySummary;
  offers: OfferPreview[];
  reviewHighlights: ReviewHighlight[];
  offeringToken: string | undefined;
  totalItemsInCatalog: number;
  returnedItemsCount: number;
  items: MenuItem[];
  fetchedAt: string;
}

export interface DishDeal {
  itemUid: string;
  name: string;
  originalPriceIdr: number;
  finalPriceIdr: number;
  discountPercent: number;
  rating: number | undefined;
  restaurantUid: string;
  restaurantName: string;
  distanceKm: number | undefined;
  etaMin: number | undefined;
  etaMax: number | undefined;
  promoTagline: string;
}

export interface DishDealsResult {
  deals: DishDeal[];
  fetchedAt: string;
}

export interface OrderItemSummary {
  uid: string;
  name: string;
  quantity: number;
  unitPriceIdr: number;
  variants: string[];
}

export interface OrderSummary {
  orderNumber: string;
  outletUid: string;
  outletName: string;
  createdAt: string | undefined;
  statusLabel: string;
  totalAmountIdr: number;
  destinationArea: string | undefined;
  items: OrderItemSummary[];
}

export interface OrderHistoryResult {
  orders: OrderSummary[];
  totalReturned: number;
  fetchedAt: string;
}

export interface RestaurantFrequency {
  outletUid: string;
  outletName: string;
  orderCount: number;
  lastOrderedAt: string | undefined;
  avgSpendIdr: number;
  favoriteItems: string[];
}

export type MealPeriod = "breakfast" | "lunch" | "afternoon" | "dinner" | "late_night";

export interface MealTimeHabit {
  period: MealPeriod;
  orderCount: number;
  avgSpendIdr: number;
  topKeywords: string[];
  topRestaurants: string[];
}

export interface TasteProfile {
  ordersAnalyzed: number;
  currentMealPeriod: MealPeriod;
  avgOrderIdr: number;
  medianOrderIdr: number;
  minOrderIdr: number;
  maxOrderIdr: number;
  topRestaurants: RestaurantFrequency[];
  recentItems7d: string[];
  recentOutlets7d: string[];
  topKeywords: string[];
  mealTimeHabits: MealTimeHabit[];
  fetchedAt: string;
}

export interface RecommendationItem {
  outlet: OutletSummary;
  reasonTags: string[];
  orderedBeforeCount: number;
  daysSinceLastOrder: number | undefined;
  matchingDeals: DishDeal[];
}

export interface RecommendationTasteContext {
  currentMealPeriod: MealPeriod;
  medianOrderIdr?: number;
  topKeywords?: string[];
  currentPeriodKeywords?: string[];
  recentOutlets7d?: string[];
}

export interface RecommendationResult {
  recommendations: RecommendationItem[];
  personalizationSource: string;
  tasteContext: RecommendationTasteContext;
  notes: string[];
  fetchedAt: string;
}

export const CheckoutVariantSelectionSchema = z.object({
  variantUid: z.string().min(1).describe("Variant group UID from the restaurant menu."),
  optionUid: z.string().min(1).describe("Selected option UID inside that variant group."),
});

export type CheckoutVariantSelection = z.infer<typeof CheckoutVariantSelectionSchema>;

export const CheckoutItemRequestSchema = z.object({
  itemUid: z.string().min(1).describe("Menu item UID from gofood_get_menu."),
  quantity: z.number().int().min(1).default(1).describe("Item quantity."),
  variants: z
    .array(CheckoutVariantSelectionSchema)
    .default([])
    .describe("Optional explicit variant selections; required groups auto-pick cheapest available if omitted."),
  notes: z.string().default("").describe("Optional kitchen/preparation note."),
});

export type CheckoutItemRequest = z.infer<typeof CheckoutItemRequestSchema>;

export interface PricedCheckoutItem {
  itemUid: string;
  name: string;
  quantity: number;
  unitPriceIdr: number;
  lineTotalIdr: number;
  variants: string[];
}

export interface DiscountApplied {
  uid: string;
  title: string;
  totalDiscountIdr: number;
  cartDiscountIdr: number;
  deliveryDiscountIdr: number;
}

export interface DeliveryOptionEstimate {
  optionType: string;
  enabled: boolean;
  disableReason: string | undefined;
  etaMinutes: number | undefined;
  paymentMethods: string[];
  subtotalIdr: number;
  outletFeeIdr: number;
  deliveryFeeOriginalIdr: number;
  deliveryFeeFinalIdr: number;
  platformFeeIdr: number;
  otherFeeIdr: number;
  totalSavingsIdr: number;
  totalCostIdr: number;
  discounts: DiscountApplied[];
  subscriptionApplied: boolean;
  subscriptionHint: string | undefined;
}

export interface CheckoutEstimate {
  outletUid: string;
  outletName: string;
  distanceKm: number | undefined;
  deliverable: boolean;
  itemsPriced: PricedCheckoutItem[];
  assumedVariants: string[];
  baselineTotalCostIdr: number;
  bestTotalCostIdr: number;
  bestSavingsIdr: number;
  deliveryOptions: DeliveryOptionEstimate[];
  fetchedAt: string;
}

export interface ProviderStatus {
  provider: string;
  authenticated: boolean;
  profileExists: boolean;
  mode: string;
  detail: string;
}
