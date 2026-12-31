import { matchingGuest } from "../email-verification";
import { formatPlate, plateKey } from "../license-plate";
import { billingOnly, cleanDetails, emptyDetails } from "../booking-details";
import { createHash, randomUUID } from "node:crypto";
import {
  FieldValue,
  Timestamp,
  getFirestore,
  type Transaction,
} from "firebase-admin/firestore";
import { ApiError } from "../access";
import type {
  BookingConfig,
  BookingEdit,
  BookingEditPreview,
  BookingInput,
  BookingRecord,
  GuestProfile,
  CustomerProfile,
  CustomerProfileInput,
  SavedCar,
  LoyaltyRecord,
  NotificationMeta,
  Quote,
} from "../contracts";
import {
  assertRevision,
  customerProfileSchema,
  staffDetailsSchema,
  bookingDto,
  defaultConfig,
  emptyCustomer,
  hash,
  localInstant,
  period,
  prefixes,
  pricing,
} from "./domain";
import {
  initializeFreeDays,
  zeroFreeDays,
  allocatedFreeDays,
  earnDay,
  reverseDay,
} from "./free-days";
import { billableAfterFreeDays, percentOfBani } from "../tariff";
import {
  estimatesAfter,
  isEstimated,
  lateAfter,
  shownTime,
  type StayKind,
  type StayTimes,
} from "../stay-times";
import { stripeLiveMode } from "./stripe-client";
const db = () => getFirestore();
export function assertNotDeleting(snapshot: FirebaseFirestore.DocumentSnapshot) {
  if (snapshot.get("deletionInProgress"))
    throw new ApiError(409, "CONFLICT", "Ștergerea definitivă este în curs.");
}
export const configRef = () => db().doc("publicConfig/booking");
export async function getConfig(): Promise<BookingConfig> {
  const s = await configRef().get();
  return s.exists
    ? ({ ...defaultConfig, ...s.data() } as BookingConfig)
    : defaultConfig;
}
export function commandRef(
  actor: string,
  scope: string,
  key: string | undefined,
) {
  if (!key || !/^[A-Za-z0-9_-]{8,128}$/.test(key))
    throw new ApiError(
      400,
      "VALIDATION_ERROR",
      "Cheia operațiunii lipsește sau este invalidă.",
    );
  return db().doc(`idempotency/${hash([actor, scope, key])}`);
}
export async function ownedCustomer(tx: Transaction, uid: string) {
  const canonical = await tx.get(db().doc(`customers/guest_${uid}`));
  if (canonical.exists) {
    if (canonical.get("ownerUid") !== uid)
      throw new ApiError(409, "CONFLICT", "Fișa clientului are o asociere nevalidă.");
    return canonical;
  }
  const owned = await tx.get(
    db().collection("customers").where("ownerUid", "==", uid).limit(2),
  );
  if (owned.size > 1)
    throw new ApiError(409, "CONFLICT", "Contul are mai mulți clienți. Verifică fișele existente.");
  return owned.docs[0];
}
async function customerIdForGuest(uid: string) {
  const guestId = `guest_${uid}`;
  const owned = await db()
    .collection("customers")
    .where("ownerUid", "==", uid)
    .limit(2)
    .get();
  if (owned.empty || owned.docs.some((doc) => doc.id === guestId)) return guestId;
  return owned.size === 1 ? owned.docs[0].id : guestId;
}
function priceWithFreeDays(input: { arrival: string; departure: string }, config: BookingConfig, methodDiscount: number, available: number) {
  const base = pricing(input, config, methodDiscount);
  const freeDaysApplied = methodDiscount < 100 ? Math.min(base.days, available) : 0;
  // A free day is worth the stay's average price per day; the method discount follows.
  const billableBani = billableAfterFreeDays(base.subtotalBani, base.days, freeDaysApplied);
  const totalBani = billableBani - percentOfBani(billableBani, methodDiscount);
  return {
    ...base,
    totalBani,
    discountBani: base.subtotalBani - totalBani,
    discountSource: freeDaysApplied ? "loyalty" as const : methodDiscount ? "method" as const : "none" as const,
    freeDaysApplied,
    totalBeforeLoyaltyBani: base.totalBani,
  };
}

