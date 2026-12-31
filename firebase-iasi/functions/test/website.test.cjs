const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { initializeApp, getApps } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { createApp } = require("../lib/app");
const { defaultConfig, localInstant } = require("../lib/commerce/domain");
const { processNotificationJobs } = require("../lib/commerce/service");

const KEY = "local-integration-key";
const PATH = "/v1/integrations/website/bookings";
const STAFF = "website-staff";
const day = (offset) => new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);
let server, base, token, sequence = 5000;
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
      arrivalDay: day(5), departureDay: day(8), takeoff: "14.30", landing: "ora 18:45",
      address: "", country: "România", city: "", postalCode: "",
      notes: "", paymentMethod: "at_parking", paid: false, totalBani: 15000, refundedBani: 0, ...booking,
    },
    ...extra,
  };
}
/** The same order after a change on the site. */
const later = (source, booking = {}, seconds = 1) => ({
  ...source, booking: { ...source.booking, ...booking }, modifiedAt: new Date(Date.now() + seconds * 1000).toISOString(),
});
async function admin(method, path, body) {
  const response = await fetch(base + "/v1" + path, {
    method, body: body && JSON.stringify(body),
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
  });
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text };
}
/** Staff saves the booking form with some fields changed. */
async function edit(ref, change, extra = {}) {
  const b = (await ref.get()).data();
  const { name, phone, licensePlate, flight, arrival, departure, customerDetails } = b;
  return admin("PATCH", `/admin/bookings/${ref.id}`, {
    expectedRevision: b.revision, reason: "",
    details: { name, phone, licensePlate, flight, arrival, departure, customerDetails, ...change }, ...extra,
  });
}
async function appClient(email) {
  const session = await fetch(base + "/v1/guest/session", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, phone: "0700999888" }),
  });
  return session.json();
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
  const staff = await getAuth().createUser({ uid: STAFF, email: "website-staff@example.com", password: "Local-Only-123456!" });
  await getAuth().setCustomUserClaims(staff.uid, { role: "admin" });
  const login = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=emulator`,
    { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "website-staff@example.com", password: "Local-Only-123456!", returnSecureToken: true }) },
  );
  token = (await login.json()).idToken;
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
  // No agreed hours: whole days, marked as such, with the flight hours kept apart as typed.
  assert.equal(b.arrival, `${day(5)}T00:00`);
  assert.equal(b.departure, `${day(8)}T23:59`);
  assert.equal(b.arrivalEstimated, true);
  assert.equal(b.departureEstimated, true);
  assert.deepEqual(b.flightHours, { takeoff: "14.30", landing: "ora 18:45" });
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
  assert.equal(movement.get("estimated"), true);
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
  const { profile, sessionToken } = await appClient("app-client@example.com");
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
  const b = (await created(order({ phone: "abc", licensePlate: "ABC", firstName: "x".repeat(300) }))).data();
  assert.equal(b.phone, "abc");
  assert.ok(b.name.length <= 100);
  assert.match((await notices())[0].message, /telefonul nu pare corect · numărul auto nu pare corect/);
  await created(order({ phone: "", licensePlate: "" }));
  assert.match((await notices())[0].message, /lipsește telefonul · numărul auto lipsește sau nu poate fi citit/);
});

test("an unreadable order alerts the staff once and is imported after it is fixed", async () => {
  const broken = { ...order(null), reason: "Datele de intrare și ieșire nu pot fi citite." };
  assert.equal((await send(broken)).body.result, "attention");
  assert.equal((await send(broken)).body.result, "unchanged");
  const [notice] = await notices();
  assert.equal(notice.title, `Comanda #${broken.orderNumber} de pe site trebuie verificată`);
  assert.equal(notice.message, "Datele de intrare și ieșire nu pot fi citite.");
  assert.equal(notice.bookingId, "");
  const fixed = { ...order({ licensePlate: "IS 61 FIX" }), orderId: broken.orderId, orderNumber: broken.orderNumber };
  await created(fixed);
  assert.equal((await send(broken)).body.result, "unchanged");
  // Departure before arrival, and a day that does not exist.
  for (const dates of [
    { arrivalDay: day(6), departureDay: day(5) },
    { arrivalDay: "2027-02-30", departureDay: "2027-03-02" },
  ]) {
    const o = order(dates);
    assert.equal((await send(o)).body.result, "attention");
    assert.equal(await bookingsOfOrder(o), 0);
  }
});

