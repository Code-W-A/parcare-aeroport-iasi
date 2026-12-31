import type { BillingDetails, CustomerDetails } from "./booking-details";
import type { StayTimes } from "./stay-times";
/** Stage 1 API contract. Money, bookings and loyalty mutations arrive in stage 2. */
export type SavedCar = { id: string; plate: string; model: string; type: string };
export type GuestProfile = {
  emailVerified?: boolean;
  firstName?: string;
  lastName?: string;
  cars?: SavedCar[];
  preferredCarId?: string | null;
  lastUsedCarId?: string | null;
  lastPersons?: number;
  uid: string;
  kind: "guest";
  savedBilling?: BillingDetails | null;
  email: string;
  phone: string;
  name: string;
  licensePlate: string;
  revision: number;
  updatedAt: string;
};
export type CustomerProfileInput = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  savedBilling: BillingDetails;
  cars: SavedCar[];
  preferredCarId: string;
};

export type CustomerProfile = Omit<CustomerProfileInput, "savedBilling" | "preferredCarId"> & {
  savedBilling: BillingDetails | null;
  preferredCarId: string | null;
  customerRevision: number;
  profileRevision: number | null;
  complete: boolean;
};

export type StaffSession = {
  uid: string;
  role: "admin" | "operator";
  email: string | null;
};
export type ApiErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "VALIDATION_ERROR"
  | "NOT_FOUND"
  | "CONFLICT"
  | "UNAVAILABLE";

