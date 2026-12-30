const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { initializeApp, getApps } = require("firebase-admin/app");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { createApp } = require("../lib/app");
const { defaultConfig } = require("../lib/commerce/domain");

const KEY = "local-integration-key";
const PATH = "/v1/integrations/website/bookings";
const STAFF = "website-staff";
const day = (offset) => new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);
let server, base, sequence = 5000;
const db = () => getFirestore();

async function send(body, key = KEY) {
  const response = await fetch(base + PATH, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key ? { "X-Client-Authorization": `Integration ${key}` } : {}) },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
function order(booking = {}, extra = {}) {
  const orderId = String(++sequence);
  return {
    orderId, orderNumber: orderId, modifiedAt: new Date().toISOString(), state: "active", reason: "",
    booking: booking && {
      firstName: "Ana", lastName: "Popescu", email: `site-${orderId}@example.com`, phone: "0700 123 456",
      licensePlate: `is${orderId.slice(-2)}abc`, numberOfPersons: 2,
      arrival: `${day(5)}T10:30`, departure: `${day(8)}T18:00`,
      address: "", country: "România", city: "", postalCode: "",
      notes: `Comanda site #${orderId}`, paymentMethod: "at_parking", paid: false, totalBani: 15000, ...booking,
    },
    ...extra,
  };
}
const cancelled = (source, reason = "Comanda a fost anulată pe site.") => ({
  ...source, state: "cancelled", reason, booking: null, modifiedAt: new Date(Date.now() + 1000).toISOString(),
});
async function bookingOf(code) {
  const found = await db().collection("bookings").where("code", "==", code).get();
  assert.equal(found.size, 1);
  return found.docs[0];
}
const bookingsOfOrder = async (o) =>
  (await db().collection("bookings").where("websiteOrder", "==", o.orderNumber).get()).size;
async function notices(uid = STAFF) {
  const rows = await db().collection(`users/${uid}/notifications`).orderBy("sequence", "desc").get();
  return rows.docs.map((row) => row.data());
}
async function created(o) {
  const response = await send(o);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.result, "created");
  return bookingOf(response.body.code);
}
const configure = (extra = {}) => db().doc("publicConfig/booking").set({
  ...defaultConfig, configured: true, revision: 7, dailyRateBani: 1990, requestsEnabled: true, capacity: 300,
  loyaltyEnabled: true, loyaltyVersion: 2, reservationsPerFreeDay: 4, ...extra,
});

