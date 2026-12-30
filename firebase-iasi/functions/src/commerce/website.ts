import { randomUUID } from "node:crypto";
import { Timestamp, getFirestore, type DocumentSnapshot } from "firebase-admin/firestore";
import { z } from "zod";
import { ApiError } from "../access";
import { billingOnly, cleanDetails, emptyDetails } from "../booking-details";
import type { BookingConfig, LoyaltyRecord, WebsiteOrder, WebsiteOrderResult } from "../contracts";
import { matchingGuest } from "../email-verification";
import { formatPlate, validPlate } from "../license-plate";
import { defaultConfig, emptyCustomer, hash, period, periodSchema, phoneSchema, prefixes } from "./domain";
import { earnDay, initializeFreeDays, zeroFreeDays } from "./free-days";
import {
  assertNotDeleting,
  availability,
  awardOnlineStay,
  configRef,
  customerWrite,
  mutateBooking,
  ownedCustomer,
  prepareNotices,
  projection,
  scheduleReminders,
} from "./service";

const db = () => getFirestore();
const actor = "website";
/** The site does not ask for the car's model and type, which a client file needs. */
const unspecified = "Nespecificat";

// The client already has a confirmation from the site, so long or odd text is cut or flagged
// for the operator; it never makes the booking disappear.
const text = (max: number) => z.string().trim().transform((value) => value.slice(0, max));
export const websiteOrderSchema = z
  .object({
    orderId: z.string().regex(/^\d{1,20}$/),
    orderNumber: z.string().trim().min(1).max(40),
    modifiedAt: z.string().datetime(),
    state: z.enum(["active", "cancelled"]),
    reason: text(300),
    booking: periodSchema
      .extend({
        firstName: text(50),
        lastName: text(49),
        email: z.string().trim().toLowerCase()
          .transform((value) => (z.string().email().max(254).safeParse(value).success ? value : "")),
        phone: text(32),
        licensePlate: z.string().transform((value) => formatPlate(value).slice(0, 15)),
        numberOfPersons: z.number().int().min(1).max(1000),
        address: text(300),
        country: text(100),
        city: text(100),
        postalCode: text(32),
        notes: text(1000),
        paymentMethod: z.enum(["online", "at_parking"]),
        paid: z.boolean(),
        totalBani: z.number().int().min(0).max(100_000_000),
      })
      .strict()
      .nullable(),
  })
  .strict();

const mappingRef = (orderId: string) =>
  db().doc(`integrationMappings/${hash(["woocommerce", orderId])}`);

/** Applies the current state of one site order. Sending the same order again changes nothing. */
export async function saveWebsiteOrder(order: WebsiteOrder): Promise<WebsiteOrderResult> {
  if (order.state === "cancelled") return cancelOrder(order);
  if (!order.booking) return flagOrder(order, "import", order.reason);
  try {
    return await importOrder(order, order.booking);
  } catch (error) {
    // Dates the calendar rejects or a client file being deleted: a person has to decide.
    if (error instanceof ApiError && error.status < 500)
      return flagOrder(order, "import", error.message);
    throw error;
  }
}

/** Tells the staff, once per order and cause, about an order that needs a person. */
async function flagOrder(
  order: WebsiteOrder,
  cause: "import" | "reactivated" | "parked",
  reason: string,
): Promise<WebsiteOrderResult> {
  const ref = mappingRef(order.orderId);
  return db().runTransaction(async (tx) => {
    const mapping = await tx.get(ref);
    const bookingId = (mapping.get("bookingId") as string | undefined) || "";
    const flags = (mapping.get("flags") as string[] | undefined) || [];
    if (flags.includes(cause) || (cause === "import" && bookingId)) return { result: "unchanged" };
    const notify = await prepareNotices(
      tx, null, true, hash([ref.id, cause]), bookingId,
      `Comanda #${order.orderNumber} de pe site trebuie verificată`,
      reason || "Datele comenzii nu au putut fi citite automat.",
    );
    notify();
    tx.set(ref, {
      source: "woocommerce",
      orderId: order.orderId,
      orderNumber: order.orderNumber,
      flags: [...flags, cause],
      updatedAt: Timestamp.now(),
    }, { merge: true });
    return { result: "attention" };
  });
}

