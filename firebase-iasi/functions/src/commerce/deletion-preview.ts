import { getAuth } from "firebase-admin/auth";
import {
  FieldValue, Timestamp, getFirestore,
  type DocumentReference, type DocumentSnapshot, type Transaction,
} from "firebase-admin/firestore";
import { ApiError } from "../access";
import type { LoyaltyRecord } from "../contracts";
import { hash } from "./domain";
import { allocatedFreeDays, initializeFreeDays, reverseDay } from "./free-days";
import { assertNotDeleting, customerWrite, projection } from "./service";

const db = getFirestore;
const missing = () => new ApiError(404, "NOT_FOUND", "Înregistrarea nu există.");
const changed = () => new ApiError(409, "CONFLICT", "Datele s-au schimbat. Verifică din nou ce va fi șters.");
const operation = (kind: "booking" | "customer", id: string) => db().doc(`deletions/${kind}_${id}`);
const bookingsOf = (id: string) => db().collection("bookings").where("customerId", "==", id);

// Everything removed here is first copied under deletedRecords/{kind}_{id}: a header document plus one
// document per deleted original in `docs` ({ path, data }), so nothing exceeds the 1 MiB limit and a
// restore can replay every path. Writes are idempotent (set), so resumed deletions never duplicate.
type Kind = "booking" | "customer";
type Writer = { set(ref: DocumentReference, data: object, options?: { merge: boolean }): unknown };
const archiveHeader = (kind: Kind, id: string) => db().doc(`deletedRecords/${kind}_${id}`);

function archiveStart(write: Writer, kind: Kind, id: string, extra: object = {}) {
  write.set(archiveHeader(kind, id), { kind, originalId: id, status: "archiving", startedAt: Timestamp.now(), ...extra }, { merge: true });
}

function archiveDoc(write: Writer, kind: Kind, id: string, doc: DocumentSnapshot) {
  if (!doc.exists) return;
  write.set(archiveHeader(kind, id).collection("docs").doc(hash(doc.ref.path)), { path: doc.ref.path, data: doc.data()! });
}

async function archiveTree(kind: Kind, id: string, ref: DocumentReference) {
  for (const collection of await ref.listCollections()) {
    let last: DocumentSnapshot | undefined;
    for (;;) {
      const page = await (last ? collection.orderBy("__name__").startAfter(last) : collection.orderBy("__name__")).limit(200).get();
      if (page.empty) break;
      const batch = db().batch();
      for (const doc of page.docs) archiveDoc(batch, kind, id, doc);
      await batch.commit();
      last = page.docs[page.docs.length - 1];
      for (const doc of page.docs) await archiveTree(kind, id, doc.ref);
    }
  }
}

function bookingSummary(booking: DocumentSnapshot) {
  const data = booking.data()!;
  return {
    id: booking.id,
    code: data.code || booking.id,
    licensePlate: data.licensePlate || "",
    paymentNeedsReview: data.paymentStatus === "paid_online" ||
      data.bookingStatus === "pending_payment" || Boolean(data.stripePaymentIntentId),
  };
}

function version(...docs: DocumentSnapshot[]) {
  return hash(docs.map((doc) => [doc.ref.path, doc.updateTime?.seconds, doc.updateTime?.nanoseconds]));
}

export async function previewBookingDeletion(id: string) {
  const [booking, job] = await db().getAll(db().doc(`bookings/${id}`), operation("booking", id));
  if (job.exists) return { token: job.get("token"), resume: true };
  if (!booking.exists) throw missing();
  return { booking: bookingSummary(booking), token: version(booking) };
}

async function customerSnapshot(tx: Transaction, id: string) {
  const customer = await tx.get(db().doc(`customers/${id}`));
  if (!customer.exists) throw missing();
  const uid = customer.get("ownerUid") as string | null;
  const [bookings, owner] = await Promise.all([
    tx.get(bookingsOf(id)),
    uid ? tx.get(db().doc(`users/${uid}`)) : null,
  ]);
  if (uid) {
    const [staff, customers, ownedBookings] = await Promise.all([
      tx.get(db().doc(`staffAccess/${uid}`)),
      tx.get(db().collection("customers").where("ownerUid", "==", uid).limit(2)),
      tx.get(db().collection("bookings").where("ownerUid", "==", uid)),
    ]);
    if (staff.exists || customers.size > 1 || ownedBookings.docs.some((row) => row.get("customerId") !== id) ||
        (owner?.exists && owner.get("kind") !== "guest"))
      throw new ApiError(409, "CONFLICT", "Contul este asociat altor fișe sau rezervări. Verifică asocierile înainte de ștergere.");
  }
  return {
    customer, uid, owner, bookings: bookings.docs,
    token: version(customer, ...(owner ? [owner] : []), ...bookings.docs),
  };
}