export type BookingStatus = "requested" | "pending_payment" | "confirmed" | "cancelled";
export type PaymentStatus = "unpaid" | "paid_at_site" | "paid_online";
export type MovementStatus = "waiting" | "parked" | "departed";
export type BookingEdit = Pick<BookingInput, "arrival" | "departure" | "licensePlate"> & { expectedRevision: number };
export type BookingEditPreview = { totalBani: number; returnsFreeDay: boolean; freeDaysReturned?: number; token: string };
export type BookingConfig = {
  operatorPhone?: string;
  privacyPolicyUrl?: string;
  loyaltyVersion?: 1 | 2;
  reservationsPerFreeDay?: number;
  capacity?: number;
  onlineDiscountPercent?: number;
  atParkingDiscountPercent?: number;
  /**
   * Total price in bani of a stay of 1, 2, … 30 calendar days (index 0 is one day), before
   * discounts. Each day past the last row costs dailyRateBani (tariff.ts). Absent until
   * an administrator saves a table: then every day costs dailyRateBani.
   */
  priceTableBani?: number[];
  revision: number;
  configured: boolean;
  timeZone: "Europe/Bucharest";
  currency: "RON";
  /** Price of one day without a table; with one, what each day past the table costs, set by the admin. */
  dailyRateBani: number;
  requestsEnabled: boolean;
  loyaltyEnabled: boolean;
  pointsPerDay: number;
  benefitThreshold: number;
  benefitPercent: number;
  arrivalReminderMinutes: number;
  departureReminderMinutes: number;
};
export type Pricing = {
  freeDaysApplied?: number;
  totalBeforeLoyaltyBani?: number;
  discountSource?: "method" | "loyalty" | "none";
  manualAdjustmentBani: number;
  discountPercent: number;
  days: number;
  dailyRateBani: number;
  subtotalBani: number;
  discountBani: number;
  totalBani: number;
  configRevision: number;
};
export type Quote = Pricing & {
  freeDayApplied?: boolean;
  expiresAt: string;
  configRevision: number;
  benefitRevision: number;
  benefitId: string | null;
  arrival: string;
  departure: string;
};
export type BookingInput = {
  paymentMethod?: "online" | "at_parking";
  savedCarId?: string;
  customerDetails?: CustomerDetails;
  name: string;
  phone: string;
  licensePlate: string;
  flight: string;
  arrival: string;
  departure: string;
};
export type BookingRecord = BookingInput & Pick<StayTimes, "arrivalEstimated" | "departureEstimated"> & {
  loyaltyV2?: { enabled: boolean; threshold: number; freeDay: "none" | "reserved" | "consumed" | "returned"; freeDaysApplied?: number; awarded: boolean; reversed: boolean; methodDiscount: number };
  id: string;
  code: string;
  ownerUid: string | null;
  customerId: string;
  source: "app" | "manual" | "website";
  /** Number of the WooCommerce order behind a website booking. */
  websiteOrder?: string;
  /** Take-off and landing as the client typed them on the site; not the hours at the car park. */
  flightHours?: { takeoff: string; landing: string };
  cancellationRequest?: { status: "pending" | "approved" | "rejected"; reason: string; response?: string };
  bookingStatus: BookingStatus;
  paymentStatus: PaymentStatus;
  movementStatus: MovementStatus;
  arrivalAt: string;
  departureAt: string;
  arrivalDay: string;
  departureDay: string;
  arrivedAt: string | null;
  departedAt: string | null;
  createdAt: string;
  updatedAt: string;
  pricing: Pricing;
  revision: number;
  paidAmountBani: number;
  priceDifferenceBani: number;
};
/** What the Next.js webhook reads from a WooCommerce order of the public site. */
export type WebsiteBooking = {
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  licensePlate: string;
  numberOfPersons: number;
  /** Calendar days in Iași, YYYY-MM-DD. The site asks for no hours at the car park. */
  arrivalDay: string;
  departureDay: string;
  /** Flight hours exactly as typed. */
  takeoff: string;
  landing: string;
  address: string;
  country: string;
  city: string;
  postalCode: string;
  notes: string;
  paymentMethod: "online" | "at_parking";
  paid: boolean;
  /** What the site charged; never recalculated with our tariff. */
  totalBani: number;
  /** Partial refunds made on the site; a full refund cancels the order. */
  refundedBani: number;
};
export type WebsiteOrder = {
  orderId: string;
  orderNumber: string;
  modifiedAt: string;
  state: "active" | "cancelled";
  /** Why it was cancelled, or why the booking cannot be read and needs a person. */
  reason: string;
  booking: WebsiteBooking | null;
};
export type WebsiteOrderResult = {
  result: "created" | "updated" | "cancelled" | "unchanged" | "attention" | "ignored";
  code?: string;
};
export type FreeDayState = { points: number; progress: number; available: number; reserved: number; debt: number };
export type LoyaltyRecord = {
  freeDays?: FreeDayState;
  legacyLoyalty?: { points: number; benefitStatus: string };
  id: string;
  ownerUid: string | null;
  name: string;
  phone: string;
  email: string;
  points: number;
  reservationCount: number;
  revision: number;
  benefitId: string | null;
  benefitPercent: number;
  benefitStatus: "none" | "available" | "reserved" | "consumed";
  reservedBookingId: string | null;
};
export type NotificationMeta = {
  sequence: number;
  unread: number;
  readThrough: number;
};
export type NotificationRecord = {
  id: string;
  bookingId: string;
  title: string;
  message: string;
  sequence: number;
  createdAt: string;
  readAt: string | null;
};
export type ReportMovement = {
  id: string;
  bookingId: string;
  code: string;
  kind: "arrival" | "departure";
  scheduledAt: string;
  scheduledLocal: string;
  /** The scheduled hour is technical: only the day is known. */
  estimated?: boolean;
  actualAt: string | null;
  name: string;
  phone: string;
  licensePlate: string;
  paymentStatus: PaymentStatus;
  amountBani: number;
};
export type Page<T> = { items: T[]; nextCursor: string | null; asOf?: string };
export type AuditRecord = {
  id: string;
  actorUid: string;
  action: string;
  reason: string;
  createdAt: string;
};

export type MobileUpdateRule = {
  enabled: boolean;
  minimumBuild: string;
  storeUrl: string;
};

export type MobileUpdatePolicy = {
  revision: number;
  ios: MobileUpdateRule;
  android: MobileUpdateRule;
};