before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST) throw Error("Emulators required");
  process.env.GCLOUD_PROJECT = "demo-parcare-iasi";
  process.env.IASI_INTEGRATION_KEY = KEY;
  if (!getApps().length) initializeApp({ projectId: process.env.GCLOUD_PROJECT });
  await fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-parcare-iasi/databases/(default)/documents`,
    { method: "DELETE" },
  );
  await db().doc(`staffAccess/${STAFF}`).set({ role: "admin", enabled: true });
  await configure();
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test("only the integration key opens the website route", async () => {
  assert.equal((await send(order(), null)).status, 401);
  assert.equal((await send(order(), "wrong")).status, 401);
  delete process.env.IASI_INTEGRATION_KEY;
  try {
    assert.equal((await send(order(), "")).status, 503);
    assert.equal((await send(order())).status, 503);
  } finally {
    process.env.IASI_INTEGRATION_KEY = KEY;
  }
  assert.equal((await db().collection("bookings").get()).size, 0);
});

test("pay-at-parking order becomes a confirmed, unpaid booking in the shared structure", async () => {
  const o = order({ licensePlate: "is 10-abc" });
  const snap = await created(o), b = snap.data();
  assert.equal(b.source, "website");
  assert.equal(b.websiteOrder, o.orderNumber);
  assert.equal(b.bookingStatus, "confirmed");
  assert.equal(b.paymentStatus, "unpaid");
  assert.equal(b.paymentMethod, "at_parking");
  assert.equal(b.paidAmountBani, 0);
  assert.equal(b.licensePlate, "IS 10 ABC");
  assert.equal(b.name, "Ana Popescu");
  assert.equal(b.arrival, o.booking.arrival);
  assert.equal(b.arrivalDay, day(5));
  assert.equal(b.pricing.days, 4);
  assert.equal(b.pricing.totalBani, 15000); // the site's price, not 4 × 19,90
  assert.equal(b.customerDetails.numberOfPersons, 2);
  assert.equal(b.customerDetails.carModel, "Nespecificat");
  assert.equal("days" in b, false);
  const customer = await db().doc(`customers/${b.customerId}`).get();
  assert.equal(customer.get("email"), o.booking.email);
  assert.equal(customer.get("reservationCount"), 1);
  assert.equal(customer.get("ownerUid"), null);
  assert.equal(customer.get("profile.cars")[0].plate, "IS 10 ABC");
  const movement = await db().doc(`movements/${snap.id}_arrival`).get();
  assert.equal(movement.get("active"), true);
  assert.equal((await db().doc(`dailyStats/${day(5)}`).get()).get("arrivals"), 1);
  const [notice] = await notices();
  assert.equal(notice.title, "Rezervare nouă de pe site");
  assert.equal(notice.bookingId, snap.id);
  assert.equal((await snap.ref.collection("audit").doc("created").get()).get("actorUid"), "website");
});

test("card order is recorded as paid online with the site's total", async () => {
  const b = (await created(order({ paymentMethod: "online", paid: true, totalBani: 60000 }))).data();
  assert.equal(b.bookingStatus, "confirmed");
  assert.equal(b.paymentStatus, "paid_online");
  assert.equal(b.paidAmountBani, 60000);
  assert.equal((await db().doc(`customers/${b.customerId}`).get()).get("reservationCount"), 1);
});

test("the same order sent again, even at the same moment, makes one booking", async () => {
  const o = order();
  const results = await Promise.all([send(o), send(o), send(o)]);
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200]);
  assert.deepEqual(results.map((r) => r.body.result).sort(), ["created", "unchanged", "unchanged"]);
  assert.equal((await send({ ...o, modifiedAt: new Date().toISOString() })).body.result, "unchanged");
  assert.equal(await bookingsOfOrder(o), 1);
});

test("a second order with the same email uses the same client file and leaves it as it was", async () => {
  const email = "returning@example.com";
  const first = (await created(order({ email, licensePlate: "IS 21 AAA" }))).data();
  const before = (await db().doc(`customers/${first.customerId}`).get()).data();
  const second = (await created(order({ email, firstName: "Alt", lastName: "Nume", phone: "0711222333", licensePlate: "IS 22 BBB" }))).data();
  assert.equal(second.customerId, first.customerId);
  assert.equal(second.name, "Alt Nume");
  const after = (await db().doc(`customers/${first.customerId}`).get()).data();
  assert.equal(after.name, before.name);
  assert.equal(after.phone, before.phone);
  assert.deepEqual(after.profile, before.profile);
  assert.equal(after.reservationCount, 2);
});

test("orders without a usable email stay separate clients", async () => {
  const a = (await created(order({ email: "", licensePlate: "IS 31 AAA" }))).data();
  const b = (await created(order({ email: "nu-e-email", licensePlate: "IS 32 AAA" }))).data();
  assert.notEqual(a.customerId, b.customerId);
});

test("a client with an app account sees the booking and earns, then loses, its loyalty step", async () => {
  const session = await fetch(base + "/v1/guest/session", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "app-client@example.com", phone: "0700999888" }),
  });
  const { profile, sessionToken } = await session.json();
  const o = order({ email: "App-Client@example.com", licensePlate: "IS 41 APP" });
  const snap = await created(o);
  assert.equal(snap.get("ownerUid"), profile.uid);
  const mine = await fetch(base + "/v1/bookings", { headers: { Authorization: `Guest ${sessionToken}` } });
  assert.deepEqual((await mine.json()).items.map((b) => b.id), [snap.id]);
  const customer = db().doc(`customers/${snap.get("customerId")}`);
  assert.equal((await customer.get()).get("freeDays.progress"), 1);
  assert.equal((await notices(profile.uid))[0].title, "Rezervare confirmată");
  assert.equal((await send(cancelled(o))).body.result, "cancelled");
  assert.equal((await customer.get()).get("freeDays.progress"), 0);
  assert.equal((await customer.get()).get("reservationCount"), 0);
});

test("cancelling or refunding the order cancels the booking once and tells the staff", async () => {
  const o = order({ paymentMethod: "online", paid: true });
  const snap = await created(o);
  const refund = cancelled(o, "Comanda a fost rambursată pe site.");
  const result = await send(refund);
  assert.deepEqual(result.body, { result: "cancelled", code: snap.get("code") });
  const b = (await snap.ref.get()).data();
  assert.equal(b.bookingStatus, "cancelled");
  assert.equal((await db().doc(`movements/${snap.id}_arrival`).get()).get("active"), false);
  assert.equal((await notices())[0].title, "Rezervare anulată pe site");
  const audit = await snap.ref.collection("audit").doc(String(b.revision)).get();
  assert.equal(audit.get("reason"), refund.reason);
  assert.equal((await send(refund)).body.result, "unchanged");
  // An older delivery that arrives late changes nothing; a real reactivation asks for a person.
  assert.equal((await send(o)).body.result, "unchanged");
  const again = { ...o, modifiedAt: new Date(Date.now() + 60_000).toISOString() };
  assert.equal((await send(again)).body.result, "attention");
  assert.equal((await send(again)).body.result, "unchanged");
  assert.match((await notices())[0].message, /reactivată/);
  assert.equal(await bookingsOfOrder(o), 1);
});

test("an order that never became a booking is ignored when it is cancelled", async () => {
  const o = order();
  assert.equal((await send(cancelled(o))).body.result, "ignored");
  assert.equal(await bookingsOfOrder(o), 0);
});

test("a parked car keeps its booking; the staff is told once", async () => {
  const o = order();
  const snap = await created(o);
  await snap.ref.update({ movementStatus: "parked", arrivedAt: Timestamp.now() });
  assert.equal((await send(cancelled(o))).body.result, "attention");
  assert.equal((await send(cancelled(o))).body.result, "unchanged");
  assert.equal((await snap.ref.get()).get("bookingStatus"), "confirmed");
  const [notice] = await notices();
  assert.match(notice.title, new RegExp(`Comanda #${o.orderNumber}`));
  assert.equal(notice.bookingId, snap.id);
});

