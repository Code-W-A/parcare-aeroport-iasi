import { formatPlate, validPlate, plateError, plateKey } from "../license-plate";
import {
  detailErrors,
  cleanDetails,
  billingOnly,
  emptyDetails,
  staffOptionalFields,
  type CustomerDetails,
  type DetailField,
} from "../booking-details";
import { createHash } from "node:crypto";
import { Timestamp } from "firebase-admin/firestore";
import { z } from "zod";
import { ApiError } from "../access";
import { calendarDays, hasPriceTable, listPriceBani, percentOfBani, priceTableProblems } from "../tariff";
import type {
  BookingConfig,
  BookingInput,
  BookingRecord,
  LoyaltyRecord,
  Pricing,
} from "../contracts";
export const hash = (value: unknown) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const defaultConfig: BookingConfig = {
  revision: 0,
  configured: false,
  timeZone: "Europe/Bucharest",
  currency: "RON",
  dailyRateBani: 0,
  requestsEnabled: false,
  loyaltyEnabled: false,
  pointsPerDay: 0,
  benefitThreshold: 100,
  benefitPercent: 10,
  arrivalReminderMinutes: 1440,
  departureReminderMinutes: 30,
};
export const phoneSchema = z
  .string()
  .trim()
  .min(9)
  .max(32)
  .regex(/^\+?[\d ()-]+$/)
  .refine((v) => /^\d{9,15}$/.test(v.replace(/\D/g, "")));
export const configSchema = z
  .object({
    operatorPhone: z.union([z.literal(""), phoneSchema]).optional(),
    privacyPolicyUrl: z.union([z.literal(""), z.url({ protocol: /^https$/ }).max(2048)]).optional(),
    capacity: z.number().int().min(1).max(100000).optional(),
    onlineDiscountPercent: z.number().int().min(0).max(100).default(0),
    atParkingDiscountPercent: z.number().int().min(0).max(100).default(0),
    // Omitted by an admin page older than the table: the saved table stays.
    priceTableBani: z.array(z.number()).optional(),
    loyaltyVersion: z.union([z.literal(1), z.literal(2)]).optional(),
    reservationsPerFreeDay: z.number().int().min(1).max(100).default(4),
    expectedRevision: z.number().int().nonnegative(),
    dailyRateBani: z.number().int().min(1).max(100_000_000),
    requestsEnabled: z.boolean(),
    loyaltyEnabled: z.boolean(),
    pointsPerDay: z.number().int().min(0).max(10_000),
    benefitThreshold: z.number().int().min(1).max(1_000_000),
    benefitPercent: z.number().int().min(1).max(100),
    arrivalReminderMinutes: z.number().int().min(0).max(10080),
    departureReminderMinutes: z.number().int().min(0).max(1440),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.priceTableBani === undefined) return;
    for (const problem of priceTableProblems(value.priceTableBani))
      ctx.addIssue({
        code: "custom",
        path: ["priceTableBani", ...(problem.day ? [problem.day - 1] : [])],
        message: problem.message,
      });
  });
const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
export const periodSchema = z.object({
  arrival: localDate,
  departure: localDate,
});
const billingFields = {
    billingType: z.enum(["individual", "company"]),
    address: z.string().trim().max(300),
    country: z.string().trim().max(100),
    county: z.string().trim().max(100),
    city: z.string().trim().max(100),
    postalCode: z.string().trim().max(32).default(""),
    company: z.string().trim().max(200),
    companyVAT: z.string().trim().max(50),
    companyReg: z.string().trim().max(100),
    companyAddress: z.string().trim().max(300),
};
// Staff may register a client who gave no email.
const optionalEmail = z.string().trim().toLowerCase().max(254)
  .refine((value) => !value || z.string().email().safeParse(value).success);
const detailsSchema = <Email extends z.ZodType<string>>(
  email: Email,
  optional: readonly DetailField[] = [],
) => z
  .object({
    firstName: z.string().trim().max(100),
    lastName: z.string().trim().max(100),
    email,
    numberOfPersons: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    carModel: z.string().trim().max(100),
    carType: z.string().trim().max(100),
    ...billingFields,
    orderNotes: z.string().trim().max(1000),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const [key, message] of Object.entries(detailErrors(value as CustomerDetails, optional)))
      ctx.addIssue({ code: "custom", path: [key], message });
  })
  .transform((value) => cleanDetails(value as CustomerDetails));