async function importOrder(
  order: WebsiteOrder,
  input: NonNullable<WebsiteOrder["booking"]>,
): Promise<WebsiteOrderResult> {
  const mapRef = mappingRef(order.orderId);
  const ref = db().collection("bookings").doc();
  const reactivated = Symbol();
  const result = await db().runTransaction(async (tx) => {
    const [mapping, configSnap] = await tx.getAll(mapRef, configRef());
    if (mapping.get("bookingId"))
      return mapping.get("status") === "cancelled" && order.modifiedAt > mapping.get("modifiedAt")
        ? reactivated
        : ({ result: "unchanged" } as const);
    const times = period(input);
    const now = Timestamp.now();
    // A finished stay is an old order being closed on the site.
    if (times.departureAt.toMillis() < now.toMillis()) return { result: "ignored" } as const;
    const config = (configSnap.data() || defaultConfig) as BookingConfig;
    const v2 = config.loyaltyVersion === 2;

    const { customer, name } = await clientOf(tx, input, v2);
    const details = cleanDetails({
      ...emptyDetails("", input.email),
      firstName: input.firstName,
      lastName: input.lastName,
      numberOfPersons: input.numberOfPersons,
      carModel: unspecified,
      carType: unspecified,
      address: input.address,
      country: input.country || "România",
      city: input.city,
      postalCode: input.postalCode,
      orderNotes: input.notes,
    });
    await tx.get(db().doc("availability/version"));
    const places = await availability({ ...input, name, flight: "" }, tx, undefined, config);
    const warnings = [
      places.duplicateReservation && "mașina are deja o rezervare în această perioadă",
      places.fullDays.length > 0 && `nu mai sunt locuri libere (${places.fullDays.join(", ")})`,
      !phoneSchema.safeParse(input.phone).success && "telefonul nu pare corect",
      !validPlate(input.licensePlate) && "numărul auto nu pare corect",
    ].filter(Boolean);

    const code = `IAS-${ref.id.slice(0, 10).toUpperCase()}`;
    const { days, ...schedule } = times;
    const linked = !!customer.ownerUid;
    const booking: FirebaseFirestore.DocumentData = {
      ...(v2
        ? {
            loyaltyV2: {
              enabled: linked && config.loyaltyEnabled,
              threshold: config.reservationsPerFreeDay || 4,
              freeDaysApplied: 0,
              freeDay: "none",
              awarded: false,
              reversed: false,
              methodDiscount: 0,
            },
          }
        : {}),
      paymentMethod: input.paymentMethod,
      customerDetails: details,
      name,
      phone: input.phone,
      licensePlate: input.licensePlate,
      flight: "",
      arrival: input.arrival,
      departure: input.departure,
      ...schedule,
      code,
      ownerUid: customer.ownerUid,
      customerId: customer.id,
      source: "website",
      websiteOrder: order.orderNumber,
      bookingStatus: "confirmed",
      paymentStatus: "unpaid",
      movementStatus: "waiting",
      arrivedAt: null,
      departedAt: null,
      createdAt: now,
      updatedAt: now,
      pricing: {
        manualAdjustmentBani: 0,
        discountPercent: 0,
        days,
        dailyRateBani: Math.round(input.totalBani / days),
        subtotalBani: input.totalBani,
        discountBani: 0,
        totalBani: input.totalBani,
        configRevision: config.revision,
        discountSource: "none",
      },
      revision: 1,
      paidAmountBani: 0,
      priceDifferenceBani: 0,
      loyaltyAwarded: false,
      loyaltyPoints: 0,
      pointsPerDay: config.pointsPerDay,
      loyaltyEnabled: linked && config.loyaltyEnabled,
      benefitId: null,
      searchPrefixes: prefixes(name, input.phone, input.licensePlate, code),
    };
    const nextCustomer = {
      ...(v2 ? initializeFreeDays(customer) : customer),
      revision: customer.revision + 1,
    };
    const freeDaysBefore = nextCustomer.freeDays || zeroFreeDays();
    if (input.paid) awardOnlineStay(booking, nextCustomer, config, ref.id);
    else {
      nextCustomer.reservationCount++;
      if (booking.loyaltyV2?.enabled) {
        nextCustomer.freeDays = earnDay(freeDaysBefore, booking.loyaltyV2.threshold);
        booking.loyaltyV2.awarded = true;
      }
    }
    const [notifyStaff, notifyOwner] = [
      await prepareNotices(
        tx, null, true, hash([ref.id, "created"]), ref.id,
        warnings.length ? "Rezervare de pe site, de verificat" : "Rezervare nouă de pe site",
        [code, input.licensePlate, ...warnings].filter(Boolean).join(" · "),
      ),
      await prepareNotices(
        tx, customer.ownerUid, false, hash([ref.id, "created"]), ref.id,
        "Rezervare confirmată", `${code} · ${input.licensePlate}`,
      ),
    ];

    tx.create(ref, booking);
    customerWrite(tx, nextCustomer);
    projection(tx, ref.id, null, booking);
    scheduleReminders(tx, ref.id, booking, config);
    notifyStaff();
    notifyOwner();
    const ledger = db().collection(`customers/${customer.id}/loyaltyLedger`);
    if (booking.loyaltyV2?.awarded)
      tx.create(ledger.doc(`v2_${ref.id}_1`), {
        actorUid: actor, bookingId: ref.id, action: "create",
        before: freeDaysBefore, after: nextCustomer.freeDays, createdAt: now,
      });
    else if (booking.loyaltyPoints)
      tx.create(ledger.doc(`payment_${ref.id}`), {
        actorUid: actor, bookingId: ref.id, action: "earn", delta: booking.loyaltyPoints,
        reason: "Plată online pe site", createdAt: now,
      });
    tx.create(ref.collection("audit").doc("created"), {
      actorUid: actor,
      action: "create",
      reason: `Comanda #${order.orderNumber} de pe site`,
      createdAt: now,
    });
    tx.set(db().doc("availability/version"), { updatedAt: now });
    tx.set(mapRef, {
      source: "woocommerce",
      orderId: order.orderId,
      orderNumber: order.orderNumber,
      bookingId: ref.id,
      status: "imported",
      modifiedAt: order.modifiedAt,
      updatedAt: now,
    }, { merge: true });
    return { result: "created", code } as const;
  });
  return result === reactivated
    ? flagOrder(order, "reactivated", "Comanda a fost reactivată pe site, dar rezervarea este anulată aici.")
    : (result as WebsiteOrderResult);
}