export async function quoteFor(
  uid: string,
  input: {
    arrival: string;
    departure: string;
    applyBenefit: boolean;
    paymentMethod?: "online" | "at_parking";
  },
): Promise<Quote> {
  const [config, customerSnap] = await Promise.all([
    getConfig(),
    db().doc(`customers/${await customerIdForGuest(uid)}`).get(),
  ]);
  const customer = customerSnap.data() as LoyaltyRecord | undefined;
  if (config.loyaltyVersion === 2) {
    const method =
      input.paymentMethod === "online"
        ? config.onlineDiscountPercent || 0
        : config.atParkingDiscountPercent || 0;
    const price = priceWithFreeDays(input, config, method, config.loyaltyEnabled ? customer?.freeDays?.available ?? 0 : 0);
    return {
      ...price,
      freeDayApplied: price.freeDaysApplied > 0,
      arrival: input.arrival,
      departure: input.departure,
      benefitRevision: customer?.revision || 0,
      benefitId: null,
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    };
  }
  const available =
    config.loyaltyEnabled && customer?.benefitStatus === "available";
  if (input.applyBenefit && !available)
    throw new ApiError(409, "CONFLICT", "Beneficiul nu mai este disponibil.");
  return {
    ...pricing(
      input,
      config,
      Math.max(
        input.paymentMethod === "online"
          ? config.onlineDiscountPercent || 0
          : config.atParkingDiscountPercent || 0,
        input.applyBenefit ? customer!.benefitPercent : 0,
      ),
    ),
    arrival: input.arrival,
    departure: input.departure,
    benefitRevision: customer?.revision || 0,
    benefitId:
      input.applyBenefit &&
      customer!.benefitPercent >
        (input.paymentMethod === "online"
          ? config.onlineDiscountPercent || 0
          : config.atParkingDiscountPercent || 0)
        ? customer!.benefitId
        : null,
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  };
}
export async function saveConfig(
  actor: string,
  input: Omit<
    BookingConfig,
    "configured" | "revision" | "currency" | "timeZone"
  > & { expectedRevision: number },
  key: string | undefined,
) {
  const ref = commandRef(actor, "config", key),
    fingerprint = hash(input);
  return db().runTransaction(async (tx) => {
    const [seen, snapshot] = await tx.getAll(ref, configRef());
    if (seen.exists) {
      if (seen.get("fingerprint") !== fingerprint)
        throw new ApiError(
          409,
          "CONFLICT",
          "Cheia a fost folosită pentru alte date.",
        );
      return seen.get("result") as BookingConfig;
    }
    const actual = snapshot.exists
      ? (snapshot.data() as BookingConfig)
      : defaultConfig;
    assertRevision(actual.revision, input.expectedRevision);
    if (actual.loyaltyVersion === 2 && input.loyaltyVersion !== 2)
      throw new ApiError(
        409,
        "CONFLICT",
        "Programul nou nu poate fi retrogradat.",
      );
    const { expectedRevision, ...fields } = input;
    // A body without a table (an admin page older than tables) keeps the saved one.
    const priceTableBani = fields.priceTableBani ?? actual.priceTableBani;
    const result: BookingConfig = {
      ...actual,
      ...fields,
      // With a table, dailyRateBani is what each day past it costs, as the admin set it.
      ...(priceTableBani?.length ? { priceTableBani } : {}),
      configured: true,
      revision: actual.revision + 1,
      currency: "RON",
      timeZone: "Europe/Bucharest",
    };
    if (!result.priceTableBani?.length) delete result.priceTableBani;
    tx.set(configRef(), result);
    tx.create(ref, { fingerprint, result, createdAt: Timestamp.now() });
    tx.create(db().collection("configurationAudit").doc(), {
      actorUid: actor,
      createdAt: Timestamp.now(),
      revision: result.revision,
      action: "settings",
    });
    return result;
  });
}
// Read notification metadata before any writes; deterministic IDs make retries harmless.
export async function prepareNotices(
  tx: Transaction,
  ownerUid: string | null,
  includeStaff: boolean,
  event: string,
  bookingId: string,
  title: string,
  message: string,
) {
  const recipients = new Set<string>();
  if (ownerUid) recipients.add(ownerUid);
  if (includeStaff) {
    const staff = await tx.get(
      db().collection("staffAccess").where("enabled", "==", true).limit(51),
    );
    if (staff.size > 50)
      throw new ApiError(
        503,
        "UNAVAILABLE",
        "Lista destinatarilor trebuie configurată pentru o echipă mai mare.",
      );
    staff.docs.forEach((s) => recipients.add(s.id));
  }
  const refs = [...recipients].map((uid) =>
    db().doc(`users/${uid}/meta/notifications`),
  );
  const metadata = refs.length ? await tx.getAll(...refs) : [];
  return () =>
    metadata.forEach((s, index) => {
      const meta = (s.data() || {
        sequence: 0,
        unread: 0,
        readThrough: 0,
      }) as NotificationMeta;
      const sequence = meta.sequence + 1,
        ref = refs[index];
      tx.set(ref, { ...meta, sequence, unread: meta.unread + 1 });
      tx.create(ref.parent.parent!.collection("notifications").doc(event), {
        bookingId,
        title,
        message,
        sequence,
        createdAt: Timestamp.now(),
        readAt: null,
      });
    });
}
export function projection(
  tx: Transaction,
  id: string,
  old: FirebaseFirestore.DocumentData | null,
  next: FirebaseFirestore.DocumentData | null,
) {
  const eligible = (b: FirebaseFirestore.DocumentData | null) =>
    b?.bookingStatus === "confirmed";
  const delta = new Map<string, { arrivals: number; departures: number }>();
  for (const [b, sign] of [
    [old, -1],
    [next, 1],
  ] as const)
    if (b && eligible(b)) {
      const a = delta.get(b.arrivalDay) || { arrivals: 0, departures: 0 };
      a.arrivals += sign;
      delta.set(b.arrivalDay, a);
      const d = delta.get(b.departureDay) || { arrivals: 0, departures: 0 };
      d.departures += sign;
      delta.set(b.departureDay, d);
    }
  for (const [day, d] of delta)
    if (d.arrivals || d.departures)
      tx.set(
        db().doc(`dailyStats/${day}`),
        {
          arrivals: FieldValue.increment(d.arrivals),
          departures: FieldValue.increment(d.departures),
        },
        { merge: true },
      );
  const parked = (b: FirebaseFirestore.DocumentData | null) =>
    eligible(b) && b?.movementStatus === "parked" ? 1 : 0;
  if (parked(next) !== parked(old))
    tx.set(
      db().doc("liveStats/parking"),
      { parked: FieldValue.increment(parked(next) - parked(old)) },
      { merge: true },
    );
  for (const kind of ["arrival", "departure"] as const) {
    if (!next) {
      tx.delete(db().doc(`movements/${id}_${kind}`));
      continue;
    }
    const local = next[kind],
      at = next[`${kind}At`];
    tx.set(db().doc(`movements/${id}_${kind}`), {
      bookingId: id,
      code: next.code,
      kind,
      active: eligible(next),
      scheduledAt: at,
      scheduledLocal: local,
      ...(next[`${kind}Estimated`] ? { estimated: true } : {}),
      actualAt: kind === "arrival" ? next.arrivedAt : next.departedAt,
      name: next.name,
      phone: next.phone,
      licensePlate: next.licensePlate,
      paymentStatus: next.paymentStatus,
      amountBani: next.pricing.totalBani,
      revision: next.revision,
    });
  }
}
export function customerWrite(tx: Transaction, customer: LoyaltyRecord) {
  tx.set(db().doc(`customers/${customer.id}`), {
    ...customer,
    searchPrefixes: prefixes(customer.name, customer.phone, customer.email),
  });
  if (customer.ownerUid)
    tx.set(db().doc(`users/${customer.ownerUid}/meta/loyalty`), customer);
}
export async function registerCustomer(
  actor: string,
  input: CustomerProfileInput,
  key: string | undefined,
) {
  const idem = commandRef(actor, "register-customer", key);
  const fingerprint = hash(input);
  return db().runTransaction(async (tx) => {
    const seen = await tx.get(idem);
    if (seen.exists) {
      if (seen.get("fingerprint") !== fingerprint)
        throw new ApiError(409, "CONFLICT", "Cheia a fost folosită pentru alt client.");
      return seen.get("result") as { customer: LoyaltyRecord; created: boolean };
    }
    const [guest, matches] = await Promise.all([
      // Clients without an email have nothing in common: never match them to each other.
      input.email ? matchingGuest(tx, input.email) : null,
      input.email
        ? tx.get(db().collection("customers").where("email", "==", input.email).limit(2))
        : null,
    ]);
    if (guest) assertNotDeleting(guest);
    const owned = guest ? await ownedCustomer(tx, guest.id) : undefined;
    const sameEmail = matches?.docs || [];
    if (sameEmail.length > 1 || (owned && sameEmail.length === 1 && sameEmail[0].id !== owned.id))
      throw new ApiError(409, "CONFLICT", "Există mai multe fișe pentru acest email. Alege clientul din rezultate.");
    const existing = owned || sameEmail[0];
    if (existing) {
      assertNotDeleting(existing);
      const { searchPrefixes, profile, ...data } = existing.data()!;
      const result = { customer: { ...data, id: existing.id } as LoyaltyRecord, created: false };
      tx.create(idem, { fingerprint, result, createdAt: Timestamp.now() });
      return result;
    }
    const id = guest ? `guest_${guest.id}` : `manual_${randomUUID()}`;
    const config = await tx.get(configRef());
    const name = guest?.get("name") || `${input.firstName} ${input.lastName}`;
    const empty = emptyCustomer(id, { name, phone: guest?.get("phone") || input.phone }, guest?.id || null, input.email);
    const loyalty = config.get("loyaltyVersion") === 2 ? initializeFreeDays(empty) : empty;
    const customer = guest ? loyalty : { ...loyalty, profile: customerProfileFields(input) };
    customerWrite(tx, customer);
    const result = { customer: loyalty, created: !guest };
    tx.create(idem, { fingerprint, result, createdAt: Timestamp.now() });
    return result;
  });
}
function customerProfileFields(input: CustomerProfileInput) {
  const { firstName, lastName, savedBilling, cars, preferredCarId } = input;
  return { firstName, lastName, savedBilling, cars, preferredCarId };
}

export async function resolveCustomerProfile(tx: Transaction, customer: FirebaseFirestore.DocumentSnapshot): Promise<CustomerProfile> {
  assertNotDeleting(customer);
  const ownerUid = customer.get("ownerUid") as string | null;
  const owner = ownerUid ? await tx.get(db().doc(`users/${ownerUid}`)) : null;
  if (ownerUid && (!owner?.exists || owner.get("kind") !== "guest"))
    throw new ApiError(409, "CONFLICT", "Profilul asociat clientului nu este disponibil.");
  const source = owner?.data() || customer.get("profile") || {};
  const legacy = emptyDetails(owner?.get("name") || customer.get("name") || "");
  const fields = {
    firstName: source.firstName || legacy.firstName,
    lastName: source.lastName || legacy.lastName,
    email: owner ? owner.get("email") || "" : customer.get("email") || "",
    phone: owner?.get("phone") || customer.get("phone") || "",
    savedBilling: source.savedBilling || null,
    cars: (source.cars || []).map((car: SavedCar) => ({ ...car, plate: formatPlate(car.plate || "") })),
    preferredCarId: source.preferredCarId || null,
  };
  return {
    ...fields,
    customerRevision: customer.get("revision") ?? 0,
    profileRevision: owner ? (owner.get("revision") ?? 0) : null,
    complete: customerProfileSchema.safeParse(fields).success,
  };
}

export async function updateCustomerProfile(
  actor: string, id: string, input: CustomerProfileInput,
  expected: { customerRevision: number; profileRevision: number | null },
  key: string | undefined,
) {
  const idem = commandRef(actor, `update-customer:${id}`, key);
  const fingerprint = hash([input, expected]);
  const ref = db().doc(`customers/${id}`);
  return db().runTransaction(async (tx) => {
    const [seen, customer] = await tx.getAll(idem, ref);
    if (seen.exists) {
      if (seen.get("fingerprint") !== fingerprint)
        throw new ApiError(409, "CONFLICT", "Cheia a fost folosită pentru alte date.");
      return seen.get("result") as { customer: LoyaltyRecord; profile: CustomerProfile };
    }
    if (!customer.exists) throw new ApiError(404, "NOT_FOUND", "Clientul nu există.");
    const current = await resolveCustomerProfile(tx, customer);
    if (current.customerRevision !== expected.customerRevision || current.profileRevision !== expected.profileRevision)
      throw new ApiError(409, "CONFLICT", "Fișa a fost modificată. Redeschide fișa pentru a vedea datele actuale.");
    const ownerUid = customer.get("ownerUid") as string | null;
    const ownerRef = ownerUid ? db().doc(`users/${ownerUid}`) : null;
    const owner = ownerRef ? await tx.get(ownerRef) : null;
    if (ownerUid && !input.email)
      throw new ApiError(400, "VALIDATION_ERROR", "Clientul are cont în aplicație. Emailul lui nu poate fi șters.");
    const identityRef = (email: string) => db().doc(`emailIdentities/${hashEmail(email)}`);
    if (input.email && (input.email !== current.email || input.email !== customer.get("email"))) {
      const [index, matches, users, previousIndex] = await Promise.all([
        tx.get(identityRef(input.email)),
        tx.get(db().collection("customers").where("email", "==", input.email).limit(2)),
        tx.get(db().collection("users").where("email", "==", input.email).limit(2)),
        owner && current.email ? tx.get(identityRef(current.email)) : null,
      ]);
      if ((index.exists && index.get("uid") !== ownerUid) ||
          matches.docs.some((match) => match.id !== id) || users.docs.some((match) => match.id !== ownerUid))
        throw new ApiError(409, "CONFLICT", "Emailul este asociat altui client.");
      if (ownerUid && input.email !== current.email) {
        tx.set(identityRef(input.email), { uid: ownerUid });
        if (previousIndex?.get("uid") === ownerUid) tx.delete(previousIndex.ref);
      }
    }
    const { profile: _profile, searchPrefixes: _prefixes, ...old } = customer.data()!;
    const name = `${input.firstName} ${input.lastName}`;
    const updated = { ...old, id, ownerUid: ownerUid || null, name, email: input.email,
      phone: input.phone, revision: current.customerRevision + 1 } as LoyaltyRecord;
    const fields = customerProfileFields(input);
    if (ownerRef) {
      const lastUsed = owner?.get("lastUsedCarId");
      tx.update(ownerRef, {
        ...fields, name, email: input.email, phone: input.phone,
        licensePlate: input.cars.find((car) => car.id === input.preferredCarId)!.plate,
        lastUsedCarId: input.cars.some((car) => car.id === lastUsed) ? lastUsed : null,
        revision: current.profileRevision! + 1, updatedAt: Timestamp.now(),
      });
    }
    customerWrite(tx, ownerRef ? updated : { ...updated, profile: fields } as LoyaltyRecord);
    const result = {
      customer: updated,
      profile: { ...input, customerRevision: updated.revision,
        profileRevision: current.profileRevision === null ? null : current.profileRevision + 1,
        complete: true },
    };
    tx.create(idem, { fingerprint, result, createdAt: Timestamp.now() });
    return result;
  });
}