export async function previewCustomerDeletion(id: string) {
  return db().runTransaction(async (tx) => {
    const job = await tx.get(operation("customer", id));
    if (job.exists) return { token: job.get("token"), resume: true };
    const { customer, uid, bookings, token } = await customerSnapshot(tx, id);
    return {
      customer: { name: customer.get("name") || "", hasMobileAccount: Boolean(uid) },
      bookingCount: bookings.length,
      blockedBookings: bookings.map(bookingSummary).filter((booking) => booking.paymentNeedsReview),
      token,
    };
  }, { readOnly: true });
}

function correctLoyalty(tx: Transaction, customer: DocumentSnapshot, booking: DocumentSnapshot, threshold: number) {
  if (!customer.exists) return;
  const data = booking.data()!;
  const old = customer.data() as LoyaltyRecord;
  const next = data.loyaltyV2 ? initializeFreeDays(old) : { ...old };
  next.revision++;
  if (data.bookingStatus === "confirmed") next.reservationCount = Math.max(0, next.reservationCount - 1);
  const loyalty = data.loyaltyV2;
  if (loyalty && !loyalty.reversed && next.freeDays) {
    if (loyalty.freeDay === "reserved") next.freeDays.reserved = Math.max(0, next.freeDays.reserved - allocatedFreeDays(loyalty));
    if (loyalty.freeDay === "reserved" || loyalty.freeDay === "consumed") next.freeDays.available += allocatedFreeDays(loyalty);
    if (loyalty.awarded) next.freeDays = reverseDay(next.freeDays, loyalty.threshold);
  }
  if (!loyalty && data.loyaltyAwarded) {
    const prior = next.points;
    next.points = Math.max(0, prior - (data.loyaltyPoints || 0));
    if (next.benefitStatus === "available" && prior >= threshold && next.points < threshold) {
      next.benefitStatus = "none";
      next.benefitId = null;
      next.benefitPercent = 0;
    }
  }
  if (next.reservedBookingId === booking.id) {
    next.reservedBookingId = null;
    next.benefitStatus = "available";
  } else if (data.loyaltyAwarded && data.benefitId && next.benefitId === data.benefitId &&
      next.benefitStatus === "consumed") {
    next.benefitStatus = "available";
  }
  customerWrite(tx, next);
}

async function scrubCommands(field: string, id: string) {
  const query = db().collection("idempotency").where(`result.${field}`, "==", id).limit(200);
  for (;;) {
    const matches = await query.get();
    if (matches.empty) return;
    const batch = db().batch();
    for (const doc of matches.docs)
      batch.set(doc.ref, { fingerprint: "", createdAt: Timestamp.now() });
    await batch.commit();
  }
}

async function cleanupBooking(id: string, customerId: string) {
  await archiveTree("booking", id, db().doc(`bookings/${id}`));
  const notifications = await db().collectionGroup("notifications").where("bookingId", "==", id).get();
  for (const notification of notifications.docs) {
    const user = notification.ref.parent.parent!;
    if (user.parent.id !== "users") continue;
    await db().runTransaction(async (tx) => {
      const meta = user.collection("meta").doc("notifications");
      const [current, inbox] = await tx.getAll(notification.ref, meta);
      if (!current.exists) return;
      archiveDoc(tx, "booking", id, current);
      if (inbox.exists && !current.get("readAt") && current.get("sequence") > (inbox.get("readThrough") || 0))
        tx.update(meta, { unread: Math.max(0, (inbox.get("unread") || 0) - 1) });
      tx.delete(notification.ref);
    });
  }
  const ledgerQuery = db().collection(`customers/${customerId}/loyaltyLedger`).where("bookingId", "==", id).limit(200);
  for (;;) {
    const ledger = await ledgerQuery.get();
    if (ledger.empty) break;
    const batch = db().batch();
    for (const entry of ledger.docs) {
      archiveDoc(batch, "booking", id, entry);
      batch.delete(entry.ref);
    }
    await batch.commit();
  }
  await db().recursiveDelete(db().doc(`bookings/${id}`));
  await scrubCommands("booking.id", id);
  await archiveHeader("booking", id).set({ status: "archived", completedAt: Timestamp.now() }, { merge: true });
}

export async function deleteBooking(id: string, token: string, cascadeCustomer?: string) {
  const job = operation("booking", id);
  const bookingRef = db().doc(`bookings/${id}`);
  const customerId = await db().runTransaction(async (tx) => {
    const [saved, booking] = await tx.getAll(job, bookingRef);
    if (saved.exists) {
      if (!cascadeCustomer && saved.get("token") !== token) throw changed();
      return saved.get("customerId") as string | undefined;
    }
    if (!booking.exists) throw missing();
    const customerId = booking.get("customerId") as string;
    if (cascadeCustomer ? cascadeCustomer !== customerId : version(booking) !== token) throw changed();
    const [customer, config] = await tx.getAll(db().doc(`customers/${customerId}`), db().doc("publicConfig/booking"));
    if (!cascadeCustomer) {
      assertNotDeleting(customer);
      correctLoyalty(tx, customer, booking, config.get("benefitThreshold") || 100);
    }
    archiveStart(tx, "booking", id, { customerId, customerDeletionId: cascadeCustomer ?? null, summary: bookingSummary(booking) });
    archiveDoc(tx, "booking", id, booking);
    projection(tx, id, booking.data()!, null);
    for (const kind of ["arrival", "departure"] as const) {
      const jobId = `${id}_${kind}`;
      tx.delete(db().doc(`jobs/${jobId}`));
      const time = booking.get(`${kind}At`)?.toMillis();
      if (time !== undefined) tx.delete(db().doc(`reminderEvents/${hash([jobId, time])}`));
    }
    tx.set(db().doc("availability/version"), { updatedAt: Timestamp.now() });
    tx.delete(bookingRef);
    tx.create(job, { token, customerId, bookingId: id, pending: true });
    return customerId;
  });
  if (customerId) {
    await cleanupBooking(id, customerId);
    await job.update({ customerId: FieldValue.delete(), bookingId: FieldValue.delete(), pending: false, completedAt: Timestamp.now() });
  }
  return { done: true };
}