test("finished stays and malformed requests create nothing", async () => {
  const old = order({ arrivalDay: day(-9), departureDay: day(-5) });
  assert.equal((await send(old)).body.result, "ignored");
  assert.equal(await bookingsOfOrder(old), 0);
  for (const bad of [
    { ...order(), orderId: "12/../x" },
    { ...order(), extra: true },
    order({ totalBani: -1 }),
    order({ arrivalDay: "15.01.2027" }),
    order({ arrival: "2027-01-15T10:00" }),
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

test("a one-day stay and stays over both clock changes cover their whole days", async () => {
  for (const [arrivalDay, departureDay, days, hours] of [
    [day(5), day(5), 1, 24], ["2027-03-28", "2027-03-28", 1, 23], ["2027-10-31", "2027-10-31", 1, 25], ["2027-03-27", "2027-03-29", 3, 71],
  ]) {
    const b = (await created(order({ arrivalDay, departureDay }))).data();
    assert.equal(b.pricing.days, days);
    assert.equal(b.pricing.totalBani, 15000);
    assert.equal(b.departureAt.toMillis() - b.arrivalAt.toMillis(), hours * 3600_000 - 60_000, arrivalDay);
    assert.equal(b.arrivalAt.toMillis(), localInstant(`${arrivalDay}T00:00`).toMillis());
  }
});

test("the calendar, occupancy and export show the stay on its days, with no agreed hour", async () => {
  const days = ["2027-05-10", "2027-05-11", "2027-05-12"];
  const snap = await created(order({ arrivalDay: days[0], departureDay: days[2], licensePlate: "IS 71 CAL" }));
  for (const [date, count] of [["2027-05-09", 0], ...days.map((d) => [d, 1]), ["2027-05-13", 0]]) {
    const { body } = await admin("GET", `/admin/occupancy-forecast?day=${date}`);
    assert.equal(body.occupiedCount, count, date);
    if (count) assert.deepEqual([body.items[0].arrivalEstimated, body.items[0].departureEstimated], [true, true]);
  }
  const report = await admin("GET", "/admin/reports?from=2027-05-10&to=2027-05-12");
  assert.deepEqual(report.body.items.map((m) => [m.kind, m.scheduledLocal, m.estimated]),
    [["arrival", "2027-05-10T00:00", true], ["departure", "2027-05-12T23:59", true]]);
  const csv = (await admin("GET", "/admin/reports/export?from=2027-05-10&to=2027-05-12")).body;
  assert.match(csv, /2027-05-10 \(oră neconfirmată\)/);
  assert.equal(/00:00|23:59/.test(csv.split("\r\n").filter((row) => row.includes("IS 71 CAL")).map((row) => row.split(";")[2]).join()), false);
  await admin("POST", `/admin/bookings/${snap.id}/arrive`, { expectedRevision: 1 });
  const parked = (await admin("GET", "/admin/occupancy")).body.items.find((item) => item.id === snap.id);
  assert.equal(parked.departureEstimated, true);
});

test("setting the real hours keeps the site's total and clears only the mark that was changed", async () => {
  for (const paid of [false, true]) {
    const snap = await created(order({ paid, paymentMethod: paid ? "online" : "at_parking" }));
    const phone = await edit(snap.ref, { phone: "0711 000 111" });
    assert.equal(phone.status, 200, JSON.stringify(phone.body));
    assert.deepEqual([phone.body.booking.arrivalEstimated, phone.body.booking.departureEstimated], [true, true]);
    const hour = await edit(snap.ref, { arrival: `${day(5)}T12:30` });
    assert.equal(hour.status, 200, JSON.stringify(hour.body));
    const b = hour.body.booking;
    assert.deepEqual([b.arrivalEstimated, b.departureEstimated], [false, true]);
    assert.deepEqual(b.pricing, snap.get("pricing"));
    assert.equal(b.priceDifferenceBani, 0);
    assert.equal(b.paidAmountBani, paid ? 15000 : 0);
    assert.equal((await db().doc(`movements/${snap.id}_arrival`).get()).get("estimated"), undefined);
    assert.equal((await db().doc(`movements/${snap.id}_departure`).get()).get("estimated"), true);
    assert.equal((await snap.ref.collection("audit").doc(String(b.revision)).get()).get("reason"), `Sosire: ${day(5)} 12:30`);
    // Another number of days is a new price, so it still needs a reason; its hour stays unknown.
    const longer = { departure: `${day(9)}T23:59` };
    assert.equal((await edit(snap.ref, longer)).status, 400);
    const moved = await edit(snap.ref, longer, { reason: "Clientul stă mai mult" });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.booking.departureEstimated, true);
  }
});

test("reminders of a stay without hours come in the morning and name only the day", async () => {
  const { profile } = await appClient("reminder@example.com");
  const zone = (at) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Bucharest", dateStyle: "short", timeStyle: "short" }).format(at.toDate());
  for (const [arrivalDay, eve] of [["2027-01-20", "2027-01-19"], ["2027-07-20", "2027-07-19"]]) {
    const snap = await created(order({ email: "reminder@example.com", arrivalDay, departureDay: arrivalDay }));
    assert.equal(zone((await db().doc(`jobs/${snap.id}_arrival`).get()).get("dueAt")), `${eve} 09:00`);
    assert.equal(zone((await db().doc(`jobs/${snap.id}_departure`).get()).get("dueAt")), `${arrivalDay} 08:30`);
    for (const kind of ["arrival", "departure"]) await db().doc(`jobs/${snap.id}_${kind}`).update({ dueAt: Timestamp.fromMillis(Date.now() - 1000) });
    await processNotificationJobs();
    const sent = (await notices(profile.uid)).filter((n) => /Se apropie/.test(n.title) && n.bookingId === snap.id);
    assert.deepEqual(sent.map((n) => n.message), [`${snap.get("code")} · ${arrivalDay}`, `${snap.get("code")} · ${arrivalDay}`]);
  }
  // On the arrival day itself the reminder may still go out: the day is not over.
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Bucharest" }).format(new Date());
  const now = await created(order({ email: "reminder@example.com", arrivalDay: today, departureDay: day(3), licensePlate: "IS 72 AZI" }));
  await processNotificationJobs();
  assert.equal((await db().doc(`jobs/${now.id}_arrival`).get()).get("status"), "done");
});

test("technical hours do not block the same car from a stay that starts on the departure day", async () => {
  const email = "handover@example.com";
  const { profile, sessionToken } = await appClient(email);
  await created(order({ email, licensePlate: "IS 73 HND", arrivalDay: day(20), departureDay: day(22) }));
  await created(order({ email, licensePlate: "IS 73 HND", arrivalDay: day(22), departureDay: day(24) }));
  assert.equal((await notices())[0].title, "Rezervare nouă de pe site");
  const check = async (arrival, departure) => (await fetch(base + "/v1/availability", {
    method: "POST", headers: { Authorization: `Guest ${sessionToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ name: "Ana Popescu", phone: profile.phone, licensePlate: "IS 73 HND", flight: "", arrival, departure }),
  })).json();
  assert.equal((await check(`${day(24)}T20:00`, `${day(26)}T10:00`)).duplicateReservation, false);
  assert.equal((await check(`${day(23)}T20:00`, `${day(26)}T10:00`)).duplicateReservation, true);
});

test("an online payment made after the booking is recorded once", async () => {
  const o = order(), snap = await created(o);
  const paidOrder = later(o, { paid: true, paymentMethod: "online" });
  const results = await Promise.all([send(paidOrder), send(paidOrder)]);
  assert.ok(results.some((r) => r.body.result === "updated"), JSON.stringify(results));
  assert.equal((await send(paidOrder)).body.result, "unchanged");
  const b = (await snap.ref.get()).data();
  assert.deepEqual([b.paymentStatus, b.paymentMethod, b.paidAmountBani, b.priceDifferenceBani, b.bookingStatus], ["paid_online", "online", 15000, 0, "confirmed"]);
  assert.equal(b.revision, 2);
  assert.equal((await db().doc(`customers/${b.customerId}`).get()).get("reservationCount"), 1);

  // Already cashed at the car park, or cancelled in the admin: a person decides.
  for (const [change, words] of [[{ paymentStatus: "paid_at_site", paidAmountBani: 15000 }, /deja înregistrată/], [{ bookingStatus: "cancelled" }, /anulată aici/]]) {
    const other = order(), saved = await created(other);
    await saved.ref.update(change);
    const pay = later(other, { paid: true, paymentMethod: "online" });
    assert.equal((await send(pay)).body.result, "attention");
    assert.match((await notices())[0].message, words);
    assert.equal((await send(pay)).body.result, "unchanged");
    assert.equal((await saved.ref.get()).get("paymentStatus"), change.paymentStatus || "unpaid");
  }
});

test("later changes on the site are told once and never overwrite the admin's booking", async () => {
  const o = order({ licensePlate: "IS 74 MOD" }), snap = await created(o);
  await edit(snap.ref, { arrival: `${day(5)}T11:00`, licensePlate: "IS 75 ADM" });
  const before = (await snap.ref.get()).data();
  assert.equal((await send(later(o))).body.result, "unchanged");
  const changed = later(o, { departureDay: day(10), totalBani: 19000 }, 5);
  assert.equal((await send(changed)).body.result, "attention");
  const [notice] = await notices();
  assert.equal(notice.title, `Comanda #${o.orderNumber} a fost modificată pe site`);
  assert.equal(notice.bookingId, snap.id);
  assert.match(notice.message, new RegExp(`Perioada: ${day(5)} – ${day(10)} · Total: 190.00 lei · Rezervarea din admin a rămas neschimbată`));
  assert.equal((await send(changed)).body.result, "unchanged");
  assert.equal((await send(o)).body.result, "unchanged"); // an older delivery that arrives late
  assert.equal((await send(later(changed, { refundedBani: 5000 }, 9))).body.result, "attention");
  assert.match((await notices())[0].message, /Rambursat parțial: 50.00 lei/);
  assert.deepEqual((await snap.ref.get()).data(), before);
});