function hashEmail(email: string) {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

/** Reminders of a stay without an agreed hour count from this hour of the day. */
const reminderHour = "09:00";
export function scheduleReminders(
  tx: Transaction,
  id: string,
  b: FirebaseFirestore.DocumentData,
  config: BookingConfig,
) {
  for (const kind of ["arrival", "departure"] as const) {
    const offset =
      kind === "arrival"
        ? config.arrivalReminderMinutes
        : config.departureReminderMinutes;
    const active =
      b.ownerUid &&
      b.bookingStatus === "confirmed" &&
      offset > 0 &&
      b.movementStatus !== "departed" &&
      (kind !== "arrival" || b.movementStatus === "waiting");
    tx.set(db().doc(`jobs/${id}_${kind}`), {
      bookingId: id,
      kind,
      revision: b.revision,
      status: active ? "pending" : "cancelled",
      dueAt: Timestamp.fromMillis(
        (b[`${kind}Estimated`]
          ? localInstant(`${b[`${kind}Day`]}T${reminderHour}`)
          : b[`${kind}At`]
        ).toMillis() - offset * 60_000,
      ),
    });
  }
}
const HOLD_MS = 15 * 60_000;
export function awardOnlineStay(
  booking: FirebaseFirestore.DocumentData,
  customer: LoyaltyRecord,
  config: BookingConfig,
  bookingId: string,
) {
  const beforePoints = customer.points || 0;
  booking.bookingStatus = "confirmed";
  booking.paymentStatus = "paid_online";
  booking.paidAmountBani = booking.pricing.totalBani;
  delete booking.paymentHoldExpiresAt;
  customer.reservationCount = (customer.reservationCount || 0) + 1;
  if (booking.loyaltyV2 && !booking.loyaltyV2.reversed && !booking.loyaltyV2.awarded) {
    const loyalty = { ...booking.loyaltyV2 };
    if (loyalty.freeDay === "reserved") {
      const count = allocatedFreeDays(loyalty);
      if (!customer.freeDays || customer.freeDays.reserved < count)
        throw new ApiError(409, "CONFLICT", "Ziua gratuită nu mai este rezervată.");
      customer.freeDays = { ...customer.freeDays, reserved: customer.freeDays.reserved - count };
      loyalty.freeDay = "consumed";
    }
    if (loyalty.enabled) {
      customer.freeDays = earnDay(customer.freeDays || zeroFreeDays(), loyalty.threshold);
      loyalty.awarded = true;
    }
    booking.loyaltyV2 = loyalty;
  }
  if (!booking.loyaltyV2) {
    const earned = booking.loyaltyEnabled ? booking.pricing.days * booking.pointsPerDay : 0;
    booking.loyaltyAwarded = true;
    booking.loyaltyPoints = earned;
    customer.points = beforePoints + earned;
    if (booking.benefitId) {
      if (customer.reservedBookingId !== bookingId || customer.benefitId !== booking.benefitId)
        throw new ApiError(409, "CONFLICT", "Rezervarea beneficiului nu mai este validă.");
      customer.benefitStatus = "consumed";
      customer.reservedBookingId = null;
    }
    if (
      config.loyaltyEnabled &&
      !["available", "reserved"].includes(customer.benefitStatus) &&
      beforePoints < config.benefitThreshold &&
      customer.points >= config.benefitThreshold
    ) {
      customer.benefitId = randomUUID();
      customer.benefitPercent = config.benefitPercent;
      customer.benefitStatus = "available";
    }
  }
}
export type CreateInput = BookingInput & {
  saveBilling?: boolean;
  applyBenefit?: boolean;
  configRevision?: number;
  benefitRevision?: number;
  expiresAt?: string;
  customerId?: string;
  manualTotalBani?: number;
  reason?: string;
};
export async function createBooking(
  actor: string,
  guest: boolean,
  input: CreateInput,
  key: string | undefined,
): Promise<{
  booking: BookingRecord;
  loyalty: LoyaltyRecord;
  profile?: GuestProfile;
}> {
  if (input.customerDetails)
    input = {
      ...input,
      name: `${input.customerDetails.firstName} ${input.customerDetails.lastName}`.trim(),
    };
  const idem = commandRef(actor, "create-booking", key),
    fingerprint = hash(input),
    ref = db().collection("bookings").doc();
  return db().runTransaction(async (tx) => {
    const seen = await tx.get(idem);
    if (seen.exists) {
      if (seen.get("fingerprint") !== fingerprint)
        throw new ApiError(
          409,
          "CONFLICT",
          "Cheia a fost folosită pentru altă rezervare.",
        );
      return seen.get("result");
    }
    const profile = guest ? await tx.get(db().doc(`users/${actor}`)) : null;
    if (profile) assertNotDeleting(profile);
    if (
      guest &&
      input.savedCarId &&
      !(profile?.get("cars") || []).some(
        (c: { id: string }) => c.id === input.savedCarId,
      )
    )
      throw new ApiError(
        409,
        "CONFLICT",
        "Mașina selectată nu mai este salvată. Alege o mașină din listă.",
      );
    if (guest && !profile?.exists)
      throw new ApiError(409, "CONFLICT", "Completează întâi profilul guest.");
    const contactEmail = input.customerDetails?.email?.toLowerCase().trim() || "";
    if (!guest && !input.customerId)
      throw new ApiError(400, "VALIDATION_ERROR", "Selectează un client.");
    const owned = guest ? await ownedCustomer(tx, actor) : undefined;
    const customerId = guest
      ? owned?.id || `guest_${actor}`
      : input.customerId!;
    const [configSnap, customerSnap] = await tx.getAll(
      configRef(),
      db().doc(`customers/${customerId}`),
    );
    const config = (configSnap.data() || defaultConfig) as BookingConfig;
    assertNotDeleting(customerSnap);
    if (guest && !config.requestsEnabled)
      throw new ApiError(
        409,
        "CONFLICT",
        "Cererile de rezervare nu sunt activate momentan.",
      );
    if (!guest && !customerSnap.exists)
      throw new ApiError(
        404,
        "NOT_FOUND",
        "Clientul selectat nu mai este disponibil.",
      );
    const customer = (customerSnap.data() ||
      emptyCustomer(
        customerId,
        input,
        guest ? actor : null,
        profile?.get("email") || contactEmail,
      )) as LoyaltyRecord;
    const updateCustomerEmail = guest && !!contactEmail;
    if (!guest) {
      const client = await resolveCustomerProfile(tx, customerSnap);
      if (!client.complete)
        throw new ApiError(409, "CONFLICT", "Completează fișa clientului înainte de rezervare.");
      if (client.email !== contactEmail)
        throw new ApiError(409, "CONFLICT", "Fișa a fost modificată. Selectează din nou clientul.");
      const car = client.cars.find((item) => item.id === input.savedCarId);
      if (!car || plateKey(car.plate) !== plateKey(input.licensePlate))
        throw new ApiError(409, "CONFLICT", "Alege o mașină salvată în fișa clientului.");
      const details = staffDetailsSchema.parse(cleanDetails({
        ...emptyDetails("", client.email, client.savedBilling),
        firstName: client.firstName,
        lastName: client.lastName,
        carModel: car.model,
        carType: car.type,
        numberOfPersons: input.customerDetails!.numberOfPersons,
        orderNotes: input.customerDetails!.orderNotes,
      }));
      input = {
        ...input, name: `${client.firstName} ${client.lastName}`, phone: client.phone,
        licensePlate: car.plate, customerDetails: details,
      };
    }
    const linked = !guest && !!customer.ownerUid;
    if (guest) {
      if (
        input.configRevision !== config.revision ||
        input.benefitRevision !== customer.revision
      )
        throw new ApiError(
          409,
          "CONFLICT",
          "Tariful sau beneficiul s-a modificat. Actualizează sumarul.",
        );
      if (!input.expiresAt || Date.parse(input.expiresAt) < Date.now())
        throw new ApiError(
          409,
          "CONFLICT",
          "Oferta a expirat. Actualizează sumarul.",
        );
      if (period(input).arrivalAt.toMillis() < Date.now())
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          "Sosirea trebuie programată în viitor.",
        );
    }
    const methodDiscount =
      input.paymentMethod === "online"
        ? config.onlineDiscountPercent || 0
        : config.atParkingDiscountPercent || 0;
    let emailChanged = false;
    let nextIdentity: FirebaseFirestore.DocumentReference | undefined,
      oldIdentity: FirebaseFirestore.DocumentReference | undefined;
    if (guest && contactEmail && contactEmail !== profile?.get("email")) {
      emailChanged = true;
      const emailRef = (email: string) =>
        db().doc(
          `emailIdentities/${createHash("sha256").update(email).digest("hex")}`,
        );
      nextIdentity = emailRef(contactEmail);
      const previous = emailRef(profile!.get("email"));
      const [existing, oldIndex, duplicates] = await Promise.all([
        tx.get(nextIdentity),
        tx.get(previous),
        tx.get(
          db().collection("users").where("email", "==", contactEmail).limit(2),
        ),
      ]);
      if (
        (existing.exists && existing.get("uid") !== actor) ||
        duplicates.docs.some((d) => d.id !== actor)
      )
        throw new ApiError(
          409,
          "CONFLICT",
          "Emailul de contact este asociat altui profil.",
        );
      if (oldIndex.get("uid") === actor) oldIdentity = previous;
    }
    const v2 = config.loyaltyVersion === 2;
    const useBenefit =
      !v2 && !!input.applyBenefit && customer.benefitPercent > methodDiscount;
    if (
      useBenefit &&
      (!config.loyaltyEnabled || customer.benefitStatus !== "available")
    )
      throw new ApiError(409, "CONFLICT", "Beneficiul nu mai este disponibil.");
    const loyaltyPrice = v2
      ? priceWithFreeDays(input, config, methodDiscount, guest && config.loyaltyEnabled ? customer.freeDays?.available ?? 0 : 0)
      : null;
    const freeDaysApplied = loyaltyPrice?.freeDaysApplied ?? 0;
    const cost = loyaltyPrice ?? pricing(input, config, Math.max(methodDiscount, useBenefit ? customer.benefitPercent : 0));
    const times = period(input), now = Timestamp.now();
    await assertAvailable(tx, input, config);
    const online = guest && (input.paymentMethod || "at_parking") === "online";
    const freeOnline = online && cost.totalBani === 0;
    const booking = {
      ...(v2
        ? {
            loyaltyV2: {
              enabled: (guest || !!linked) && config.loyaltyEnabled,
              threshold: config.reservationsPerFreeDay || 4,
              freeDaysApplied,
              freeDay: freeDaysApplied
                ? ("reserved" as const)
                : ("none" as const),
              awarded: !!linked && config.loyaltyEnabled,
              reversed: false,
              methodDiscount,
            },
          }
        : {}),
      paymentMethod: input.paymentMethod || "at_parking",
      ...(input.savedCarId ? { savedCarId: input.savedCarId } : {}),
      ...(input.customerDetails
        ? { customerDetails: input.customerDetails }
        : {}),
      name: input.name,
      phone: input.phone,
      licensePlate: input.licensePlate,
      flight: input.flight,
      arrival: input.arrival,
      departure: input.departure,
      ...times,
      days: undefined,
      code: `IAS-${ref.id.slice(0, 10).toUpperCase()}`,
      ownerUid: customer.ownerUid,
      customerId,
      source: guest ? "app" : "manual",
      bookingStatus: !guest ? "confirmed" : freeOnline ? "confirmed" : online ? "pending_payment" : "requested",
      paymentStatus: freeOnline ? "paid_online" : "unpaid",
      ...(online && !freeOnline
        ? { paymentHoldExpiresAt: Timestamp.fromMillis(now.toMillis() + HOLD_MS) }
        : {}),
      movementStatus: "waiting",
      arrivedAt: null,
      departedAt: null,
      createdAt: now,
      updatedAt: now,
      pricing: {
        ...cost,
        discountSource:
          useBenefit || freeDaysApplied
            ? "loyalty"
            : methodDiscount
              ? "method"
              : "none",
      },
      revision: 1,
      paidAmountBani: 0,
      priceDifferenceBani: 0,
      loyaltyAwarded: false,
      loyaltyPoints: 0,
      pointsPerDay: config.pointsPerDay,
      loyaltyEnabled: config.loyaltyEnabled,
      benefitId: useBenefit ? customer.benefitId : null,
      searchPrefixes: prefixes(
        input.name,
        input.phone,
        input.licensePlate,
        `IAS-${ref.id.slice(0, 10).toUpperCase()}`,
      ),
    };
    if (input.manualTotalBani !== undefined) {
      if (guest || !input.reason || input.reason.trim().length < 3)
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          "Completează motivul sumei personalizate.",
        );
      booking.pricing.manualAdjustmentBani =
        input.manualTotalBani - booking.pricing.totalBani;
      booking.pricing.totalBani = input.manualTotalBani;
    }
    delete booking.days;
    const notify = await prepareNotices(
      tx,
      customer.ownerUid,
      !online || freeOnline,
      hash([ref.id, "created"]),
      ref.id,
      freeOnline
        ? "Rezervare confirmată"
        : online
          ? "Plată online începută"
          : guest
            ? "Cerere de rezervare trimisă"
            : "Rezervare confirmată",
      `${booking.code} · ${input.licensePlate}`,
    );
    const nextCustomer = {
      ...(v2 ? initializeFreeDays(customer) : customer),
      ...(guest ? { name: input.name, phone: input.phone } : {}),
      ...(updateCustomerEmail ? { email: contactEmail } : {}),
      revision: customer.revision + 1,
      reservationCount: customer.reservationCount + (guest ? 0 : 1),
      ...(useBenefit
        ? { benefitStatus: "reserved" as const, reservedBookingId: ref.id }
        : {}),
    };
    if (freeDaysApplied && nextCustomer.freeDays) {
      nextCustomer.freeDays.available -= freeDaysApplied;
      nextCustomer.freeDays.reserved += freeDaysApplied;
    }
    const freeDaysBefore = nextCustomer.freeDays ? { ...nextCustomer.freeDays } : undefined;
    if (freeOnline) {
      awardOnlineStay(booking, nextCustomer, config, ref.id);
      if (v2)
        tx.create(db().doc(`customers/${customerId}/loyaltyLedger/v2_${ref.id}_paid`), {
          actorUid: actor,
          bookingId: ref.id,
          action: "online-payment",
          before: freeDaysBefore || zeroFreeDays(),
          after: nextCustomer.freeDays,
          createdAt: now,
        });
      else if (booking.loyaltyAwarded)
        tx.create(db().doc(`customers/${customerId}/loyaltyLedger/payment_${ref.id}`), {
          actorUid: actor,
          action: "earn",
          delta: booking.loyaltyPoints,
          bookingId: ref.id,
          reason: "Plată online",
          createdAt: now,
        });
    }
    if (linked && booking.loyaltyV2?.awarded) {
      const before = nextCustomer.freeDays || zeroFreeDays();
      nextCustomer.freeDays = earnDay(before, booking.loyaltyV2.threshold);
      tx.create(db().doc(`customers/${customerId}/loyaltyLedger/v2_${ref.id}_1`), {
        actorUid: actor, bookingId: ref.id, action: "create", before, after: nextCustomer.freeDays, createdAt: now,
      });
    }
    if (nextIdentity) tx.set(nextIdentity, { uid: actor });
    if (oldIdentity) tx.delete(oldIdentity);
    tx.create(ref, booking);
    customerWrite(tx, nextCustomer);
    projection(tx, ref.id, null, booking);
    scheduleReminders(tx, ref.id, booking, config);
    notify();
    tx.create(ref.collection("audit").doc("created"), {
      actorUid: actor,
      action: guest ? "request" : "create",
      reason: input.reason || "",
      createdAt: now,
    });
    const updatedProfile: GuestProfile | undefined = profile
      ? {
          uid: actor,
          emailVerified: emailChanged || profile.get("verifiedEmail") === (contactEmail || profile.get("email")),
          kind: "guest",
          email: contactEmail || profile.get("email"),
          firstName:
            input.customerDetails?.firstName || profile.get("firstName") || "",
          lastName:
            input.customerDetails?.lastName || profile.get("lastName") || "",
          cars: (profile.get("cars") || []).map((car: SavedCar) => ({ ...car, plate: formatPlate(car.plate || "") })),
          preferredCarId: profile.get("preferredCarId") || null,
          lastUsedCarId:
            input.savedCarId || profile.get("lastUsedCarId") || null,
          lastPersons:
            input.customerDetails?.numberOfPersons ||
            profile.get("lastPersons") ||
            1,
          savedBilling:
            input.saveBilling && input.customerDetails
              ? billingOnly(input.customerDetails)
              : profile.get("savedBilling") || null,
          name: input.name,
          phone: input.phone,
          licensePlate: input.licensePlate,
          revision: profile.get("revision") + 1,
          updatedAt: now.toDate().toISOString(),
        }
      : undefined;
    if (updatedProfile)
      tx.update(profile!.ref, {
        name: input.name,
        phone: input.phone,
        licensePlate: input.licensePlate,
        email: updatedProfile.email,
        ...(emailChanged ? {verifiedEmail: updatedProfile.email} : {}),
        firstName: updatedProfile.firstName || "",
        lastName: updatedProfile.lastName || "",
        lastUsedCarId: updatedProfile.lastUsedCarId || null,
        lastPersons: updatedProfile.lastPersons || 1,
        savedBilling: updatedProfile.savedBilling || null,
        revision: updatedProfile.revision,
        updatedAt: now,
      });
    const result = {
      booking: bookingDto(ref.id, booking),
      loyalty: nextCustomer,
      ...(updatedProfile ? { profile: updatedProfile } : {}),
    };
    tx.set(db().doc("availability/version"), { updatedAt: now });
    tx.create(idem, { fingerprint, result, createdAt: now });
    return result;
  });
}
function editPrice(old: BookingRecord, edit: BookingEdit | BookingInput, config: BookingConfig) {
  if (old.arrival === edit.arrival && old.departure === edit.departure)
    return { pricing: old.pricing, freeDaysReturned: 0 };
  // The site charged for calendar days: setting the hours of the same days keeps its total.
  if (old.source === "website" && old.arrivalDay === edit.arrival.slice(0, 10) &&
      old.departureDay === edit.departure.slice(0, 10))
    return { pricing: old.pricing, freeDaysReturned: 0 };
  const loyalty = old.loyaltyV2;
  if (!loyalty) return { pricing: pricing(edit, config, old.pricing.discountPercent), freeDaysReturned: 0 };
  const allocated = allocatedFreeDays(loyalty);
  const price = priceWithFreeDays(edit, config, loyalty.methodDiscount, allocated);
  return { pricing: price, freeDaysReturned: allocated - price.freeDaysApplied };
}