export async function deleteCustomer(id: string, token: string) {
  const job = operation("customer", id);
  const state = await db().runTransaction(async (tx) => {
    const saved = await tx.get(job);
    if (saved.exists) {
      if (saved.get("token") !== token) throw changed();
      return { done: Boolean(saved.get("completedAt")), uid: saved.get("uid") as string | null };
    }
    const { customer, uid, owner, token: current } = await customerSnapshot(tx, id);
    if (current !== token) throw changed();
    archiveStart(tx, "customer", id, { uid });
    archiveDoc(tx, "customer", id, customer);
    if (owner?.exists) archiveDoc(tx, "customer", id, owner);
    tx.update(customer.ref, { deletionInProgress: true });
    if (owner?.exists) tx.update(owner.ref, { deletionInProgress: true });
    tx.create(job, { token, uid, pending: true, targetCustomer: id });
    return { done: false, uid };
  });
  if (state.done) return { done: true };

  const pending = await db().collection("deletions").where("customerId", "==", id).limit(10).get();
  for (const booking of pending.docs) await deleteBooking(booking.get("bookingId"), "", id);
  const bookings = await bookingsOf(id).limit(10).get();
  for (const booking of bookings.docs) await deleteBooking(booking.id, "", id);
  if (pending.size === 10 || bookings.size === 10) return { done: false };

  const customer = db().doc(`customers/${id}`);
  const user = state.uid ? db().doc(`users/${state.uid}`) : null;
  for (const ref of [customer, ...(user ? [user] : [])]) await archiveTree("customer", id, ref);
  if (state.uid) {
    try {
      const account = await getAuth().getUser(state.uid).catch((error: { code?: string }) => {
        if (error.code === "auth/user-not-found") return null;
        throw error;
      });
      // Credentials are never copied; a restore recreates the account from this metadata only.
      if (account) await archiveHeader("customer", id).set({
        auth: {
          uid: account.uid, email: account.email ?? null, displayName: account.displayName ?? null,
          phoneNumber: account.phoneNumber ?? null, disabled: account.disabled,
          providers: account.providerData.map((provider) => provider.providerId),
        },
      }, { merge: true });
      await getAuth().deleteUser(state.uid);
    } catch (error) {
      if ((error as { code?: string }).code !== "auth/user-not-found") throw error;
    }
  }
  for (const ref of [customer, ...(user ? [user] : [])])
    for (const collection of await ref.listCollections()) await db().recursiveDelete(collection);

  for (const field of ["customer.id", "loyalty.id", "id"])
    await scrubCommands(field, id);

  return db().runTransaction(async (tx) => {
    const saved = await tx.get(job);
    if (saved.get("completedAt")) return { done: true };
    const [remaining, cleanup] = await Promise.all([
      tx.get(bookingsOf(id).limit(1)),
      tx.get(db().collection("deletions").where("customerId", "==", id).limit(1)),
    ]);
    if (!remaining.empty || !cleanup.empty) return { done: false };
    if (user) {
      const [identities, sessions] = await Promise.all([
        tx.get(db().collection("emailIdentities").where("uid", "==", user.id)),
        tx.get(db().collection("guestSessions").where("uid", "==", user.id)),
      ]);
      for (const doc of [...identities.docs, ...sessions.docs]) {
        archiveDoc(tx, "customer", id, doc);
        tx.delete(doc.ref);
      }
      tx.delete(user);
    }
    tx.delete(customer);
    tx.set(archiveHeader("customer", id), { status: "archived", completedAt: Timestamp.now() }, { merge: true });
    tx.update(job, { completedAt: Timestamp.now(), uid: FieldValue.delete(), targetCustomer: FieldValue.delete(), pending: false });
    return { done: true };
  });
}

export async function resumeDeletions() {
  const pending = await db().collection("deletions").where("pending", "==", true).limit(20).get();
  for (const job of pending.docs) {
    try {
      if (job.get("targetCustomer")) await deleteCustomer(job.get("targetCustomer"), job.get("token"));
      else if (job.get("bookingId")) await deleteBooking(job.get("bookingId"), job.get("token"));
    } catch (error) {
      console.error("Deletion retry failed", job.id, (error as { code?: string }).code);
    }
  }
}