/** The client's file: by email, as when staff add a client; an existing file is not rewritten. */
async function clientOf(
  tx: FirebaseFirestore.Transaction,
  input: NonNullable<WebsiteOrder["booking"]>,
  v2: boolean,
): Promise<{ customer: LoyaltyRecord; name: string }> {
  const name = `${input.firstName} ${input.lastName}`.trim();
  const [guest, matches] = await Promise.all([
    input.email ? matchingGuest(tx, input.email) : null,
    input.email ? tx.get(db().collection("customers").where("email", "==", input.email).limit(10)) : null,
  ]);
  if (guest) assertNotDeleting(guest);
  const owned = guest ? await ownedCustomer(tx, guest.id) : undefined;
  const existing: DocumentSnapshot | undefined =
    owned || matches?.docs.find((doc) => !doc.get("deletionInProgress"));
  if (existing) {
    assertNotDeleting(existing);
    return { customer: { ...existing.data(), id: existing.id } as LoyaltyRecord, name };
  }
  const empty = emptyCustomer(
    guest ? `guest_${guest.id}` : `manual_${randomUUID()}`,
    { name: guest?.get("name") || name, phone: guest?.get("phone") || input.phone },
    guest?.id || null,
    input.email,
  );
  const customer = v2 ? initializeFreeDays(empty) : empty;
  if (guest) return { customer, name };
  const car = { id: randomUUID(), plate: input.licensePlate, model: unspecified, type: unspecified };
  const profile = {
    firstName: input.firstName,
    lastName: input.lastName,
    savedBilling: billingOnly({
      ...emptyDetails("", input.email),
      address: input.address,
      country: input.country || "România",
      city: input.city,
      postalCode: input.postalCode,
    }),
    cars: [car],
    preferredCarId: car.id,
  };
  return { customer: { ...customer, profile } as LoyaltyRecord, name };
}

async function cancelOrder(order: WebsiteOrder): Promise<WebsiteOrderResult> {
  const mapRef = mappingRef(order.orderId);
  const reason = order.reason || "Comanda a fost anulată pe site.";
  for (let attempt = 1; ; attempt++) {
    const mapping = await mapRef.get();
    const bookingId = mapping.get("bookingId") as string | undefined;
    // Never imported: a failed payment or an order older than the integration.
    if (!bookingId) return { result: "ignored" };
    const booking = await db().doc(`bookings/${bookingId}`).get();
    if (!booking.exists || booking.get("bookingStatus") === "cancelled") {
      if (mapping.get("status") !== "cancelled")
        await mapRef.update({ status: "cancelled", modifiedAt: order.modifiedAt, updatedAt: Timestamp.now() });
      return { result: "unchanged" };
    }
    if (booking.get("movementStatus") === "parked")
      return flagOrder(order, "parked", `${reason} Mașina este în parcare, deci rezervarea a rămas activă.`);
    if (booking.get("movementStatus") === "departed") return { result: "unchanged" };
    const revision = booking.get("revision") as number;
    try {
      await mutateBooking(
        actor, bookingId, "cancel", { expectedRevision: revision, reason },
        `website-cancel-${order.orderId}-${revision}`,
      );
    } catch (error) {
      // Someone changed the booking in the meantime: decide again on its new state.
      if (error instanceof ApiError && error.status === 409 && attempt < 3) continue;
      throw error;
    }
    const code = booking.get("code") as string;
    await db().runTransaction(async (tx) => {
      const notify = await prepareNotices(
        tx, null, true, hash([mapRef.id, "cancelled"]), bookingId,
        "Rezervare anulată pe site", `${code} · ${booking.get("licensePlate")}`,
      );
      notify();
      tx.update(mapRef, { status: "cancelled", modifiedAt: order.modifiedAt, updatedAt: Timestamp.now() });
    });
    return { result: "cancelled", code };
  }
}