function validateGuestEdit(old: BookingRecord, actor: string, edit: BookingEdit) {
  if (old.ownerUid !== actor)
    throw new ApiError(404, "NOT_FOUND", "Rezervare indisponibilă.");
  assertRevision(old.revision, edit.expectedRevision);
  if (!["requested", "confirmed"].includes(old.bookingStatus) || old.movementStatus !== "waiting" ||
      old.cancellationRequest?.status === "pending" || Date.parse(old.arrivalAt) <= Date.now())
    throw new ApiError(409, "CONFLICT", "Această rezervare nu mai poate fi modificată.");
  const changed = old.arrival !== edit.arrival || old.departure !== edit.departure;
  if (old.paymentStatus !== "unpaid" && changed)
    throw new ApiError(409, "CONFLICT", "Pentru schimbarea perioadei achitate, contactează operatorul.");
  if (!changed && plateKey(old.licensePlate) === plateKey(edit.licensePlate))
    throw new ApiError(400, "VALIDATION_ERROR", "Modifică perioada sau numărul auto.");
  if (period(edit).arrivalAt.toMillis() <= Date.now())
    throw new ApiError(400, "VALIDATION_ERROR", "Alege o sosire viitoare.");
}

function editPreview(old: BookingRecord, edit: BookingEdit, config: BookingConfig): BookingEditPreview {
  const { pricing: price, freeDaysReturned } = editPrice(old, edit, config);
  return { totalBani: price.totalBani, returnsFreeDay: freeDaysReturned > 0, freeDaysReturned,
    token: hash([old.id, old.revision, edit.arrival, edit.departure, edit.licensePlate, price, freeDaysReturned]) };
}

