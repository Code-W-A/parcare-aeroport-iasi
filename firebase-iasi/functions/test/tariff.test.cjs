const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore } = require("firebase-admin/firestore");
const { createApp } = require("../lib/app");
const { localInstant } = require("../lib/commerce/domain");
const { emptyDetails } = require("../lib/booking-details");
const tariff = require("../lib/tariff");

const lei = (value) => Math.round(value * 100);
// The website's grid (1–10, 15, 20, 25 and 30 days); the days between are this test's choice.
const SITE = [
  75, 100, 130, 150, 150, 175, 175, 200, 225, 250, 275, 300, 300, 300, 300,
  320, 340, 360, 380, 400, 420, 440, 460, 480, 500, 520, 540, 560, 580, 600,
].map(lei);
let server, base, admin, operator, guest;
const key = () => randomUUID();
const day = (offset) =>
  new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);
/** First offset from `from` whose next 70 days keep one clock time, so stays last whole days. */
function calm(from) {
  for (let offset = from; ; offset++) {
    const start = localInstant(day(offset) + "T10:00").toMillis();
    const end = localInstant(day(offset + 70) + "T10:00").toMillis();
    if (end - start === 70 * 86400_000) return offset;
  }
}
// A stay billed `days` calendar days: drop-off at 10:00, pick-up at 18:00 on the last day.
const period = (offset, days) => ({
  arrival: day(offset) + "T10:00",
  departure: day(offset + days - 1) + "T18:00",
});
async function identity(email, role) {
  const user = await getAuth().createUser({ email, password: "Local-Only-123456!" });
  await getAuth().setCustomUserClaims(user.uid, { role });
  await getFirestore().doc(`staffAccess/${user.uid}`).set({ role, enabled: true });
  const response = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=emulator`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, password: "Local-Only-123456!", returnSecureToken: true }),
    },
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  return { uid: body.localId, token: body.idToken };
}
async function call(method, path, user, body, idem = key()) {
  const response = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(user
        ? { Authorization: `${user.guest ? "Guest" : "Bearer"} ${user.token}` }
        : {}),
      "Idempotency-Key": idem,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}
/** Every setting the admin sends, taken from the current configuration. */
function settings(current, patch = {}) {
  return {
    expectedRevision: current.revision,
    dailyRateBani: current.dailyRateBani || 3000,
    requestsEnabled: true,
    loyaltyEnabled: current.loyaltyEnabled ?? false,
    pointsPerDay: current.pointsPerDay ?? 0,
    benefitThreshold: current.benefitThreshold ?? 100,
    benefitPercent: current.benefitPercent ?? 10,
    arrivalReminderMinutes: current.arrivalReminderMinutes ?? 0,
    departureReminderMinutes: current.departureReminderMinutes ?? 0,
    onlineDiscountPercent: current.onlineDiscountPercent ?? 0,
    atParkingDiscountPercent: current.atParkingDiscountPercent ?? 0,
    ...(current.loyaltyVersion ? { loyaltyVersion: current.loyaltyVersion } : {}),
    ...(current.reservationsPerFreeDay
      ? { reservationsPerFreeDay: current.reservationsPerFreeDay }
      : {}),
    ...patch,
  };
}
async function save(patch) {
  const current = (await call("GET", "/v1/config")).body.config;
  const saved = await call("PUT", "/v1/admin/config", admin, settings(current, patch));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return saved.body.config;
}
const quote = (stay, paymentMethod, applyBenefit = false) =>
  call("POST", "/v1/quotes", guest, { ...stay, paymentMethod, applyBenefit });
async function request(stay, licensePlate, paymentMethod = "at_parking") {
  const offer = await quote(stay, paymentMethod);
  assert.equal(offer.status, 200, JSON.stringify(offer.body));
  return send(stay, licensePlate, paymentMethod, offer.body.quote);
}
function send(stay, licensePlate, paymentMethod, offer) {
  return call("POST", "/v1/bookings/requests", guest, {
    name: "Ana Ionescu",
    phone: "+40700123456",
    licensePlate,
    flight: "RO 701",
    ...stay,
    paymentMethod,
    configRevision: offer.configRevision,
    benefitRevision: offer.benefitRevision,
    expiresAt: offer.expiresAt,
  });
}
const action = (booking, name, extra = {}) =>
  call("POST", `/v1/admin/bookings/${booking.id}/${name}`, admin, {
    expectedRevision: booking.revision,
    ...extra,
  });
const customer = () => getFirestore().doc(`customers/guest_${guest.uid}`);

before(async () => {
  if (!process.env.FIRESTORE_EMULATOR_HOST || !process.env.FIREBASE_AUTH_EMULATOR_HOST)
    throw Error("Emulators required");
  process.env.GCLOUD_PROJECT = "demo-parcare-iasi";
  initializeApp({ projectId: process.env.GCLOUD_PROJECT });
  await fetch(
    `http://${process.env.FIRESTORE_EMULATOR_HOST}/emulator/v1/projects/demo-parcare-iasi/databases/(default)/documents`,
    { method: "DELETE" },
  );
  await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/emulator/v1/projects/demo-parcare-iasi/accounts`,
    { method: "DELETE" },
  );
  server = createApp().listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await identity("admin-tariff@example.com", "admin");
  operator = await identity("operator-tariff@example.com", "operator");
  const session = await call("POST", "/v1/guest/session", null, {
    email: "guest-tariff@example.com",
    phone: "0700123456",
  });
  assert.equal(session.status, 200, JSON.stringify(session.body));
  guest = { uid: session.body.profile.uid, token: session.body.sessionToken, guest: true };
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});

test("calendar days: both end days count, across months, years and clock changes", () => {
  for (const [from, to, days] of [
    ["2027-01-01", "2027-01-01", 1],
    ["2027-01-01", "2027-01-02", 2],
    ["2027-01-01", "2027-02-14", 45],
    ["2027-01-01", "2027-03-01", 60],
    ["2028-02-28", "2028-03-01", 3],
    ["2026-12-31", "2027-01-01", 2],
    ["2027-03-27", "2027-03-29", 3],
    ["2027-10-30", "2027-11-01", 3],
  ])
    assert.equal(tariff.calendarDays(from, to), days, from + " → " + to);
});

test("price table: every day to 30, the admin's rate per day after it, the old daily rate, free days and validation", () => {
  const site = { dailyRateBani: 2000, priceTableBani: SITE };
  for (let days = 1; days <= 30; days++)
    assert.equal(tariff.listPriceBani(days, site), SITE[days - 1]);
  // Past 30 days every extra day costs the rate the admin set, here 20 lei (600 lei / 30).
  assert.equal(tariff.extraDayBani(SITE), 2000);
  for (const [days, total] of [[31, 620], [45, 900], [60, 1200], [366, 7320]])
    assert.equal(tariff.listPriceBani(days, site), lei(total));
  for (let days = 2; days <= 366; days++)
    assert.ok(tariff.listPriceBani(days, site) >= tariff.listPriceBani(days - 1, site));
  // A table of 30 lei per day charges exactly what the single daily rate did, at any length.
  const daily = Array.from({ length: 30 }, (_, index) => (index + 1) * 3000);
  for (let days = 1; days <= 366; days++) {
    assert.equal(tariff.listPriceBani(days, { dailyRateBani: 3000, priceTableBani: daily }), days * 3000);
    assert.equal(tariff.listPriceBani(days, { dailyRateBani: 3000 }), days * 3000);
  }
  // 599 lei for 30 days: each extra day costs 19,97 lei, rounded to the ban.
  const odd = [...SITE.slice(0, 29), lei(599)];
  assert.equal(tariff.extraDayBani(odd), 1997);
  assert.equal(tariff.listPriceBani(31, { dailyRateBani: 1997, priceTableBani: odd }), 61897);
  // The customer's rule: 19,90 lei for every day past 30, whatever the table's last row is.
  const set = { dailyRateBani: 1990, priceTableBani: SITE };
  for (let days = 1; days <= 30; days++) assert.equal(tariff.listPriceBani(days, set), SITE[days - 1]);
  assert.equal(tariff.listPriceBani(31, set), lei(600) + 1990);
  assert.equal(tariff.listPriceBani(35, set), lei(600) + 5 * 1990);
  assert.equal(tariff.listPriceBani(60, set), lei(600) + 30 * 1990);
  assert.equal(tariff.fromDailyBani(set), 1990);
  assert.throws(() => tariff.listPriceBani(0, site), RangeError);
  assert.throws(() => tariff.listPriceBani(1.5, site), RangeError);
  // A free day is worth the stay's average day: 175 lei for 7 days, one free, leaves 150 lei.
  assert.equal(tariff.billableAfterFreeDays(17500, 7, 1), 15000);
  assert.equal(tariff.billableAfterFreeDays(13000, 3, 1), 8667);
  assert.equal(tariff.billableAfterFreeDays(17500, 7, 0), 17500);
  assert.equal(tariff.billableAfterFreeDays(17500, 7, 7), 0);
  assert.equal(tariff.billableAfterFreeDays(17500, 7, 9), 0);
  for (let days = 1; days <= 60; days++)
    for (let free = 0; free <= days; free++)
      assert.equal(tariff.billableAfterFreeDays(days * 3000, days, free), (days - free) * 3000);
  assert.equal(tariff.percentOfBani(17500, 15), 2625);
  assert.equal(tariff.percentOfBani(13000, 15), 1950);
  assert.equal(tariff.percentOfBani(7499, 15), 1125); // 1124,85 bani round to 1125
  assert.equal(tariff.percentOfBani(17500, 0), 0);
  assert.equal(tariff.percentOfBani(17500, 100), 17500);
  assert.equal(tariff.fromDailyBani(site), 2000);
  assert.equal(tariff.fromDailyBani({ dailyRateBani: 3000 }), 3000);
  assert.equal(tariff.fromDailyBani({ dailyRateBani: 1997, priceTableBani: odd }), 59900 / 30);
  assert.deepEqual(tariff.priceTableProblems(SITE), []);
  assert.deepEqual(tariff.priceTableProblems(daily), []);
  assert.deepEqual(tariff.priceTableProblems(Array(30).fill(lei(50))), []);
  for (const wrong of [undefined, null, "75", SITE.slice(0, 29), [...SITE, lei(620)]])
    assert.equal(tariff.priceTableProblems(wrong)[0].day, null);
  const rows = (table) => tariff.priceTableProblems(table).map((problem) => problem.day);
  assert.deepEqual(rows([0, ...SITE.slice(1)]), [1]);
  assert.deepEqual(rows([...SITE.slice(0, 5), -1, ...SITE.slice(6)]), [6]);
  assert.deepEqual(rows([...SITE.slice(0, 29), 59999.5]), [30]);
  assert.deepEqual(rows([...SITE.slice(0, 29), tariff.MAX_TARIFF_BANI + 1]), [30]);
  assert.deepEqual(rows([...SITE.slice(0, 29), "600"]), [30]);
  const dip = [...SITE];
  dip[4] = SITE[3] - 1;
  assert.deepEqual(tariff.priceTableProblems(dip), [
    { day: 5, message: "Prețul pentru 5 zile nu poate fi mai mic decât cel pentru 4 zile." },
  ]);
  assert.deepEqual(
    [1, 2, 19, 20, 30, 101, 120].map(tariff.daysLabel),
    ["1 zi", "2 zile", "19 zile", "20 de zile", "30 de zile", "101 zile", "120 de zile"],
  );
});

test("settings accept only a valid 30-day table, keep it from older admin pages and keep the admin's extra-day rate", async () => {
  let current = (await call("GET", "/v1/config")).body.config;
  assert.equal(current.configured, false);
  current = await save({ dailyRateBani: 3000, onlineDiscountPercent: 15 });
  assert.equal(current.priceTableBani, undefined);
  // Until a table is saved every started day costs the daily rate, as before.
  const before = (await quote(period(calm(40), 3), "online")).body.quote;
  assert.equal(before.subtotalBani, 9000);
  assert.equal(before.totalBani, 7650);
  assert.equal(
    (await call("PUT", "/v1/admin/config", operator, settings(current, { priceTableBani: SITE }))).status,
    403,
  );
  const dip = [...SITE];
  dip[4] = SITE[3] - 1;
  for (const [table, message] of [
    [SITE.slice(0, 29), /fiecare durată/],
    [[...SITE, lei(620)], /fiecare durată/],
    [[0, ...SITE.slice(1)], /pentru 1 zi/],
    [[-100, ...SITE.slice(1)], /pentru 1 zi/],
    [[7500.5, ...SITE.slice(1)], /pentru 1 zi/],
    [[...SITE.slice(0, 29), tariff.MAX_TARIFF_BANI + 1], /pentru 30 de zile/],
    [dip, /5 zile nu poate fi mai mic decât cel pentru 4 zile/],
    [SITE.map(String), /1\.000\.000 lei/],
  ]) {
    const refused = await call("PUT", "/v1/admin/config", admin, settings(current, { priceTableBani: table }));
    assert.equal(refused.status, 400, JSON.stringify(refused.body));
    assert.match(refused.body.fields.priceTableBani, message);
  }
  assert.equal((await call("GET", "/v1/config")).body.config.revision, current.revision);
  const body = settings(current, { priceTableBani: SITE, dailyRateBani: 2000 }), idem = key();
  const saved = await call("PUT", "/v1/admin/config", admin, body, idem);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.config.priceTableBani, SITE);
  assert.equal(saved.body.config.dailyRateBani, 2000);
  assert.equal(saved.body.config.revision, current.revision + 1);
  assert.deepEqual((await call("PUT", "/v1/admin/config", admin, body, idem)).body.config, saved.body.config);
  assert.equal(
    (await call("PUT", "/v1/admin/config", admin, { ...body, onlineDiscountPercent: 20 }, idem)).status,
    409,
  );
  assert.deepEqual((await call("GET", "/v1/config")).body.config.priceTableBani, SITE);
  // The rate past 30 days is the admin's, not derived from the table: 19,90 lei is kept.
  const custom = await call(
    "PUT",
    "/v1/admin/config",
    admin,
    settings(saved.body.config, { priceTableBani: SITE, dailyRateBani: 1990 }),
  );
  assert.equal(custom.status, 200, JSON.stringify(custom.body));
  assert.equal(custom.body.config.dailyRateBani, 1990);
  assert.equal(
    (await call("PUT", "/v1/admin/config", admin, settings(custom.body.config, { dailyRateBani: 0 }))).body.fields
      .dailyRateBani,
    "Prețul pe zi peste 30 de zile trebuie să fie între 0,01 și 1.000.000 lei.",
  );
  // An admin page from before tables sends no table: the saved one stays.
  const older = await call(
    "PUT",
    "/v1/admin/config",
    admin,
    settings(custom.body.config, { dailyRateBani: 2000 }),
  );
  assert.equal(older.status, 200, JSON.stringify(older.body));
  assert.deepEqual(older.body.config.priceTableBani, SITE);
  assert.equal(older.body.config.dailyRateBani, 2000);
  assert.equal(older.body.config.onlineDiscountPercent, 15);
});

test("quotes and requests charge the table price with the payment method's discount on top", async () => {
  const offset = calm(60);
  const subtotals = { 1: 7500, 3: 13000, 7: 17500, 12: 30000, 30: 60000, 31: 62000, 45: 90000 };
  for (const [length, subtotal] of Object.entries(subtotals)) {
    const days = Number(length);
    for (const [method, percent] of [["online", 15], ["at_parking", 0]]) {
      const response = await quote(period(offset, days), method);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const offer = response.body.quote;
      const discount = Math.round((subtotal * percent) / 100);
      assert.equal(offer.days, days);
      assert.equal(offer.subtotalBani, subtotal);
      assert.equal(offer.discountPercent, percent);
      assert.equal(offer.discountBani, discount);
      assert.equal(offer.totalBani, subtotal - discount);
      assert.equal(offer.dailyRateBani, Math.round(subtotal / days));
    }
  }
  // The same amounts written out, so one wrong formula cannot agree with itself.
  assert.equal((await quote(period(offset, 1), "online")).body.quote.totalBani, 6375);
  assert.equal((await quote(period(offset, 7), "online")).body.quote.totalBani, 14875);
  assert.equal((await quote(period(offset, 45), "online")).body.quote.totalBani, 76500);
  // 19,90 lei a day past 30: 35 days cost 600 lei + 5 × 19,90 lei = 699,50 lei.
  await save({ dailyRateBani: 1990 });
  assert.equal((await quote(period(offset, 35), "at_parking")).body.quote.subtotalBani, 69950);
  assert.equal((await quote(period(offset, 30), "at_parking")).body.quote.subtotalBani, 60000);
  await save({ dailyRateBani: 2000 });
  // Calendar days, as on the website: the hours never matter, both end days count.
  const span = (from, to, hours) => ({ arrival: day(offset + from) + "T" + hours[0], departure: day(offset + to) + "T" + hours[1] });
  const billed = async (period) => (await quote(period, "at_parking")).body.quote;
  assert.equal((await billed(span(0, 0, ["06:00", "23:30"]))).days, 1);
  assert.equal((await billed(span(0, 1, ["10:00", "10:00"]))).subtotalBani, 10000);
  assert.equal((await billed(span(0, 2, ["18:00", "08:00"]))).subtotalBani, 13000);
  assert.equal((await billed(span(0, 2, ["08:00", "18:00"]))).subtotalBani, 13000);
  assert.equal((await billed(span(0, 7, ["10:00", "11:00"]))).subtotalBani, 20000);
  await save({ atParkingDiscountPercent: 10 });
  assert.equal((await quote(period(offset, 7), "at_parking")).body.quote.totalBani, 15750);
  await save({ atParkingDiscountPercent: 0, onlineDiscountPercent: 100 });
  assert.equal((await quote(period(offset, 7), "online")).body.quote.totalBani, 0);
  await save({ onlineDiscountPercent: 15 });

  const stay = period(calm(100), 7);
  const created = await request(stay, "IS 41 TAR");
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.booking.bookingStatus, "requested");
  assert.equal(created.body.booking.pricing.subtotalBani, 17500);
  assert.equal(created.body.booking.pricing.totalBani, 17500);
  // A quote from before a tariff change is refused, and a new one carries the new price.
  const stale = (await quote(period(calm(120), 7), "at_parking")).body.quote;
  const raised = [...SITE];
  raised[6] = lei(180);
  await save({ priceTableBani: raised });
  const refused = await send(period(calm(120), 7), "IS 42 TAB", "at_parking", stale);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.match(refused.body.message, /Tariful/);
  const fresh = await request(period(calm(120), 7), "IS 42 TAB");
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  assert.equal(fresh.body.booking.pricing.totalBani, 18000);
  await save({ priceTableBani: SITE });
});

test("the previous loyalty programme's percentage applies to the table price", async () => {
  await save({ loyaltyEnabled: true });
  await customer().update({ benefitStatus: "available", benefitPercent: 25, benefitId: "qa-benefit" });
  const stay = period(calm(150), 7);
  let offer = (await quote(stay, "online", true)).body.quote;
  assert.equal(offer.discountPercent, 25);
  assert.equal(offer.totalBani, 13125);
  assert.equal(offer.benefitId, "qa-benefit");
  // The larger percentage wins: online keeps its 15 % over a 10 % benefit.
  await customer().update({ benefitPercent: 10 });
  offer = (await quote(stay, "online", true)).body.quote;
  assert.equal(offer.discountPercent, 15);
  assert.equal(offer.totalBani, 14875);
  assert.equal(offer.benefitId, null);
  await customer().update({ benefitStatus: "none", benefitPercent: 0, benefitId: null });
});

test("a free day is worth the stay's average day and the payment discount follows it", async () => {
  await save({ loyaltyVersion: 2, loyaltyEnabled: true, reservationsPerFreeDay: 4 });
  const free = (available) =>
    customer().update({ freeDays: { points: 4, progress: 0, available, reserved: 0, debt: 0 } });
  await free(1);
  const offset = calm(180);
  let offer = (await quote(period(offset, 7), "at_parking")).body.quote;
  assert.equal(offer.freeDaysApplied, 1);
  assert.equal(offer.subtotalBani, 17500);
  assert.equal(offer.totalBeforeLoyaltyBani, 17500);
  assert.equal(offer.totalBani, 15000);
  assert.equal(offer.discountBani, 2500);
  offer = (await quote(period(offset, 7), "online")).body.quote;
  assert.equal(offer.totalBeforeLoyaltyBani, 14875);
  assert.equal(offer.totalBani, 12750);
  assert.equal(offer.discountBani, 4750);
  assert.equal((await quote(period(offset, 3), "at_parking")).body.quote.totalBani, 8667);
  assert.equal((await quote(period(offset, 31), "at_parking")).body.quote.totalBani, 60000);
  await free(2);
  assert.equal((await quote(period(offset, 7), "at_parking")).body.quote.totalBani, 12500);
  offer = (await quote(period(offset, 1), "online")).body.quote;
  assert.equal(offer.freeDaysApplied, 1);
  assert.equal(offer.totalBani, 0);
  await free(1);

  const created = await request(period(offset, 7), "IS 43 TAC");
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const booking = created.body.booking;
  assert.equal(booking.pricing.totalBani, 15000);
  assert.equal(booking.loyaltyV2.freeDaysApplied, 1);
  assert.equal(created.body.loyalty.freeDays.reserved, 1);
  assert.equal(created.body.loyalty.freeDays.available, 0);
  const path = `/v1/bookings/${booking.id}`;
  const edit = (days) => ({
    ...period(offset, days),
    licensePlate: booking.licensePlate,
    expectedRevision: booking.revision,
  });
  const shorter = await call("POST", path + "/edit-preview", guest, edit(3));
  assert.equal(shorter.status, 200, JSON.stringify(shorter.body));
  assert.equal(shorter.body.totalBani, 8667);
  const longer = await call("POST", path + "/edit-preview", guest, edit(8));
  assert.equal(longer.status, 200, JSON.stringify(longer.body));
  assert.equal(longer.body.totalBani, 17500);
  assert.equal(longer.body.returnsFreeDay, false);
  const applied = await call("PATCH", path, guest, { ...edit(8), token: longer.body.token });
  assert.equal(applied.status, 200, JSON.stringify(applied.body));
  assert.equal(applied.body.booking.pricing.subtotalBani, 20000);
  assert.equal(applied.body.booking.pricing.totalBani, 17500);
  assert.equal(applied.body.booking.pricing.freeDaysApplied, 1);
  const cancelled = await action(applied.body.booking, "cancel", { reason: "Test tarife" });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.loyalty.freeDays.available, 1);
  assert.equal(cancelled.body.loyalty.freeDays.reserved, 0);
});

test("a paid stay keeps what was collected and carries the table difference", async () => {
  await customer().update({ "freeDays.available": 0 });
  const offset = calm(220);
  const created = await request(period(offset, 3), "IS 44 TAD");
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.booking.pricing.totalBani, 13000);
  const confirmed = await action(created.body.booking, "confirm");
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const paid = await action(confirmed.body.booking, "payment-at-site");
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  const b = paid.body.booking;
  assert.equal(b.paidAmountBani, 13000);
  const edited = await call("PATCH", `/v1/admin/bookings/${b.id}`, admin, {
    expectedRevision: b.revision,
    reason: "Prelungire la 7 zile",
    details: {
      name: b.name,
      phone: b.phone,
      licensePlate: b.licensePlate,
      flight: b.flight,
      ...period(offset, 7),
      customerDetails: {
        ...emptyDetails(b.name, `client-${randomUUID()}@example.com`),
        carModel: "Dacia",
        carType: "Standard",
        address: "Strada Test 1",
        county: "Iași",
        city: "Iași",
      },
    },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  // The collected snapshot stays; 7 days cost 175 lei in the table, so 45 lei are still due.
  assert.equal(edited.body.booking.pricing.totalBani, 13000);
  assert.equal(edited.body.booking.paidAmountBani, 13000);
  assert.equal(edited.body.booking.priceDifferenceBani, 4500);
});

test("online checkout asks Stripe for the discounted table price", async () => {
  const { setStripeGateway } = require("../lib/commerce/stripe-client");
  const intents = [];
  setStripeGateway({
    async createPaymentIntent(input) {
      const intent = {
        id: `pi_tariff_${intents.length + 1}`,
        clientSecret: `secret_tariff_${intents.length + 1}`,
        amount: input.amount,
        currency: input.currency,
        status: "requires_payment_method",
        livemode: false,
        metadata: input.metadata,
      };
      intents.push(intent);
      return intent;
    },
    async retrievePaymentIntent(id) {
      return intents.find((intent) => intent.id === id);
    },
    async cancelPaymentIntent(id) {
      intents.find((intent) => intent.id === id).status = "canceled";
    },
  });
  process.env.STRIPE_SECRET_KEY = "sk_test_local_only";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
  const online = await request(period(calm(240), 7), "IS 45 TAE", "online");
  assert.equal(online.status, 200, JSON.stringify(online.body));
  assert.equal(online.body.booking.bookingStatus, "pending_payment");
  assert.equal(online.body.booking.pricing.totalBani, 14875);
  assert.equal(intents.length, 1);
  assert.equal(intents[0].amount, 14875);
  assert.equal(intents[0].metadata.bookingId, online.body.booking.id);
});