test("a full car park or an overlapping plate never loses a site booking", async () => {
  await created(order({ licensePlate: "IS 51 DUP" }));
  await created(order({ licensePlate: "IS 51 DUP" }));
  assert.match((await notices())[0].message, /are deja o rezervare/);
  await configure({ capacity: 1 });
  try {
    await created(order({ licensePlate: "IS 52 FUL" }));
    const [notice] = await notices();
    assert.equal(notice.title, "Rezervare de pe site, de verificat");
    assert.match(notice.message, /nu mai sunt locuri libere/);
  } finally {
    await configure();
  }
});

test("odd phone or plate is saved and flagged", async () => {
  const b = (await created(order({ phone: "abc", licensePlate: "???", firstName: "x".repeat(300) }))).data();
  assert.equal(b.phone, "abc");
  assert.ok(b.name.length <= 100);
  assert.match((await notices())[0].message, /telefonul nu pare corect · numărul auto nu pare corect/);
});

test("an unreadable order alerts the staff once and is imported after it is fixed", async () => {
  const broken = { ...order(null), reason: "Lipsește ora sosirii." };
  assert.equal((await send(broken)).body.result, "attention");
  assert.equal((await send(broken)).body.result, "unchanged");
  const [notice] = await notices();
  assert.equal(notice.title, `Comanda #${broken.orderNumber} de pe site trebuie verificată`);
  assert.equal(notice.message, "Lipsește ora sosirii.");
  assert.equal(notice.bookingId, "");
  const fixed = { ...order({ licensePlate: "IS 61 FIX" }), orderId: broken.orderId, orderNumber: broken.orderNumber };
  await created(fixed);
  assert.equal((await send(broken)).body.result, "unchanged");
  // Departure before arrival, and an hour skipped by the spring clock change.
  for (const dates of [
    { arrival: `${day(5)}T18:00`, departure: `${day(5)}T09:00` },
    { arrival: "2027-03-28T03:30", departure: "2027-03-30T10:00" },
  ]) {
    const o = order(dates);
    assert.equal((await send(o)).body.result, "attention");
    assert.equal(await bookingsOfOrder(o), 0);
  }
});

test("finished stays and malformed requests create nothing", async () => {
  const old = order({ arrival: `${day(-9)}T10:00`, departure: `${day(-5)}T10:00` });
  assert.equal((await send(old)).body.result, "ignored");
  assert.equal(await bookingsOfOrder(old), 0);
  for (const bad of [
    { ...order(), orderId: "12/../x" },
    { ...order(), extra: true },
    order({ totalBani: -1 }),
    order({ arrival: "15.01.2027" }),
  ]) assert.equal((await send(bad)).status, 400);
});

test("a booking deleted in the admin does not come back", async () => {
  const o = order();
  const snap = await created(o);
  await snap.ref.delete();
  assert.equal((await send(o)).body.result, "unchanged");
  assert.equal((await send(cancelled(o))).body.result, "unchanged");
  assert.equal(await bookingsOfOrder(o), 0);
});