export function previewGuestEdit(actor: string, id: string, edit: BookingEdit) {
  return db().runTransaction(async tx => {
    const [snap, settings] = await tx.getAll(db().doc(`bookings/${id}`), configRef());
    if (!snap.exists) throw new ApiError(404, "NOT_FOUND", "Rezervare indisponibilă.");
    const old = bookingDto(id, snap.data()!);
    validateGuestEdit(old, actor, edit);
    const config = { ...defaultConfig, ...settings.data() };
    await assertAvailable(tx, { ...old, ...edit, ...estimatesAfter(old, edit) }, config, id, true);
    return editPreview(old, edit, config);
  });
}

export type Action =
  | "edit"
  | "confirm"
  | "arrive"
  | "depart"
  | "payment-at-site"
  /** Only for orders paid on the public site after they became bookings. */
  | "payment-online"
  | "reject-cancellation"
  | "cancel";
export async function mutateBooking(
  actor: string,
  id: string,
  action: Action,
  input: {
    expectedRevision: number;
    reason?: string;
    details?: BookingInput;
    manualTotalBani?: number;
    allowOverCapacity?: boolean;
    paidBani?: number;
    guestEdit?: BookingEdit & { token: string };
  },
  key: string | undefined,
) {
  const guestEdit = input.guestEdit;
  const idem = commandRef(actor, `booking:${id}:${guestEdit ? "guest-edit" : action}`, key),
    fingerprint = hash(input),
    ref = db().doc(`bookings/${id}`);
  return db().runTransaction(async (tx) => {
    const [seen, snap] = await tx.getAll(idem, ref);
    if (guestEdit && (!snap.exists || snap.get("ownerUid") !== actor))
      throw new ApiError(404, "NOT_FOUND", "Rezervare indisponibilă.");
    if (seen.exists) {
      if (seen.get("fingerprint") !== fingerprint)
        throw new ApiError(
          409,
          "CONFLICT",
          "Cheia a fost folosită pentru alte date.",
        );
      return seen.get("result") as {
        booking: BookingRecord;
        loyalty: LoyaltyRecord;
      };
    }
    if (!snap.exists)
      throw new ApiError(404, "NOT_FOUND", "Rezervarea nu există.");
    const old = snap.data()!;
    assertRevision(old.revision, input.expectedRevision);
    if (old.bookingStatus === "cancelled")
      throw new ApiError(409, "CONFLICT", "Rezervarea este anulată.");
    const [customerSnap, configSnap] = await tx.getAll(
      db().doc(`customers/${old.customerId}`),
      configRef(),
    );
    assertNotDeleting(customerSnap);
    const config = (configSnap.data() || defaultConfig) as BookingConfig;
    const customer = customerSnap.data() as LoyaltyRecord;
    if (!customer)
      throw new ApiError(
        409,
        "CONFLICT",
        "Evidența clientului nu este disponibilă.",
      );
    const next: FirebaseFirestore.DocumentData = {
      ...old,
      revision: old.revision + 1,
      updatedAt: Timestamp.now(),
    };
    const nextCustomer = {
      ...(old.loyaltyV2 ? initializeFreeDays(customer) : customer),
      revision: customer.revision + 1,
    };
    const paying = action === "payment-at-site" || action === "payment-online";
    let details = input.details;
    let reason = input.reason || "";
    if (guestEdit) {
      const booking = bookingDto(id, old);
      validateGuestEdit(booking, actor, guestEdit);
      if (editPreview(booking, guestEdit, config).token !== guestEdit.token)
        throw new ApiError(409, "CONFLICT", "Totalul s-a schimbat. Verifică din nou modificarea.");
      const { arrival, departure, licensePlate } = guestEdit;
      details = { arrival, departure, licensePlate, name: old.name, phone: old.phone, flight: old.flight || "" };
      reason = [old.arrival !== arrival && `Sosire: ${old.arrival} → ${arrival}`,
        old.departure !== departure && `Plecare: ${old.departure} → ${departure}`,
        plateKey(old.licensePlate) !== plateKey(licensePlate) && `Număr auto: ${old.licensePlate} → ${licensePlate}`].filter(Boolean).join(" · ");
      if (plateKey(old.licensePlate) !== plateKey(licensePlate)) delete next.savedCarId;
    }
    let overCapacity = false;
    if (action === "edit" && details) {
      if (
        !guestEdit &&
        input.allowOverCapacity &&
        reason.trim().length < 3
      )
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          "Completează motivul pentru depășirea limitei de locuri.",
        );
      overCapacity = (
        await assertAvailable(
          tx,
          { ...details, ...estimatesAfter(old as StayTimes, details) },
          config,
          id,
          !!guestEdit,
          !guestEdit && !!input.allowOverCapacity,
        )
      ).overCapacity;
    } else await tx.get(db().doc("availability/version"));
    if (action === "edit") {
      if (!details)
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          "Datele rezervării lipsesc.",
        );
      const changed =
        old.arrival !== details.arrival ||
        old.departure !== details.departure;
      if (old.movementStatus === "departed" && changed)
        throw new ApiError(
          409,
          "CONFLICT",
          "Perioada unei rezervări încheiate nu mai poate fi modificată.",
        );
      if (
        old.movementStatus === "parked" &&
        old.arrival !== details.arrival
      )
        throw new ApiError(
          409,
          "CONFLICT",
          "Sosirea programată nu se modifică după intrare.",
        );
      Object.assign(next, details, period(details), estimatesAfter(old as StayTimes, details));
      if (details.customerDetails)
        next.name =
          `${details.customerDetails.firstName} ${details.customerDetails.lastName}`.trim();
      delete next.days;
      const { pricing: proposed, freeDaysReturned } = editPrice(bookingDto(id, old), details, config);
      if (changed && proposed === old.pricing)
        reason ||= [old.arrival !== details.arrival && `Sosire: ${details.arrival.replace("T", " ")}`,
          old.departure !== details.departure && `Plecare: ${details.departure.replace("T", " ")}`].filter(Boolean).join(" · ");
      else if (changed) {
        if (old.loyaltyV2) {
          if (!reason.trim())
            throw new ApiError(400, "VALIDATION_ERROR", "Expliquează schimbarea perioadei și confirmă noul total.");
          if (freeDaysReturned) {
            const remaining = allocatedFreeDays(old.loyaltyV2) - freeDaysReturned;
            if (old.loyaltyV2.freeDay === "reserved") nextCustomer.freeDays!.reserved -= freeDaysReturned;
            nextCustomer.freeDays!.available += freeDaysReturned;
            next.loyaltyV2 = {
              ...old.loyaltyV2,
              freeDay: remaining ? old.loyaltyV2.freeDay : "returned",
              freeDaysApplied: remaining,
            };
          }
        }
        if (old.paymentStatus !== "unpaid") {
          if (!reason.trim())
            throw new ApiError(
              400,
              "VALIDATION_ERROR",
              "Explică modificarea perioadei plătite; încasarea rămâne neschimbată.",
            );
          next.priceDifferenceBani = proposed.totalBani - old.paidAmountBani;
        } else next.pricing = proposed;
      }
      if (input.manualTotalBani !== undefined) {
        if (
          old.loyaltyV2 &&
          ["reserved", "consumed"].includes(next.loyaltyV2.freeDay)
        )
          throw new ApiError(
            409,
            "CONFLICT",
            "Totalul este acoperit prin fidelitate.",
          );
        if (old.paymentStatus !== "unpaid")
          throw new ApiError(
            409,
            "CONFLICT",
            "Suma încasată nu poate fi modificată.",
          );
        if (!input.reason || input.reason.trim().length < 3)
          throw new ApiError(
            400,
            "VALIDATION_ERROR",
            "Completează motivul sumei personalizate.",
          );
        const base =
          next.pricing.totalBani - (next.pricing.manualAdjustmentBani || 0);
        next.pricing = {
          ...next.pricing,
          manualAdjustmentBani: input.manualTotalBani - base,
          totalBani: input.manualTotalBani,
        };
      }
      next.searchPrefixes = prefixes(
        next.name,
        next.phone,
        next.licensePlate,
        next.code,
      );
    } else if (action === "confirm") {
      if (old.bookingStatus === "pending_payment")
        throw new ApiError(409, "CONFLICT", "Rezervarea online se confirmă după plată.");
      if (old.bookingStatus !== "requested")
        throw new ApiError(409, "CONFLICT", "Cererea este deja soluționată.");
      next.bookingStatus = "confirmed";
      nextCustomer.reservationCount++;
      if (old.loyaltyV2 && !old.loyaltyV2.awarded) {
        next.loyaltyV2 = { ...old.loyaltyV2 };
        if (old.loyaltyV2.freeDay === "reserved") {
          const count = allocatedFreeDays(old.loyaltyV2);
          if (nextCustomer.freeDays!.reserved < count)
            throw new ApiError(
              409,
              "CONFLICT",
              "Ziua gratuită nu mai este rezervată.",
            );
          nextCustomer.freeDays!.reserved -= count;
          next.loyaltyV2.freeDay = "consumed";
        }
        if (old.loyaltyV2.enabled) {
          nextCustomer.freeDays = earnDay(
            nextCustomer.freeDays!,
            old.loyaltyV2.threshold,
          );
          next.loyaltyV2.awarded = true;
        }
      }
    } else if (action === "arrive") {
      if (old.bookingStatus !== "confirmed" || old.movementStatus !== "waiting")
        throw new ApiError(
          409,
          "CONFLICT",
          "Sosirea nu poate fi confirmată în starea actuală.",
        );
      next.movementStatus = "parked";
      next.arrivedAt = Timestamp.now();
    } else if (action === "depart") {
      if (old.movementStatus !== "parked")
        throw new ApiError(409, "CONFLICT", "Confirmă întâi sosirea.");
      next.movementStatus = "departed";
      next.departedAt = Timestamp.now();
    } else if (paying) {
      if (old.bookingStatus !== "confirmed" || old.paymentStatus !== "unpaid")
        throw new ApiError(
          409,
          "CONFLICT",
          "Încasarea este deja înregistrată sau rezervarea nu este confirmată.",
        );
      if (old.loyaltyV2 && old.pricing.totalBani === 0)
        throw new ApiError(409, "CONFLICT", "Rezervarea nu necesită încasare.");
      next.paymentStatus = "paid_at_site";
      next.paidAmountBani = old.pricing.totalBani;
      if (action === "payment-online") {
        next.paymentStatus = "paid_online";
        next.paymentMethod = "online";
        next.paidAmountBani = input.paidBani ?? old.pricing.totalBani;
        next.priceDifferenceBani = old.pricing.totalBani - next.paidAmountBani;
      }
      if (!old.loyaltyV2) {
        const earned = old.loyaltyEnabled
          ? old.pricing.days * old.pointsPerDay
          : 0;
        next.loyaltyAwarded = true;
        next.loyaltyPoints = earned;
        nextCustomer.points += earned;
        if (old.benefitId) {
          if (
            customer.reservedBookingId !== id ||
            customer.benefitId !== old.benefitId
          )
            throw new ApiError(
              409,
              "CONFLICT",
              "Rezervarea beneficiului nu mai este validă.",
            );
          nextCustomer.benefitStatus = "consumed";
          nextCustomer.reservedBookingId = null;
        }
        if (
          config.loyaltyEnabled &&
          !["available", "reserved"].includes(nextCustomer.benefitStatus) &&
          customer.points < config.benefitThreshold &&
          nextCustomer.points >= config.benefitThreshold
        ) {
          nextCustomer.benefitId = randomUUID();
          nextCustomer.benefitPercent = config.benefitPercent;
          nextCustomer.benefitStatus = "available";
        }
      }
    } else if (action === "reject-cancellation") {
      if (
        old.cancellationRequest?.status !== "pending" ||
        !input.reason?.trim()
      )
        throw new ApiError(409, "CONFLICT", "Cerere sau motiv indisponibil.");
      next.cancellationRequest = {
        ...old.cancellationRequest,
        status: "rejected",
        response: input.reason,
      };
    } else if (action === "cancel") {
      if (
        old.movementStatus === "parked" ||
        (old.cancellationRequest?.status === "pending" &&
          old.movementStatus !== "waiting")
      )
        throw new ApiError(
          409,
          "CONFLICT",
          "Înregistrează plecarea înainte de anulare.",
        );
      if (!input.reason?.trim())
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          "Completează motivul anulării.",
        );
      next.bookingStatus = "cancelled";
      if (old.loyaltyV2 && !old.loyaltyV2.reversed) {
        const l = { ...old.loyaltyV2 };
        const count = allocatedFreeDays(l);
        if (l.freeDay === "reserved") {
          nextCustomer.freeDays!.reserved -= count;
          nextCustomer.freeDays!.available += count;
          l.freeDay = "returned";
        } else if (l.freeDay === "consumed") {
          nextCustomer.freeDays!.available += count;
          l.freeDay = "returned";
        }
        if (l.awarded)
          nextCustomer.freeDays = reverseDay(
            nextCustomer.freeDays!,
            l.threshold,
          );
        l.reversed = true;
        next.loyaltyV2 = l;
      }
      if (old.cancellationRequest?.status === "pending")
        next.cancellationRequest = {
          ...old.cancellationRequest,
          status: "approved",
          response: input.reason,
        };
      if (old.bookingStatus === "confirmed") nextCustomer.reservationCount--;
      if (old.paymentStatus === "unpaid" && customer.reservedBookingId === id) {
        nextCustomer.benefitStatus = "available";
        nextCustomer.reservedBookingId = null;
      }
    }
    const titles: Record<Action, string> = {
      edit: "Rezervare actualizată",
      confirm: "Rezervare confirmată",
      arrive: "Sosire înregistrată",
      depart: "Plecare înregistrată",
      "payment-at-site": "Încasare la locație înregistrată",
      "payment-online": "Plată online înregistrată",
      "reject-cancellation": "Cererea de anulare a fost respinsă",
      cancel: "Rezervare anulată",
    };
    const notify = await prepareNotices(
      tx,
      old.ownerUid,
      false,
      hash([id, next.revision]),
      id,
      titles[action],
      `${next.code} · ${next.licensePlate}`,
    );
    tx.set(db().doc("availability/version"), { updatedAt: Timestamp.now() });
    tx.set(ref, next);
    customerWrite(tx, nextCustomer);
    projection(tx, id, old, next);
    scheduleReminders(tx, id, next, config);
    notify();
    if (old.loyaltyV2 && ["confirm", "cancel", "edit"].includes(action))
      tx.create(
        db().doc(
          `customers/${old.customerId}/loyaltyLedger/v2_${id}_${next.revision}`,
        ),
        {
          actorUid: actor,
          bookingId: id,
          action,
          reason: input.reason || "",
          before: customer.freeDays || zeroFreeDays(),
          after: nextCustomer.freeDays,
          createdAt: Timestamp.now(),
        },
      );
    if (paying && !old.loyaltyV2)
      tx.create(
        db().doc(`customers/${old.customerId}/loyaltyLedger/payment_${id}`),
        {
          actorUid: actor,
          action: "earn",
          delta: next.loyaltyPoints,
          bookingId: id,
          reason: action === "payment-online" ? "Plată online pe site" : "Încasare la locație",
          createdAt: Timestamp.now(),
        },
      );
    tx.create(ref.collection("audit").doc(String(next.revision)), {
      actorUid: actor,
      action: guestEdit ? "guest-edit" : action,
      reason,
      ...(overCapacity ? { overCapacity: true } : {}),
      createdAt: Timestamp.now(),
    });
    const result = { booking: bookingDto(id, next), loyalty: nextCustomer };
    tx.create(idem, { fingerprint, result, createdAt: Timestamp.now() });
    return result;
  });
}
export async function adjustLoyalty(
  actor: string,
  id: string,
  input: {
    expectedRevision: number;
    pointsDelta: number;
    benefitAction: "keep" | "grant" | "consume";
    reason: string;
  },
  key: string | undefined,
) {
  const idem = commandRef(actor, `loyalty:${id}`, key),
    fingerprint = hash(input),
    ref = db().doc(`customers/${id}`);
  return db().runTransaction(async (tx) => {
    const [seen, snap, configSnap] = await tx.getAll(idem, ref, configRef());
    if (seen.exists) {
      if (seen.get("fingerprint") !== fingerprint)
        throw new ApiError(
          409,
          "CONFLICT",
          "Cheia a fost folosită pentru alte date.",
        );
      return seen.get("result") as LoyaltyRecord;
    }
    if (!snap.exists)
      throw new ApiError(404, "NOT_FOUND", "Clientul nu există.");
    assertNotDeleting(snap);
    const old = snap.data() as LoyaltyRecord;
    assertRevision(old.revision, input.expectedRevision);
    const config = (configSnap.data() || defaultConfig) as BookingConfig;
    if (config.loyaltyVersion === 2) {
      const result = initializeFreeDays(old);
      let s = result.freeDays!;
      const threshold = config.reservationsPerFreeDay || 4;
      if (s.points + input.pointsDelta < 0)
        throw new ApiError(
          400,
          "VALIDATION_ERROR",
          "Soldul nu poate fi negativ.",
        );
      for (let i = 0; i < Math.abs(input.pointsDelta); i++)
        s =
          input.pointsDelta > 0
            ? earnDay(s, threshold)
            : reverseDay(s, threshold);
      if (input.benefitAction === "grant") s.available++;
      if (input.benefitAction === "consume") {
        if (!s.available)
          throw new ApiError(
            409,
            "CONFLICT",
            "Nu există zile disponibile. Zilele rezervate nu pot fi retrase.",
          );
        s.available--;
      }
      result.freeDays = s;
      result.revision++;
      customerWrite(tx, result);
      tx.create(ref.collection("loyaltyLedger").doc(idem.id), {
        actorUid: actor,
        action: "adjust-v2",
        ...input,
        before: old.freeDays || zeroFreeDays(),
        after: s,
        createdAt: Timestamp.now(),
      });
      tx.create(idem, { fingerprint, result, createdAt: Timestamp.now() });
      return result;
    }
    if (old.points + input.pointsDelta < 0)
      throw new ApiError(
        400,
        "VALIDATION_ERROR",
        "Soldul punctelor nu poate fi negativ.",
      );
    if (input.benefitAction !== "keep" && old.benefitStatus === "reserved")
      throw new ApiError(
        409,
        "CONFLICT",
        "Beneficiul este rezervat unei cereri active.",
      );
    const result = {
      ...old,
      points: old.points + input.pointsDelta,
      revision: old.revision + 1,
    };
    if (input.benefitAction === "grant") {
      if (!config.loyaltyEnabled)
        throw new ApiError(409, "CONFLICT", "Activează programul în Setări.");
      result.benefitId = randomUUID();
      result.benefitPercent = config.benefitPercent;
      result.benefitStatus = "available";
    }
    if (input.benefitAction === "consume") result.benefitStatus = "consumed";
    const notify = await prepareNotices(
      tx,
      old.ownerUid,
      false,
      idem.id,
      "",
      "Beneficii actualizate",
      `Sold curent: ${result.points} puncte`,
    );
    customerWrite(tx, result);
    notify();
    tx.create(ref.collection("loyaltyLedger").doc(idem.id), {
      actorUid: actor,
      action: "adjust",
      ...input,
      createdAt: Timestamp.now(),
    });
    tx.create(idem, { fingerprint, result, createdAt: Timestamp.now() });
    return result;
  });
}
export async function readNotification(uid: string, id?: string, guest = false) {
  const metaRef = db().doc(`users/${uid}/meta/notifications`);
  return db().runTransaction(async (tx) => {
    if (guest) {
      const owner = await tx.get(db().doc(`users/${uid}`));
      if (!owner.exists || owner.get("deletionInProgress"))
        throw new ApiError(401, "UNAUTHENTICATED", "Sesiunea nu mai este disponibilă.");
    }
    const metaSnap = await tx.get(metaRef);
    const meta = (metaSnap.data() || {
      sequence: 0,
      unread: 0,
      readThrough: 0,
    }) as NotificationMeta;
    if (!id) {
      const next = { ...meta, unread: 0, readThrough: meta.sequence };
      tx.set(metaRef, next);
      return next;
    }
    const ref = db().doc(`users/${uid}/notifications/${id}`),
      s = await tx.get(ref);
    if (!s.exists)
      throw new ApiError(404, "NOT_FOUND", "Notificarea nu există.");
    if (s.get("readAt") || s.get("sequence") <= meta.readThrough) return meta;
    const next = { ...meta, unread: Math.max(0, meta.unread - 1) };
    tx.update(ref, { readAt: Timestamp.now() });
    tx.set(metaRef, next);
    return next;
  });
}
export async function processNotificationJobs(max = 100) {
  const due = await db()
    .collection("jobs")
    .where("status", "==", "pending")
    .where("dueAt", "<=", Timestamp.now())
    .orderBy("dueAt")
    .limit(max)
    .get();
  let delivered = 0;
  for (const job of due.docs)
    await db().runTransaction(async (tx) => {
      const fresh = await tx.get(job.ref);
      if (
        fresh.get("status") !== "pending" ||
        fresh.get("dueAt").toMillis() > Date.now()
      )
        return;
      const snap = await tx.get(db().doc(`bookings/${fresh.get("bookingId")}`)),
        b = snap.data(),
        kind = fresh.get("kind") as StayKind;
      if (
        !b ||
        b.revision !== fresh.get("revision") ||
        b.bookingStatus !== "confirmed" ||
        !b.ownerUid ||
        b.movementStatus === "departed" ||
        (kind === "arrival" && b.movementStatus !== "waiting") ||
        (b[`${kind}Estimated`]
          ? localInstant(lateAfter(b as StayTimes, kind))
          : b[`${kind}At`]
        ).toMillis() < Date.now()
      ) {
        tx.update(job.ref, { status: "cancelled" });
        return;
      }
      const event = hash([job.id, b[`${kind}At`].toMillis()]),
        sentRef = db().doc(`reminderEvents/${event}`),
        sent = await tx.get(sentRef);
      if (sent.exists) {
        tx.update(job.ref, { status: "done" });
        return;
      }
      const notify = await prepareNotices(
        tx,
        b.ownerUid,
        false,
        event,
        snap.id,
        kind === "arrival" ? "Se apropie sosirea" : "Se apropie plecarea",
        `${b.code} · ${shownTime(b as StayTimes, kind)}`,
      );
      notify();
      tx.create(sentRef, { createdAt: Timestamp.now() });
      tx.update(job.ref, { status: "done" });
      delivered++;
    });
  return { examined: due.size, delivered };
}