export const customerDetailsSchema = detailsSchema(z.string().trim().email().max(254));
export const staffDetailsSchema = detailsSchema(optionalEmail, staffOptionalFields);
export const customerProfileSchema = z.object({
  firstName: z.string().trim().min(1).max(100),
  lastName: z.string().trim().min(1).max(100),
  email: optionalEmail,
  phone: phoneSchema,
  savedBilling: z.object(billingFields).strict(),
  cars: z.array(z.object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
    plate: z.string().refine(validPlate, plateError).transform(formatPlate),
    model: z.string().trim().min(1).max(100),
    type: z.string().trim().min(1).max(100),
  }).strict()).min(1).max(50),
  preferredCarId: z.string(),
}).strict().superRefine((value, ctx) => {
  const car = value.cars[0];
  const details = {
    ...emptyDetails("", value.email, value.savedBilling),
    firstName: value.firstName,
    lastName: value.lastName,
    carModel: car?.model || "",
    carType: car?.type || "",
  };
  if (new Set(value.cars.map((item) => plateKey(item.plate))).size !== value.cars.length ||
      new Set(value.cars.map((item) => item.id)).size !== value.cars.length)
    ctx.addIssue({ code: "custom", path: ["cars"], message: "Fiecare mașină trebuie să aibă un număr de înmatriculare unic." });
  if (!value.cars.some((item) => item.id === value.preferredCarId))
    ctx.addIssue({ code: "custom", path: ["preferredCarId"], message: "Selectează mașina preferată." });
  for (const [field, message] of Object.entries(detailErrors(details, staffOptionalFields)))
    ctx.addIssue({ code: "custom", path: [field], message });
}).transform((value) => ({
  ...value,
  savedBilling: billingOnly({ ...emptyDetails("", value.email), ...value.savedBilling }),
}));
export const inputSchema = periodSchema.extend({
  paymentMethod: z.enum(["online", "at_parking"]).optional(),
  customerDetails: customerDetailsSchema.optional(),
  savedCarId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,128}$/)
    .optional(),
  name: z.string().trim().min(3).max(100),
  phone: phoneSchema,
  licensePlate: z.string().refine(validPlate, plateError).transform(formatPlate),
  flight: z.string().trim().max(100).default(""),
});
export const staffInputSchema = inputSchema.extend({
  customerDetails: staffDetailsSchema,
});
export const revisionSchema = z.number().int().positive();
export function localTime(date: Date) {
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Bucharest",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
  return parts.replace(" ", "T");
}
// Reject invalid dates, skipped spring hours and ambiguous autumn hours explicitly.
export function localInstant(value: string): Timestamp {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value))
    throw new ApiError(400, "VALIDATION_ERROR", "Data sau ora este invalidă.");
  const wall = Date.parse(value + "Z");
  const candidates = [2, 3]
    .map((offset) => wall - offset * 3600_000)
    .filter((ms) => Number.isFinite(ms) && localTime(new Date(ms)) === value);
  if (candidates.length !== 1)
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "Ora aleasă este invalidă sau ambiguă la schimbarea orei. Alege altă oră.",
    );
  return Timestamp.fromMillis(candidates[0]);
}
export function period(input: { arrival: string; departure: string }) {
  const arrivalAt = localInstant(input.arrival),
    departureAt = localInstant(input.departure);
  const duration = departureAt.toMillis() - arrivalAt.toMillis();
  if (duration <= 0 || duration > 366 * 86400_000)
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "Plecarea trebuie să fie după sosire; durata maximă este un an.",
    );
  const arrivalDay = input.arrival.slice(0, 10),
    departureDay = input.departure.slice(0, 10);
  return {
    arrivalAt,
    departureAt,
    arrivalDay,
    departureDay,
    days: calendarDays(arrivalDay, departureDay),
  };
}
export function pricing(
  input: { arrival: string; departure: string },
  config: BookingConfig,
  percent = 0,
): Pricing {
  if (
    !config.configured ||
    (!hasPriceTable(config) && !(config.dailyRateBani > 0))
  )
    throw new ApiError(
      409,
      "CONFLICT",
      "Tarifele trebuie configurate de administrator.",
    );
  const { days } = period(input);
  const subtotalBani = listPriceBani(days, config);
  const discountBani = percentOfBani(subtotalBani, percent);
  return {
    manualAdjustmentBani: 0,
    discountPercent: percent,
    days,
    // The stay's average price per day: the configured rate when there is no table.
    dailyRateBani: Math.round(subtotalBani / days),
    subtotalBani,
    discountBani,
    totalBani: subtotalBani - discountBani,
    configRevision: config.revision,
  };
}
export function normalize(value: string) {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}
// Search input: like normalize(), but a +40 / 0040 / 40… phone becomes the stored 0… form.
export function searchTerm(raw: string) {
  const value = raw.trim(), key = normalize(value);
  if (!/^[\d +()-]+$/.test(value)) return key;
  if (/^(\+|00)\s*40/.test(value)) return "0" + key.replace(/^(00)?40/, "");
  return key.length === 11 && key.startsWith("40") ? "0" + key.slice(2) : key;
}
export function prefixes(...values: string[]) {
  const set = new Set<string>();
  for (const raw of values)
    for (const value of [raw, ...raw.split(/\s+/)]) {
      const s = normalize(value).slice(0, 100);
      for (let n = 2; n <= Math.min(24, s.length); n++) set.add(s.slice(0, n));
    }
  return [...set].slice(0, 500);
}
export function iso(value: unknown): string | null {
  return value instanceof Timestamp
    ? value.toDate().toISOString()
    : typeof value === "string"
      ? value
      : null;
}
export function bookingDto(
  id: string,
  data: FirebaseFirestore.DocumentData,
): BookingRecord {
  const {
    searchPrefixes,
    loyaltyAwarded,
    loyaltyPoints,
    benefitId,
    stripePaymentIntentId,
    paymentHoldExpiresAt,
    ...rest
  } = data;
  return {
    ...rest,
    id,
    licensePlate: formatPlate(data.licensePlate || ""),
    arrivalAt: iso(data.arrivalAt),
    departureAt: iso(data.departureAt),
    arrivedAt: iso(data.arrivedAt),
    departedAt: iso(data.departedAt),
    createdAt: iso(data.createdAt),
    updatedAt: iso(data.updatedAt),
  } as BookingRecord;
}
export function emptyCustomer(
  id: string,
  input: Pick<BookingInput, "name" | "phone">,
  ownerUid: string | null,
  email = "",
): LoyaltyRecord {
  return {
    id,
    ownerUid,
    name: input.name,
    phone: input.phone,
    email,
    points: 0,
    reservationCount: 0,
    revision: 0,
    benefitId: null,
    benefitPercent: 0,
    benefitStatus: "none",
    reservedBookingId: null,
  };
}
export function assertRevision(actual: number, expected: number) {
  if (actual !== expected)
    throw new ApiError(
      409,
      "CONFLICT",
      "Datele au fost modificate între timp. Reîncarcă versiunea actuală; modificările tale sunt păstrate.",
    );
}