export function nextCalendarDay(day: string) {
  const [year, month, date] = day.split("-").map(Number);
  const utc = new Date(Date.UTC(year, month - 1, date));
  utc.setUTCDate(utc.getUTCDate() + 1);
  return utc.toISOString().slice(0, 10);
}
export function peakDuring(
  active: FirebaseFirestore.QueryDocumentSnapshot[],
  start: number,
  end: number,
) {
  const events: [number, number][] = [];
  for (const booking of active) {
    const from = Math.max(start, booking.get("arrivalAt").toMillis());
    const to = Math.min(end, booking.get("departureAt").toMillis());
    if (from < to) events.push([from, 1], [to, -1]);
  }
  events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let count = 0,
    peak = 0;
  for (const [, delta] of events) {
    count += delta;
    peak = Math.max(peak, count);
  }
  return peak;
}
/**
 * One stay ends on the day the next one starts. When one of the two hours is technical, nothing
 * says that the same car is expected twice at once.
 */
function sameDayHandover(a: StayTimes, b: StayTimes) {
  const follows = (first: StayTimes, second: StayTimes) =>
    (isEstimated(first, "departure") || isEstimated(second, "arrival")) &&
    first.departure.slice(0, 10) === second.arrival.slice(0, 10) &&
    (first.arrival.slice(0, 10) < first.departure.slice(0, 10) ||
      second.arrival.slice(0, 10) < second.departure.slice(0, 10));
  return follows(a, b) || follows(b, a);
}
export async function availability(
  input: BookingInput & StayTimes,
  tx?: Transaction,
  exclude?: string,
  configOverride?: BookingConfig,
) {
  const config = configOverride ?? await getConfig();
  const times = period(input);
  const query = db()
    .collection("bookings")
    .where("arrivalAt", "<", times.departureAt);
  const snaps = tx ? await tx.get(query) : await query.get();
  const active = snaps.docs.filter(
    (s) =>
      s.id !== exclude &&
      s.get("bookingStatus") !== "cancelled" &&
      s.get("movementStatus") !== "departed" &&
      s.get("departureAt").toMillis() > times.arrivalAt.toMillis(),
  );
  const duplicate = active.some(
    (s) =>
      plateKey(s.get("licensePlate") || "") === plateKey(input.licensePlate) &&
      !sameDayHandover(s.data() as StayTimes, input),
  );
  const fullDays: string[] = [];
  if (config.capacity) {
    const stayStart = times.arrivalAt.toMillis();
    const stayEnd = times.departureAt.toMillis();
    for (let day = times.arrivalDay; day <= times.departureDay; day = nextCalendarDay(day)) {
      const start = Math.max(stayStart, localInstant(`${day}T00:00`).toMillis());
      const end = Math.min(stayEnd, localInstant(`${nextCalendarDay(day)}T00:00`).toMillis());
      if (start < end && peakDuring(active, start, end) >= config.capacity)
        fullDays.push(day);
    }
  }
  return {
    available: !duplicate && !!config.capacity && fullDays.length === 0,
    duplicateReservation: duplicate,
    configured: !!config.capacity,
    fullDays,
  };
}
async function assertAvailable(
  tx: Transaction,
  input: BookingInput & StayTimes,
  config: BookingConfig,
  exclude?: string,
  requireUniquePlate = false,
  allowOverCapacity = false,
) {
  await tx.get(db().doc("availability/version"));
  if (!config.capacity && !requireUniquePlate) return { overCapacity: false }; // Legacy installations remain usable until capacity is configured.
  const result = await availability(input, tx, exclude, config);
  if (result.duplicateReservation)
    throw new ApiError(
      409,
      "CONFLICT",
      "Există o rezervare suprapusă pentru această mașină.",
    );
  const overCapacity = result.configured && result.fullDays.length > 0;
  if (overCapacity && (!allowOverCapacity || requireUniquePlate))
    throw new ApiError(
      409,
      "CONFLICT",
      `Nu sunt locuri disponibile în perioada selectată (${result.fullDays.join(", ")}).`,
    );
  return { overCapacity: overCapacity && allowOverCapacity && !requireUniquePlate };
}

export async function settleOnlinePayment(
  id: string,
  intent: { id: string; amount: number; currency: string; livemode: boolean },
  eventId: string,
) {
  return db().runTransaction(async (tx) => {
    const eventRef = db().doc(`providerEvents/${eventId}`);
    const ref = db().doc(`bookings/${id}`);
    const [seen, snap] = await tx.getAll(eventRef, ref);
    if (seen.exists) return seen.get("result");
    if (!snap.exists) {
      tx.set(eventRef, { ignored: true, createdAt: Timestamp.now() });
      return { ignored: true };
    }
    const old = snap.data()!;
    const mismatch =
      intent.livemode !== stripeLiveMode() ||
      intent.currency !== "ron" ||
      intent.amount !== old.pricing?.totalBani ||
      old.paymentMethod !== "online" ||
      (old.stripePaymentIntentId && old.stripePaymentIntentId !== intent.id);
    if (mismatch) {
      tx.set(eventRef, { ignored: true, reason: "mismatch", createdAt: Timestamp.now() });
      return { ignored: true };
    }
    if (old.paymentStatus === "paid_online" && old.bookingStatus === "confirmed") {
      const result = { booking: bookingDto(id, old) };
      tx.set(eventRef, { result, createdAt: Timestamp.now() });
      return result;
    }
    const payable =
      old.bookingStatus === "pending_payment" ||
      (old.bookingStatus === "cancelled" && old.stripePaymentIntentId === intent.id);
    if (!payable) {
      tx.set(eventRef, { ignored: true, createdAt: Timestamp.now() });
      return { ignored: true };
    }
    const [customerSnap, configSnap] = await tx.getAll(
      db().doc(`customers/${old.customerId}`),
      configRef(),
    );
    const config = (configSnap.data() || defaultConfig) as BookingConfig;
    const customer = customerSnap.data() as LoyaltyRecord;
    if (!customer)
      throw new ApiError(409, "CONFLICT", "Evidența clientului nu este disponibilă.");
    const now = Timestamp.now();
    const next: FirebaseFirestore.DocumentData = { ...old, revision: old.revision + 1, updatedAt: now };
    const nextCustomer = {
      ...(old.loyaltyV2 ? initializeFreeDays(customer) : { ...customer }),
      revision: customer.revision + 1,
    };
    const beforeFree = nextCustomer.freeDays ? { ...nextCustomer.freeDays } : zeroFreeDays();
    if (old.loyaltyV2?.reversed) {
      next.bookingStatus = "confirmed";
      next.paymentStatus = "paid_online";
      next.paidAmountBani = old.pricing.totalBani;
      delete next.paymentHoldExpiresAt;
      nextCustomer.reservationCount = (nextCustomer.reservationCount || 0) + 1;
    } else awardOnlineStay(next, nextCustomer, config, id);
    const notify = await prepareNotices(
      tx,
      old.ownerUid,
      true,
      hash([id, "paid-online", next.revision]),
      id,
      "Rezervare confirmată",
      `${next.code} · ${next.licensePlate}`,
    );
    tx.set(ref, next);
    customerWrite(tx, nextCustomer);
    projection(tx, id, old, next);
    scheduleReminders(tx, id, next, config);
    notify();
    if (next.loyaltyV2 && !old.loyaltyV2?.reversed)
      tx.create(db().doc(`customers/${old.customerId}/loyaltyLedger/v2_${id}_paid`), {
        actorUid: "stripe",
        bookingId: id,
        action: "online-payment",
        before: beforeFree,
        after: nextCustomer.freeDays,
        createdAt: now,
      });
    else if (!old.loyaltyV2 && next.loyaltyAwarded)
      tx.create(db().doc(`customers/${old.customerId}/loyaltyLedger/payment_${id}`), {
        actorUid: "stripe",
        action: "earn",
        delta: next.loyaltyPoints,
        bookingId: id,
        reason: "Plată online",
        createdAt: now,
      });
    tx.create(ref.collection("audit").doc(`paid_${next.revision}`), {
      actorUid: "stripe",
      action: "online-payment",
      reason: intent.id,
      createdAt: now,
    });
    const result = { booking: bookingDto(id, next), loyalty: nextCustomer };
    tx.set(eventRef, { result, createdAt: now });
    return result;
  });
}

export async function releaseOnlineHold(id: string) {
  return db().runTransaction(async (tx) => {
    const ref = db().doc(`bookings/${id}`);
    const snap = await tx.get(ref);
    if (!snap.exists || snap.get("bookingStatus") !== "pending_payment") return { released: false };
    const old = snap.data()!;
    const [customerSnap, configSnap] = await tx.getAll(
      db().doc(`customers/${old.customerId}`),
      configRef(),
    );
    const config = (configSnap.data() || defaultConfig) as BookingConfig;
    const customer = customerSnap.data() as LoyaltyRecord;
    const now = Timestamp.now();
    const next: FirebaseFirestore.DocumentData = {
      ...old,
      bookingStatus: "cancelled",
      revision: old.revision + 1,
      updatedAt: now,
    };
    delete next.paymentHoldExpiresAt;
    const nextCustomer = {
      ...(old.loyaltyV2 ? initializeFreeDays(customer) : { ...customer }),
      revision: (customer?.revision || 0) + 1,
    };
    if (old.loyaltyV2 && !old.loyaltyV2.reversed && nextCustomer.freeDays) {
      const loyalty = { ...old.loyaltyV2 };
      if (loyalty.freeDay === "reserved") {
        nextCustomer.freeDays.reserved = Math.max(0, nextCustomer.freeDays.reserved - allocatedFreeDays(loyalty));
        nextCustomer.freeDays.available += allocatedFreeDays(loyalty);
        loyalty.freeDay = "returned";
      }
      if (loyalty.awarded)
        nextCustomer.freeDays = reverseDay(nextCustomer.freeDays, loyalty.threshold);
      loyalty.reversed = true;
      next.loyaltyV2 = loyalty;
    }
    if (old.paymentStatus === "unpaid" && customer?.reservedBookingId === id) {
      nextCustomer.benefitStatus = "available";
      nextCustomer.reservedBookingId = null;
    }
    const notify = await prepareNotices(
      tx,
      old.ownerUid,
      false,
      hash([id, "payment-expired", next.revision]),
      id,
      "Plata online a expirat",
      `${next.code} · ${next.licensePlate}`,
    );
    tx.set(ref, next);
    if (customer) customerWrite(tx, nextCustomer);
    projection(tx, id, old, next);
    scheduleReminders(tx, id, next, config);
    notify();
    tx.create(ref.collection("audit").doc(`expired_${next.revision}`), {
      actorUid: "stripe",
      action: "online-expired",
      reason: "Intervalul de plată a expirat.",
      createdAt: now,
    });
    return { released: true };
  });
}
