const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, Timestamp } = require("firebase-admin/firestore");
const { createApp } = require("../lib/app");
const { processNotificationJobs } = require("../lib/commerce/service");
const { localInstant } = require("../lib/commerce/domain");
let server, base, staff, operator, guest, other, booking, customer, config;
const key = () => randomUUID();
const day = (offset) =>
  new Date(Date.now() + offset * 86400_000).toISOString().slice(0, 10);
const input = {
  name: "Ana Ionescu",
  phone: "+40700123456",
  licensePlate: "IS 20 ANA",
  flight: "RO 701",
  arrival: day(3) + "T10:00",
  // Two calendar days, as the website bills them.
  departure: day(4) + "T10:00",
};
async function identity(email, role) {
  const auth = getAuth();
  let user;
  if (email) {
    user = await auth.createUser({ email, password: "Local-Only-123456!" });
    if (role) {
      await auth.setCustomUserClaims(user.uid, { role });
      await getFirestore()
        .doc(`staffAccess/${user.uid}`)
        .set({ role, enabled: true });
    }
  }
  const response = await fetch(
    `http://${process.env.FIREBASE_AUTH_EMULATOR_HOST}/identitytoolkit.googleapis.com/v1/accounts:${email ? "signInWithPassword" : "signUp"}?key=emulator`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(
        email
          ? { email, password: "Local-Only-123456!", returnSecureToken: true }
          : { returnSecureToken: true },
      ),
    },
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  return { uid: body.localId, token: body.idToken };
}
function staffDetails(name = "Ana Ionescu", email = `staff-${randomUUID()}@example.com`) {
  const { emptyDetails } = require("../lib/booking-details");
  return {
    ...emptyDetails(name, email),
    carModel: "Dacia",
    carType: "Standard",
    address: "Strada Test 1",
    county: "Iași",
    city: "Iași",
  };
}
function prepareStaffBody(method, path, body) {
  if (!body || typeof body !== "object" || body.omitCustomerDetails) {
    if (body?.omitCustomerDetails) {
      const { omitCustomerDetails, ...rest } = body;
      return rest;
    }
    return body;
  }
  if (
    method === "PATCH" &&
    /^\/v1\/admin\/bookings\/[^/]+$/.test(path) &&
    body.details &&
    !body.details.customerDetails
  )
    return {
      ...body,
      details: {
        ...body.details,
        customerDetails: staffDetails(body.details.name),
      },
    };
  return body;
}
function customerInput(details, phone, plates) {
  const { billingOnly } = require("../lib/booking-details");
  const cars = plates.map((plate, index) => ({ id: `test-car-${index}`, plate, model: details.carModel, type: details.carType }));
  return {
    firstName: details.firstName, lastName: details.lastName, email: details.email, phone,
    savedBilling: billingOnly(details), cars, preferredCarId: cars[0].id,
  };
}
async function configureManualCustomer(user, customerId, details, body) {
  const { plateKey } = require("../lib/license-plate");
  const path = `/v1/admin/customers/${customerId}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const loaded = await call("GET", path, user);
    assert.equal(loaded.status, 200, JSON.stringify(loaded.body));
    const { customerRevision, profileRevision, complete, ...profile } = loaded.body.profile;
    const match = profile.cars.find((car) => plateKey(car.plate) === plateKey(body.licensePlate));
    if (complete && match) return { car: match, profile };
    const draft = customerInput({ ...details, email: profile.email || details.email }, profile.phone || body.phone, [body.licensePlate]);
    if (complete) {
      draft.cars = [...profile.cars, { ...draft.cars[0], id: key() }];
      draft.preferredCarId = profile.preferredCarId;
    }
    const saved = await call("PATCH", path, user, { details: draft, customerRevision, profileRevision });
    if (saved.status === 409) continue;
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    return { car: saved.body.profile.cars.find((car) => plateKey(car.plate) === plateKey(body.licensePlate)), profile: saved.body.profile };
  }
  assert.fail("Could not configure the booking fixture");
}
async function manualBooking(user, body, idem = key()) {
  const snapshot = body.customerId
    ? await getFirestore().doc(`customers/${body.customerId}`).get()
    : null;
  const details = body.customerDetails || staffDetails(
    body.name,
    snapshot?.get("email") || `staff-${body.phone.replace(/\D/g, "")}@example.com`,
  );
  let customerId = body.customerId;
  if (!customerId) {
    const registration = await call("POST", "/v1/admin/customers", user,
      customerInput(details, body.phone, [body.licensePlate]));
    assert.equal(registration.status, 200, JSON.stringify(registration.body));
    customerId = registration.body.customer.id;
  }
  const { car, profile } = await configureManualCustomer(user, customerId, details, body);
  return call("POST", "/v1/admin/bookings", user, {
    ...body, customerId, savedCarId: car.id, customerDetails: { ...details, email: profile.email },
  }, idem);
}
async function call(method, path, user, body, idem = key()) {
  const payload = prepareStaffBody(method, path, body);
  const r = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(user
        ? { Authorization: `${user.guest ? "Guest" : "Bearer"} ${user.token}` }
        : {}),
      "Idempotency-Key": idem,
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  return { status: r.status, body: await r.json() };
}
async function guestOf(email) {
  const session = await call("POST", "/v1/guest/session", null, { email, phone: "0700123456" });
  assert.equal(session.status, 200, JSON.stringify(session.body));
  return {
    uid: session.body.profile.uid,
    token: session.body.sessionToken,
    guest: true,
  };
}
async function action(b, name, extra = {}, idem = key()) {
  return call(
    "POST",
    `/v1/admin/bookings/${b.id}/${name}`,
    staff,
    { expectedRevision: b.revision, ...extra },
    idem,
  );
}
before(async () => {
  if (
    !process.env.FIRESTORE_EMULATOR_HOST ||
    !process.env.FIREBASE_AUTH_EMULATOR_HOST
  )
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
  staff = await identity("admin-commerce@example.com", "admin");
  operator = await identity("operator-commerce@example.com", "operator");
  guest = await guestOf("guest-commerce@example.com");
  other = await guestOf("other-commerce@example.com");
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
});
test("daily occupancy forecast uses simultaneous peak and includes all active reservations", async () => {
  const db = getFirestore();
  const path = "/v1/admin/occupancy-forecast?day=2027-03-28";
  assert.equal((await call("GET", path)).status, 401);
  assert.equal((await call("GET", path, guest)).status, 403);
  assert.equal((await call("GET", "/v1/admin/occupancy-forecast?day=2027-02-30", staff)).status, 400);
  const batch = db.batch();
  const refs = [];
  function add(id, arrival, departure, status = "confirmed", movement = "waiting") {
    const ref = db.doc(`bookings/forecast-test-${id}`);
    refs.push(ref);
    batch.set(ref, {
      arrivalAt: localInstant(arrival), departureAt: localInstant(departure),
      bookingStatus: status, movementStatus: movement, licensePlate: `IS ${id} TEST`,
      code: id, source: "manual", paymentStatus: "unpaid",
    });
  }
  add("first", "2027-03-27T23:00", "2027-03-28T10:00");
  add("next", "2027-03-28T10:00", "2027-03-29T00:00", "requested");
  add("hold", "2027-03-28T11:00", "2027-03-28T12:00", "pending_payment");
  add("cancelled", "2027-03-28T10:00", "2027-03-28T12:00", "cancelled");
  add("departed", "2027-03-28T10:00", "2027-03-28T12:00", "confirmed", "departed");
  for (let n = 0; n < 55; n++)
    add(`extra${n}`, "2027-03-28T13:00", "2027-03-28T14:00");
  await batch.commit();
  try {
    const result = await call("GET", path, operator);
    assert.equal(result.status, 200);
    assert.equal(result.body.items.length, 58);
    assert.equal(result.body.occupiedCount, 56);
    assert.deepEqual(result.body.items.filter((item) => ["first", "next", "hold"].includes(item.code)).map((item) => item.bookingStatus), ["confirmed", "requested", "pending_payment"]);
    assert.equal((await call("GET", "/v1/admin/occupancy-forecast?day=2027-10-31", staff)).body.occupiedCount, 0);
  } finally {
    const cleanup = db.batch();
    refs.forEach((ref) => cleanup.delete(ref));
    await cleanup.commit();
  }
});
test("settings are administrator-only, revisioned, validated and idempotent; DST is explicit", async () => {
  assert.equal((await call("GET", "/v1/config")).body.config.configured, false);
  const body = {
    expectedRevision: 0,
    dailyRateBani: 3000,
    requestsEnabled: true,
    loyaltyEnabled: true,
    pointsPerDay: 10,
    benefitThreshold: 20,
    benefitPercent: 10,
    arrivalReminderMinutes: 1440,
    departureReminderMinutes: 30,
  };
  assert.equal(
    (await call("PUT", "/v1/admin/config", operator, body)).status,
    403,
  );
  assert.equal(
    (await call("PUT", "/v1/admin/config", guest, body)).status,
    403,
  );
  for (const fields of [{ operatorPhone: "07oops" }, { privacyPolicyUrl: "http://example.com" },
    { privacyPolicyUrl: "javascript:alert(1)" }]) {
    assert.equal((await call("PUT", "/v1/admin/config", staff, { ...body, ...fields })).status, 400);
  }
  body.operatorPhone = "+40 700 123 456";
  body.privacyPolicyUrl = "https://example.com/privacy";
  const idem = key(),
    saved = await call("PUT", "/v1/admin/config", staff, body, idem);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  config = saved.body.config;
  assert.deepEqual(
    (await call("PUT", "/v1/admin/config", staff, body, idem)).body.config,
    config,
  );
  assert.equal(
    (await call("PUT", "/v1/admin/config", staff, body)).status,
    409,
  );
  assert.throws(() => localInstant("2027-03-28T03:30"));
  assert.throws(() => localInstant("2027-10-31T03:30"));
  assert.throws(() => localInstant("2027-02-30T10:00"));
});
test("guest request has server price, no points or confirmation, no identity takeover and safe retry", async () => {
  const q = await call("POST", "/v1/quotes", guest, {
    arrival: input.arrival,
    departure: input.departure,
    applyBenefit: false,
  });
  assert.equal(q.status, 200);
  assert.equal(q.body.quote.totalBani, 6000);
  const payload = {
    ...input,
    applyBenefit: false,
    configRevision: q.body.quote.configRevision,
    benefitRevision: q.body.quote.benefitRevision,
    expiresAt: q.body.quote.expiresAt,
  };
  assert.equal(
    (
      await call("POST", "/v1/bookings/requests", guest, {
        ...payload,
        paymentStatus: "paid_online",
      })
    ).status,
    400,
  );
  const idem = key(),
    created = await call("POST", "/v1/bookings/requests", guest, payload, idem);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  booking = created.body.booking;
  customer = created.body.loyalty;
  assert.equal(booking.bookingStatus, "requested");
  assert.equal(booking.paymentStatus, "unpaid");
  assert.equal(customer.points, 0);
  assert.equal(customer.reservationCount, 0);
  assert.deepEqual(
    (await call("POST", "/v1/bookings/requests", guest, payload, idem)).body,
    created.body,
  );
  assert.equal(
    (
      await call(
        "POST",
        "/v1/bookings/requests",
        guest,
        { ...payload, name: "Different name" },
        idem,
      )
    ).status,
    409,
  );
  assert.equal(
    (await call("GET", `/v1/bookings/${booking.id}`, other)).status,
    404,
  );
  assert.equal(
    (await call("GET", "/v1/bookings?tab=upcoming", other)).body.items.length,
    0,
  );
  assert.equal(
    (
      await call("POST", `/v1/admin/bookings/${booking.id}/confirm`, guest, {
        expectedRevision: 1,
      })
    ).status,
    403,
  );
});
test("staff confirmation, revision conflicts and payment award points exactly once", async () => {
  const confirmed = await action(booking, "confirm");
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  booking = confirmed.body.booking;
  assert.equal(
    (await action({ ...booking, revision: 1 }, "arrive")).status,
    409,
  );
  assert.equal((await action(booking, "depart")).status, 409);
  const occupancyPath = "/v1/admin/occupancy";
  assert.equal((await call("GET", occupancyPath)).status, 401);
  assert.equal((await call("GET", occupancyPath, guest)).status, 403);
  const emptyOccupancy = await call("GET", occupancyPath, staff);
  assert.equal(emptyOccupancy.status, 200);
  assert.equal(emptyOccupancy.body.capacity, null);
  assert.deepEqual(emptyOccupancy.body.items, []);
  const idem = key(),
    results = await Promise.all([
      action(booking, "payment-at-site", {}, idem),
      action(booking, "payment-at-site", {}, idem),
    ]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(results[0].status, 200, JSON.stringify(results[0]));
  booking = results[0].body.booking;
  customer = results[0].body.loyalty;
  assert.equal(customer.points, 20);
  assert.equal(customer.reservationCount, 1);
  assert.equal(customer.benefitStatus, "available");
  assert.equal(booking.paidAmountBani, 6000);
  assert.equal(
    (
      await getFirestore()
        .collection(`customers/${customer.id}/loyaltyLedger`)
        .get()
    ).size,
    1,
  );
  const arrival = await action(booking, "arrive");
  assert.equal(arrival.status, 200);
  booking = arrival.body.booking;
  const stats = (await call("GET", "/v1/admin/stats", staff)).body;
  assert.equal(stats.parked, 1);
  const currentOccupancy = await call("GET", occupancyPath, operator);
  assert.equal(currentOccupancy.status, 200);
  assert.ok(Number.isFinite(Date.parse(currentOccupancy.body.updatedAt)));
  assert.deepEqual(currentOccupancy.body.items, [{
    id: booking.id,
    licensePlate: booking.licensePlate,
    code: booking.code,
    source: booking.source,
    paymentStatus: "paid_at_site",
    arrivedAt: booking.arrivedAt,
    departureAt: booking.departureAt,
  }]);
  const departed = await action(booking, "depart");
  assert.equal(departed.status, 200);
  booking = departed.body.booking;
  assert.equal((await call("GET", "/v1/admin/stats", staff)).body.parked, 0);
  assert.deepEqual((await call("GET", occupancyPath, staff)).body.items, []);
});
test("one-use benefits cannot be reserved concurrently; unpaid cancellation releases reservation", async () => {
  const quote = (
    await call("POST", "/v1/quotes", guest, {
      arrival: input.arrival,
      departure: input.departure,
      applyBenefit: true,
    })
  ).body.quote;
  assert.equal(quote.discountBani, 600);
  const payload = {
    ...input,
    applyBenefit: true,
    configRevision: quote.configRevision,
    benefitRevision: quote.benefitRevision,
    expiresAt: quote.expiresAt,
  };
  const results = await Promise.all([
    call("POST", "/v1/bookings/requests", guest, payload),
    call("POST", "/v1/bookings/requests", guest, payload),
  ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  let b = results.find((r) => r.status === 200).body.booking;
  assert.equal(
    (await call("GET", "/v1/loyalty", guest)).body.loyalty.benefitStatus,
    "reserved",
  );
  const cancelled = await action(b, "cancel", { reason: "Clientul renunță" });
  assert.equal(cancelled.status, 200);
  assert.equal(
    (await call("GET", "/v1/loyalty", guest)).body.loyalty.benefitStatus,
    "available",
  );
  const quote2 = (
    await call("POST", "/v1/quotes", guest, {
      arrival: input.arrival,
      departure: input.departure,
      applyBenefit: true,
    })
  ).body.quote;
  b = (
    await call("POST", "/v1/bookings/requests", guest, {
      ...payload,
      benefitRevision: quote2.benefitRevision,
      expiresAt: quote2.expiresAt,
    })
  ).body.booking;
  b = (await action(b, "confirm")).body.booking;
  b = (await action(b, "payment-at-site")).body.booking;
  assert.equal(b.paidAmountBani, 5400);
  assert.equal(
    (await call("GET", "/v1/loyalty", guest)).body.loyalty.benefitStatus,
    "consumed",
  );
  const cancelPaid = await action(b, "cancel", {
    reason: "Anulare după încasare",
  });
  assert.equal(cancelPaid.status, 200);
  assert.equal(cancelPaid.body.booking.paymentStatus, "paid_at_site");
  assert.equal(cancelPaid.body.loyalty.points, 40);
  assert.equal(cancelPaid.body.loyalty.benefitStatus, "consumed");
});
test("paid edits preserve financial snapshot, carry difference and audit; manual loyalty requires reason", async () => {
  const created = await manualBooking(staff, {
    ...input,
    phone: "0700999888",
  });
  assert.equal(created.status, 200);
  let b = created.body.booking;
  b = (await action(b, "payment-at-site")).body.booking;
  const editedInput = {
    ...input,
    phone: b.phone,
    departure: day(5) + "T10:00",
  };
  assert.equal(
    (
      await call("PATCH", `/v1/admin/bookings/${b.id}`, staff, {
        expectedRevision: b.revision,
        details: editedInput,
      })
    ).status,
    400,
  );
  const edited = await call("PATCH", `/v1/admin/bookings/${b.id}`, staff, {
    expectedRevision: b.revision,
    reason: "Prelungire solicitată",
    details: editedInput,
  });
  assert.equal(edited.status, 200);
  b = edited.body.booking;
  assert.equal(b.pricing.totalBani, 6000);
  assert.equal(b.paidAmountBani, 6000);
  assert.equal(b.priceDifferenceBani, 3000);
  const c = edited.body.loyalty;
  assert.equal(
    (
      await call(
        "POST",
        `/v1/admin/customers/${c.id}/loyalty-adjustments`,
        staff,
        {
          expectedRevision: c.revision,
          pointsDelta: 5,
          benefitAction: "keep",
          reason: "",
        },
      )
    ).status,
    400,
  );
  const adjustment = await call(
    "POST",
    `/v1/admin/customers/${c.id}/loyalty-adjustments`,
    staff,
    {
      expectedRevision: c.revision,
      pointsDelta: 5,
      benefitAction: "keep",
      reason: "Corecție operator",
    },
  );
  assert.equal(adjustment.body.loyalty.points, 25);
  assert.equal((await call("GET",`/v1/admin/customers/${c.id}`,staff)).body.loyalty.points,25);
  assert.equal(
    (await call("GET", `/v1/admin/bookings/${b.id}/audit`, staff)).body.items
      .length,
    3,
  );
});
test("manual totals require a reason and cannot overwrite a collected amount", async () => {
  const details = { ...input, phone: "0700555999" };
  assert.equal(
    (
      await manualBooking(staff, {
        ...details,
        manualTotalBani: 5100,
      })
    ).status,
    400,
  );
  const created = await manualBooking(staff, {
    ...details,
    manualTotalBani: 5100,
    reason: "Tarif agreat cu clientul",
  });
  assert.equal(created.status, 200);
  let b = created.body.booking;
  assert.equal(b.pricing.totalBani, 5100);
  assert.equal(b.pricing.manualAdjustmentBani, -900);
  b = (await action(b, "payment-at-site")).body.booking;
  const changed = await call("PATCH", `/v1/admin/bookings/${b.id}`, staff, {
    expectedRevision: b.revision,
    details,
    manualTotalBani: 5000,
    reason: "Încercare schimbare încasare",
  });
  assert.equal(changed.status, 409);
  assert.equal(
    (await call("GET", `/v1/admin/bookings/${b.id}`, staff)).body.booking
      .paidAmountBani,
    5100,
  );
});
test("notification watermark and individual reads do not erase newer unread messages", async () => {
  const before = (await call("GET", "/v1/notifications/meta", guest)).body.meta;
  assert.ok(before.unread > 0);
  const items = (await call("GET", "/v1/notifications", guest)).body.items;
  const all = (await call("POST", "/v1/notifications/read-all", guest, {})).body
    .meta;
  assert.equal(all.unread, 0);
  const created = await manualBooking(staff, {
    ...input,
    customerId: customer.id,
  });
  assert.equal(created.status, 200);
  const after = (await call("GET", "/v1/notifications/meta", guest)).body.meta;
  assert.equal(after.unread, 1);
  const readOld = await call(
    "POST",
    `/v1/notifications/${items[0].id}/read`,
    guest,
    {},
  );
  assert.equal(readOld.body.meta.unread, 1);
  assert.equal(
    (await call("POST", `/v1/notifications/${items[0].id}/read`, other, {}))
      .status,
    404,
  );
});
test("reminders are indexed, version-aware and idempotent", async () => {
  const b = (
    await manualBooking(staff, {
      ...input,
      customerId: customer.id,
    })
  ).body.booking;
  const ref = getFirestore().doc(`jobs/${b.id}_arrival`);
  await ref.update({ dueAt: Timestamp.fromMillis(Date.now() - 1000) });
  const first = await processNotificationJobs();
  assert.ok(first.delivered >= 1);
  const count = (
    await getFirestore().collection(`users/${guest.uid}/notifications`).get()
  ).size;
  await ref.update({ status: "pending" });
  await processNotificationJobs();
  assert.equal(
    (await getFirestore().collection(`users/${guest.uid}/notifications`).get())
      .size,
    count,
  );
});
test("filters, OR date semantics, stable pagination, recurring projection and complete CSV export", async () => {
  const directory = await call("GET", "/v1/admin/customer-lookup?search=0700999888", staff);
  assert.equal(directory.status, 200);
  const fresh = await manualBooking(staff, {
    ...input,
    customerId: directory.body.items[0].id,
    phone: "0700999888",
  });
  assert.equal(fresh.status, 200);
  const clients = await call("GET", "/v1/admin/customers", staff);
  assert.equal(clients.status, 200, JSON.stringify(clients.body));
  assert.ok(clients.body.items.some((c) => c.phone === "0700999888"));
  for (const status of [
    "",
    "requested",
    "waiting",
    "parked",
    "departed",
    "cancelled",
  ])
    for (const payment of ["", "unpaid", "paid_at_site"])
      for (const source of ["", "app", "manual"]) {
        const q = new URLSearchParams({
          status,
          payment,
          source,
          from: day(4),
          to: day(5),
          search: "Ana",
        });
        const response = await call(
          "GET",
          "/v1/admin/bookings/search?" + q,
          staff,
        );
        assert.equal(
          response.status,
          200,
          JSON.stringify({ q: String(q), result: response.body }),
        );
      }
  const listed = await call("GET", "/v1/admin/bookings/search?limit=2", staff);
  assert.equal(listed.body.items.length, 2);
  assert.ok(listed.body.nextCursor);
  const second = await call(
    "GET",
    "/v1/admin/bookings/search?limit=2&cursor=" +
      encodeURIComponent(listed.body.nextCursor),
    staff,
  );
  assert.equal(second.status, 200);
  assert.equal(
    new Set([...listed.body.items, ...second.body.items].map((b) => b.id)).size,
    4,
  );
  assert.equal(
    (
      await call(
        "GET",
        "/v1/admin/bookings/search?search=Ana&cursor=" +
          encodeURIComponent(listed.body.nextCursor),
        staff,
      )
    ).status,
    400,
  );
  for (const tab of ["ongoing", "history", "upcoming"])
    assert.equal(
      (await call("GET", "/v1/bookings?tab=" + tab, guest)).status,
      200,
    );
  const reportDate = day(3);
  for (let start = 0; start < 501; start += 250) {
    const batch = getFirestore().batch();
    for (let n = start; n < Math.min(501, start + 250); n++)
      batch.set(getFirestore().doc(`movements/export_${n}`), {
        bookingId: "export",
        code: "IAS-" + n,
        kind: "arrival",
        active: true,
        scheduledAt: localInstant(reportDate + "T12:00"),
        scheduledLocal: reportDate + "T12:00",
        actualAt: null,
        name: n === 0 ? "=DANGEROUS" : "Test Export",
        phone: "+40700123456",
        licensePlate: "IS 01 TST",
        paymentStatus: "unpaid",
        amountBani: 3000,
      });
    await batch.commit();
  }
  const report = await call(
    "GET",
    `/v1/admin/reports?from=${reportDate}&to=${reportDate}`,
    staff,
  );
  assert.equal(report.status, 200);
  assert.equal(report.body.items.length, 100);
  assert.ok(report.body.nextCursor);
  const response = await fetch(
    `${base}/v1/admin/reports/export?from=${reportDate}&to=${reportDate}`,
    { headers: { Authorization: "Bearer " + staff.token } },
  );
  assert.equal(response.status, 200);
  const csv = await response.text();
  assert.ok(csv.split("\r\n").length > 502);
  assert.ok(csv.includes("'=DANGEROUS"));
  assert.ok(csv.includes("'+40700123456"));
});

test('guest inbox uses the local session and staff tokens are rejected',async()=>{
 assert.equal((await call('GET','/v1/notifications/meta',guest)).status,200);
 assert.equal((await call('GET','/v1/notifications',guest)).status,200);
 for(const route of ['/v1/notifications/meta','/v1/notifications'])assert.equal((await call('GET',route,operator)).status,401);
 assert.equal((await call('POST','/v1/notifications/read-all',operator,{})).status,401);
 assert.equal((await call('POST','/v1/admin/notifications/read-all',staff,{})).status,200);
});


test("early departures and cancellations belong only to history", async () => {
  const owner = await guestOf("tabs@example.com");
  async function create() {
    const quote = (await call("POST", "/v1/quotes", owner, { arrival: input.arrival, departure: input.departure })).body.quote;
    const result = await call("POST", "/v1/bookings/requests", owner, { ...input, applyBenefit: false, configRevision: quote.configRevision, benefitRevision: quote.benefitRevision, expiresAt: quote.expiresAt });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body.booking;
  }
  const waiting = await create();
  let departed = await create();
  for (const name of ["confirm", "arrive", "depart"]) {
    const result = await action(departed, name);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    departed = result.body.booking;
  }
  let cancelled = await create();
  const cancellation = await action(cancelled, "cancel", { reason: "Cerere client" });
  assert.equal(cancellation.status, 200);
  cancelled = cancellation.body.booking;
  const tabs = {};
  for (const tab of ["upcoming", "ongoing", "history"]) {
    const result = await call("GET", "/v1/bookings?tab=" + tab, owner);
    assert.equal(result.status, 200);
    tabs[tab] = result.body.items.map(b => b.id);
  }
  assert.ok(tabs.upcoming.includes(waiting.id));
  for (const b of [departed, cancelled]) {
    assert.ok(tabs.history.includes(b.id));
    assert.ok(!tabs.upcoming.includes(b.id));
    assert.ok(!tabs.ongoing.includes(b.id));
  }
});

test("untrusted cursors and out-of-range asOf are permanent validation errors", async () => {
  const first = await call("GET", "/v1/admin/bookings/search?limit=1", staff);
  assert.ok(first.body.nextCursor);
  const valid = JSON.parse(Buffer.from(first.body.nextCursor, "base64url").toString());
  for (const value of [null, [], true, "cursor", 1, {},
    {...valid, value: 1e100}, {...valid, value: -1e100},
    {...valid, value: 253402300800000}, {...valid, value: -62135596800001},
    {...valid, value: "not-a-timestamp"}, {...valid, id: "a/b"},
    {...valid, extra: [1e100]}, {...valid, q: "other-scope"}]) {
    const cursor = Buffer.from(JSON.stringify(value)).toString("base64url");
    const result = await call("GET", "/v1/admin/bookings/search?cursor=" + cursor, staff);
    assert.equal(result.status, 400, JSON.stringify({value, result}));
    assert.equal(result.body.code, "VALIDATION_ERROR");
    assert.equal(result.body.retryable, false);
  }
  // Ongoing cursors also contain a secondary departure timestamp.
  const owner = await guestOf("cursor-owner@example.com");
  const source = (await getFirestore().doc(`bookings/${booking.id}`).get()).data();
  const batch = getFirestore().batch();
  for (let n = 0; n < 2; n++) batch.set(getFirestore().doc(`bookings/cursor-extra-${n}`), {
    ...source, ownerUid: owner.uid, bookingStatus: "confirmed", movementStatus: "parked",
    arrivalAt: Timestamp.fromMillis(Date.now() - 3600000),
    departureAt: Timestamp.fromMillis(Date.now() + 3600000),
  });
  await batch.commit();
  const ongoing = await call("GET", "/v1/bookings?tab=ongoing&limit=1", owner);
  const cursor = JSON.parse(Buffer.from(ongoing.body.nextCursor, "base64url").toString());
  cursor.extra = [1e100];
  const invalid = await call("GET", "/v1/bookings?tab=ongoing&asOf=" + encodeURIComponent(ongoing.body.asOf) + "&cursor=" + Buffer.from(JSON.stringify(cursor)).toString("base64url"), owner);
  assert.equal(invalid.status, 400);
  assert.equal((await call("GET", "/v1/bookings?asOf=%2B010000-01-01T00%3A00%3A00.000Z", owner)).status, 400);
});

test('complete contact, transfer and billing persist in API, lists and admin edits', async () => {
  const { emptyDetails } = require('../lib/booking-details');
  const details = { ...emptyDetails('Ana Ionescu', 'ana@example.com'), numberOfPersons: 4, carModel: 'Dacia Logan', carType: 'Standard', address: 'Strada Test 12', county: 'Iași', city: 'Iași', orderNotes: 'Scaun copil' };
  const owner = await guestOf('billing@example.com');
  async function create(customerDetails, saveBilling) {
    const q = (await call('POST', '/v1/quotes', owner, { arrival: input.arrival, departure: input.departure, applyBenefit: false })).body.quote;
    return call('POST', '/v1/bookings/requests', owner, { ...input, customerDetails, saveBilling, configRevision: q.configRevision, benefitRevision: q.benefitRevision, expiresAt: q.expiresAt });
  }
  for (const patch of [{ address: '' }, { email: 'invalid' }, { numberOfPersons: 0 }, { numberOfPersons: 1.5 }, { county: 'invalid' }, { county: 'București', city: 'Sector 8' }, { billingType: 'company' }, { orderNotes: 'x'.repeat(1001) }]) assert.equal((await create({ ...details, ...patch }, false)).status, 400);
  const first = await create(details, false);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.profile.savedBilling, null);
  assert.deepEqual(first.body.booking.customerDetails, details);
  const company = { ...details, billingType: 'company', company: 'Test SRL', companyVAT: 'RO123456', companyReg: 'J22/123/2020', companyAddress: 'Strada Firmei 3' };
  const second = await create(company, true);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.profile.savedBilling.company, 'Test SRL');
  const me = await call('GET', '/v1/me', owner);
  assert.equal(me.body.profile.savedBilling.company, 'Test SRL');
  for (const path of ['/v1/bookings/' + second.body.booking.id, '/v1/admin/bookings/' + second.body.booking.id]) {
    const read = await call('GET', path, path.includes('/admin/') ? staff : owner);
    assert.deepEqual(read.body.booking.customerDetails, company);
  }
  const list = await call('GET', '/v1/bookings?tab=upcoming', owner);
  assert.equal(list.body.items.find(b => b.id === second.body.booking.id).customerDetails.numberOfPersons, 4);
  const edited = await call('PATCH', '/v1/admin/bookings/' + second.body.booking.id, staff, { expectedRevision: second.body.booking.revision, reason: 'Corectare transfer', details: { ...input, customerDetails: { ...company, numberOfPersons: 5, orderNotes: 'Actualizat' } } });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  const afterEdit = await call('GET', '/v1/bookings/' + second.body.booking.id, owner);
  assert.equal(afterEdit.body.booking.customerDetails.numberOfPersons, 5);
  assert.equal(afterEdit.body.booking.customerDetails.orderNotes, 'Actualizat');
  const legacy = await call('PATCH', '/v1/admin/bookings/' + second.body.booking.id, staff, { expectedRevision: edited.body.booking.revision, reason: 'Editare veche', details: { ...input, customerDetails: edited.body.booking.customerDetails } });
  assert.equal(legacy.status, 200);
  assert.equal(legacy.body.booking.customerDetails.numberOfPersons, 5);
  const third = await create(details, false);
  assert.equal(third.body.profile.savedBilling.company, 'Test SRL');
  assert.equal((await call('GET', '/v1/bookings/' + second.body.booking.id, owner)).body.booking.customerDetails.company, 'Test SRL');
  assert.equal((await call('GET', '/v1/bookings/' + second.body.booking.id, other)).status, 404);
});

test('saved cars are owner scoped, revisioned, deduplicated; billing clear is explicit', async () => {
 const owner=await guestOf('reuse@example.com'), outsider=await guestOf('outsider-reuse@example.com');
 let p=(await call('GET','/v1/me',owner)).body.profile;
 const car={plate:'is-12-abc',model:'Dacia',type:'Standard'};
 const saved=await call('POST','/v1/me/cars',owner,{action:'save',id:'one',car,expectedRevision:p.revision});
 assert.equal(saved.status,200,JSON.stringify(saved.body));p=saved.body.profile;assert.equal(p.cars[0].plate,'IS 12 ABC');
 assert.equal((await call('POST','/v1/me/cars',owner,{action:'save',id:'duplicate',car:{...car,plate:'IS12ABC'},expectedRevision:p.revision})).status,409);
 assert.equal((await call('POST','/v1/me/cars',outsider,{action:'remove',id:'one',expectedRevision:1})).status,404);
 const added=await call('POST','/v1/me/cars',owner,{action:'save',id:'two',car:{...car,plate:'IS 22 ABC'},expectedRevision:p.revision});p=added.body.profile;
 assert.equal((await call('POST','/v1/me/cars',owner,{action:'remove',id:'two',expectedRevision:p.revision-1})).status,409);
 const prefer=await call('POST','/v1/me/cars',owner,{action:'prefer',id:'two',expectedRevision:p.revision});p=prefer.body.profile;assert.equal(p.preferredCarId,'two');assert.equal(p.lastUsedCarId,'two');
 const contact=await call('PATCH','/v1/me',owner,{firstName:'Ana Maria',lastName:'Ionescu',email:'new@example.com',phone:'0700123456',expectedRevision:p.revision});p=contact.body.profile;assert.equal(p.name,'Ana Maria Ionescu');
 const {emptyDetails,billingOnly}=require('../lib/booking-details');
 const details={...emptyDetails('Ana Ionescu','book@example.com'),carModel:'Dacia',carType:'Standard',address:'Strada 1',county:'Iași',city:'Iași',numberOfPersons:4};
 const bill=await call('PATCH','/v1/me',owner,{savedBilling:billingOnly(details),expectedRevision:p.revision});assert.equal(bill.status,200);p=bill.body.profile;
 const q=(await call('POST','/v1/quotes',owner,{arrival:input.arrival,departure:input.departure,applyBenefit:false})).body.quote;
 const booked=await call('POST','/v1/bookings/requests',owner,{...input,licensePlate:'IS 22 ABC',savedCarId:'two',customerDetails:details,saveBilling:false,configRevision:q.configRevision,benefitRevision:q.benefitRevision,expiresAt:q.expiresAt});assert.equal(booked.status,200,JSON.stringify(booked.body));p=booked.body.profile;
 assert.equal(p.email,'book@example.com');assert.equal(p.lastPersons,4);assert.equal(p.savedBilling.address,'Strada 1');
  const vehicles=await call('GET','/v1/admin/customers/guest_'+owner.uid+'/vehicles',staff);
  assert.equal(vehicles.status,200,JSON.stringify(vehicles.body));
  assert.equal(vehicles.body.source,'app');
  assert.ok(vehicles.body.vehicles.some(v=>v.plate==='IS 22 ABC'));
  assert.equal((await call('GET','/v1/admin/customers/manual_missing/vehicles',staff)).status,404);
  const changed=await call('POST','/v1/me/cars',owner,{action:'save',id:'two',car:{...car,plate:'IS 33 ABC',model:'Ford'},expectedRevision:p.revision});p=changed.body.profile;
  assert.equal((await call('GET','/v1/bookings/'+booked.body.booking.id,owner)).body.booking.customerDetails.carModel,'Dacia');
  const deleted=await call('POST','/v1/me/cars',owner,{action:'remove',id:'two',expectedRevision:p.revision});p=deleted.body.profile;assert.equal(p.cars.length,1);assert.equal(p.preferredCarId,'one');
  const cleared=await call('PATCH','/v1/me',owner,{savedBilling:null,expectedRevision:p.revision});assert.equal(cleared.status,200);assert.equal(cleared.body.profile.savedBilling,null);
  const original=(await call('GET','/v1/admin/bookings/'+booked.body.booking.id,staff)).body.booking;assert.equal(original.customerDetails.address,'Strada 1');assert.equal(original.licensePlate,'IS 22 ABC');
});

test("availability peak, adjacent periods, normalized plates, concurrent last place and cancellation lifecycle", async()=>{
  const db=getFirestore();
  await db.doc('publicConfig/booking').update({capacity:1,onlineDiscountPercent:20,atParkingDiscountPercent:5});
  const selection={...input,arrival:day(90)+'T10:00',departure:day(92)+'T10:00',licensePlate:'IS 99 NEW'};
  const first=await manualBooking(staff,selection); assert.equal(first.status,200,JSON.stringify(first.body));
  const legacyRef = db.doc('bookings/' + first.body.booking.id);
  await legacyRef.update({ licensePlate: 'is-99-new' });
  for (const term of ['is99new', 'IS-99-NEW', 'IS 99 NEW']) {
    const result = await call('GET', '/v1/admin/bookings/search?search=' + encodeURIComponent(term), staff);
    assert.equal(result.status, 200);
    assert.equal(result.body.items.find(row => row.id === first.body.booking.id).licensePlate, 'IS 99 NEW');
  }
  const check=await call('POST','/v1/availability',guest,{...selection,licensePlate:'IS-99-NEW'});assert.equal(check.body.duplicateReservation,true);assert.equal(check.body.available,false);
  const adjacent=await call('POST','/v1/availability',guest,{...selection,arrival:selection.departure,departure:day(94)+'T10:00'});assert.equal(adjacent.body.available,true);
  const offer=await call('POST','/v1/quotes',guest,{arrival:day(95)+'T10:00',departure:day(97)+'T10:00',paymentMethod:'online'}); assert.equal(offer.body.quote.discountPercent,20);
  const concurrent=await Promise.all(['IS 11 CC','IS 22 CC'].map(licensePlate=>manualBooking(staff,{...selection,licensePlate,arrival:day(100)+'T10:00',departure:day(102)+'T10:00'})));assert.deepEqual(concurrent.map(r=>r.status).sort(),[200,409]);
  const q=await call('POST','/v1/quotes',guest,{arrival:day(110)+'T10:00',departure:day(112)+'T10:00',paymentMethod:'at_parking'});
  const created=await call('POST','/v1/bookings/requests',guest,{...selection,arrival:q.body.quote.arrival,departure:q.body.quote.departure,paymentMethod:'at_parking',configRevision:q.body.quote.configRevision,benefitRevision:q.body.quote.benefitRevision,expiresAt:q.body.quote.expiresAt}); assert.equal(created.status,200,JSON.stringify(created.body));
  let b=created.body.booking;assert.equal(b.paymentStatus,'unpaid');assert.equal(b.paymentMethod,'at_parking');
  assert.equal((await call('POST',`/v1/bookings/${b.id}/cancellation-request`,other,{expectedRevision:b.revision,reason:'Schimbare zbor'})).status,404);
  assert.equal((await call('POST',`/v1/bookings/${b.id}/cancellation-request`,guest,{expectedRevision:b.revision,reason:'Schimbare zbor'})).status,200);
  b=(await call('GET',`/v1/bookings/${b.id}`,guest)).body.booking;assert.equal(b.cancellationRequest.status,'pending');
  const rejected=await action(b,'reject-cancellation',{reason:'Contactați operatorul'}); assert.equal(rejected.status,200);assert.equal(rejected.body.booking.cancellationRequest.status,'rejected');
  assert.equal((await call('POST',`/v1/bookings/${b.id}/cancellation-request`,guest,{expectedRevision:rejected.body.booking.revision,reason:'Nu mai călătoresc'})).status,200);
  b=(await call('GET',`/v1/bookings/${b.id}`,guest)).body.booking;
  const cancelled=await action(b,'cancel',{reason:'Aprobat de echipă'});assert.equal(cancelled.status,200);assert.equal(cancelled.body.booking.cancellationRequest.status,'approved');
});

test("same email recovers existing identity and updates the phone",async()=>{
  const original=(await call('GET','/v1/me',guest)).body.profile;
  const session=await call('POST','/v1/guest/session',null,{email:original.email.toUpperCase(),phone:'0700999888'});
  assert.equal(session.status,200);assert.ok(session.body.sessionToken);
  assert.equal(session.body.profile.uid,original.uid);
  assert.equal(session.body.profile.phone,'0700999888');
  const recovered=await call('GET','/v1/me',{token:session.body.sessionToken,guest:true});
  assert.equal(recovered.body.profile.uid,original.uid);
  assert.equal(recovered.body.profile.phone,'0700999888');
  guest.token=session.body.sessionToken;
});

test('method discounts choose the greater percentage, including zero, equality and full discount',async()=>{
 const db=getFirestore(),ref=db.doc(`customers/guest_${guest.uid}`);
 await ref.update({benefitStatus:'available',benefitPercent:10,benefitId:'qa-benefit'});
 for(const [methodPercent,expected,benefit] of [[0,10,true],[10,10,false],[20,20,false],[100,100,false]]){
  await db.doc('publicConfig/booking').update({onlineDiscountPercent:methodPercent});
  const result=await call('POST','/v1/quotes',guest,{arrival:day(130)+'T10:00',departure:day(132)+'T10:00',paymentMethod:'online',applyBenefit:true});
  assert.equal(result.status,200);assert.equal(result.body.quote.discountPercent,expected);assert.equal(!!result.body.quote.benefitId,benefit);
  if(expected===100)assert.equal(result.body.quote.totalBani,0);
 }
});

test('v2 reset, four confirmations earn a day, free booking reserves/consumes once, cancellation reverses and releases',async()=>{
 const db=getFirestore();await db.doc('publicConfig/booking').update({loyaltyVersion:2,reservationsPerFreeDay:4,loyaltyEnabled:true,onlineDiscountPercent:0,atParkingDiscountPercent:0,capacity:100});
 let offset=170;
 async function request(){const data={...input,licensePlate:'IS 77 NEW',arrival:day(offset)+'T10:00',departure:day(offset)+'T18:00'};offset+=2;const q=(await call('POST','/v1/quotes',guest,{arrival:data.arrival,departure:data.departure})).body.quote;const result=await call('POST','/v1/bookings/requests',guest,{...data,configRevision:q.configRevision,benefitRevision:q.benefitRevision,expiresAt:q.expiresAt});assert.equal(result.status,200,JSON.stringify(result.body));return result.body;}
 let latest;
 for(let i=0;i<4;i++){const b=await request();latest=await action(b.booking,'confirm');assert.equal(latest.status,200);assert.equal(latest.body.loyalty.freeDays.points,i+1);}
 assert.equal(latest.body.loyalty.freeDays.available,1);assert.equal(latest.body.loyalty.freeDays.progress,0);assert.ok(latest.body.loyalty.legacyLoyalty);
 const free=await request();assert.equal(free.booking.pricing.totalBani,0);assert.equal(free.loyalty.freeDays.reserved,1);assert.equal(free.loyalty.freeDays.available,0);
 const second=await request();assert.ok(second.booking.pricing.totalBani>0);
 const confirmed=await action(free.booking,'confirm');assert.equal(confirmed.status,200);assert.equal(confirmed.body.loyalty.freeDays.points,5);assert.equal(confirmed.body.loyalty.freeDays.reserved,0);assert.equal(confirmed.body.booking.loyaltyV2.freeDay,'consumed');
 assert.equal((await action(confirmed.body.booking,'payment-at-site')).status,409);
 const cancelled=await action(confirmed.body.booking,'cancel',{reason:'Test anulare'});assert.equal(cancelled.status,200);assert.equal(cancelled.body.loyalty.freeDays.points,4);assert.equal(cancelled.body.loyalty.freeDays.available,1);
 const another=await request();assert.equal(another.booking.pricing.totalBani,0);
 const edited=await call('PATCH',`/v1/admin/bookings/${another.booking.id}`,staff,{expectedRevision:another.booking.revision,reason:'Extindere la trei zile',details:{...input,arrival:another.booking.arrival,departure:day(offset)+'T10:00'}});assert.equal(edited.status,200,JSON.stringify(edited.body));assert.ok(edited.body.booking.pricing.totalBani>0);assert.equal(edited.body.loyalty.freeDays.available,0);assert.equal(edited.body.loyalty.freeDays.reserved,1);
 assert.equal(edited.body.booking.loyaltyV2.freeDaysApplied,1);
 await db.doc('publicConfig/booking').update({loyaltyEnabled:false});
 const disabled=await request();assert.ok(disabled.booking.pricing.totalBani>0);const dc=await action(disabled.booking,'confirm');assert.equal(dc.body.loyalty.freeDays.points,4);
});

test('free-day reversal creates recovery debt without consuming reserved benefits',()=>{
 const {earnDay,reverseDay}=require('../lib/commerce/free-days');
 let s=reverseDay({points:4,progress:0,available:0,reserved:1,debt:0},4);assert.equal(s.reserved,1);assert.equal(s.debt,1);
 s=earnDay(s,4);assert.equal(s.debt,0);assert.equal(s.progress,0);
 for(let i=0;i<4;i++)s=earnDay(s,4);assert.equal(s.available,1);
});

test('v2 concurrent requests reserve a single free day; pending snapshot survives disabling and threshold changes',async()=>{
 const db=getFirestore(),c=db.doc('customers/guest_'+guest.uid);await db.doc('publicConfig/booking').update({loyaltyEnabled:true,reservationsPerFreeDay:4});await c.update({freeDays:{points:4,progress:0,available:1,reserved:0,debt:0}});
 const selections=[220,224].map(n=>({...input,arrival:day(n)+'T10:00',departure:day(n+1)+'T10:00'}));
 const quotes=await Promise.all(selections.map(s=>call('POST','/v1/quotes',guest,{arrival:s.arrival,departure:s.departure})));
 const results=await Promise.all(selections.map((s,i)=>{const q=quotes[i].body.quote;return call('POST','/v1/bookings/requests',guest,{...s,configRevision:q.configRevision,benefitRevision:q.benefitRevision,expiresAt:q.expiresAt});}));assert.deepEqual(results.map(r=>r.status).sort(),[200,409]);
 const won=results.find(r=>r.status===200).body.booking;assert.equal((await c.get()).get('freeDays.reserved'),1);
 await db.doc('publicConfig/booking').update({loyaltyEnabled:false,reservationsPerFreeDay:8});
 const confirmed=await action(won,'confirm');assert.equal(confirmed.status,200);assert.equal(confirmed.body.loyalty.freeDays.points,5);assert.equal(confirmed.body.booking.loyaltyV2.threshold,4);
 const revision=confirmed.body.loyalty.revision;
 const adjust=await call('POST',`/v1/admin/customers/guest_${guest.uid}/loyalty-adjustments`,staff,{expectedRevision:revision,pointsDelta:0,benefitAction:'consume',reason:'Nu există zi disponibilă'});assert.equal(adjust.status,409);
});

test('plate formatting preserves zeros, foreign grouping and provisional numbers', () => {
  const { formatPlate, validPlate, plateKey } = require('../lib/license-plate');
  for (const [raw, expected] of [
    ['is-01-abc', 'IS 01 ABC'], ['b003xyz', 'B 003 XYZ'],
    ['b12xyz', 'B 12 XYZ'], ['m-ab 1234', 'M-AB 1234'], ['IS 012345', 'IS 012345'],
    ['is.01.abc', 'IS 01 ABC'], ['IS/12/ABC', 'IS 12 ABC'], ['  is  01   abc  ', 'IS 01 ABC'],
  ]) {
    assert.equal(validPlate(raw), true);
    assert.equal(formatPlate(raw), expected);
    assert.equal(formatPlate(expected), expected);
    assert.equal(plateKey(raw), plateKey(expected));
  }
  for (const raw of ['', 'A', 'ABC', '--1']) assert.equal(validPlate(raw), false);
});

test("manual verified association shares the reservation and earns once under the active program", async () => {
  const db = getFirestore();
  const email = "linked-guest@example.com";
  const owner = await guestOf(email);
  const lookup = () => call("POST","/v1/admin/customer-match",staff,{email});
  assert.equal((await lookup()).body.match.uid,owner.uid);
  const details = {...require("../lib/booking-details").emptyDetails("Client Test",email),carModel:"Dacia",carType:"Standard",address:"Strada 12",county:"Iași",city:"Iași"};
  const registration = await call("POST", "/v1/admin/customers", staff,
    customerInput(details, input.phone, [input.licensePlate]));
  assert.equal(registration.status, 200, JSON.stringify(registration.body));
  assert.equal(registration.body.customer.ownerUid, owner.uid);
  const { car } = await configureManualCustomer(staff, registration.body.customer.id, details, input);
  const payload = {...input,savedCarId:car.id,arrival:day(210)+"T10:00",departure:day(210)+"T18:00",customerDetails:details,customerId:registration.body.customer.id};
  const create = (body, idem=key()) => call("POST","/v1/admin/bookings",staff,body,idem);
  await db.doc("publicConfig/booking").update({loyaltyVersion:2, loyaltyEnabled:true,reservationsPerFreeDay:1,capacity:100});
  assert.equal((await create({...payload,ownerUid:other.uid})).status,400);
  assert.equal((await create({...payload,customerDetails:{...details,email:"other-commerce@example.com"}})).status,409);
  const idem=key();
  const [first,retry]=await Promise.all([create(payload,idem),create(payload,idem)]);
  assert.equal(first.status,200,JSON.stringify(first.body));assert.deepEqual(retry.body,first.body);
  const b=first.body.booking;
  assert.equal(b.ownerUid,owner.uid);assert.equal(b.source,"manual");assert.equal(b.bookingStatus,"confirmed");
  assert.equal((await call("GET","/v1/bookings/"+b.id,owner)).status,200);
  assert.equal((await call("GET","/v1/bookings/"+b.id,other)).status,404);
  const balance=()=>db.doc("users/"+owner.uid+"/meta/loyalty").get();
  assert.equal((await balance()).get("freeDays.available"),1);
  assert.equal((await action(b,"cancel",{reason:"Test anulare"})).status,200);
  assert.equal((await balance()).get("freeDays.available"),0);
  await db.doc("publicConfig/booking").update({loyaltyEnabled:false});
  const inactive=await create(payload);assert.equal(inactive.body.booking.ownerUid,owner.uid);assert.equal(inactive.body.booking.loyaltyV2.awarded,false);
  await action(inactive.body.booking,"cancel",{reason:"Test"});
  await db.doc("publicConfig/booking").update({loyaltyVersion:1,loyaltyEnabled:true,pointsPerDay:5});
  const legacy=await create(payload);assert.equal(legacy.status,200);
  const before=(await balance()).get("points");
  const payment=await action(legacy.body.booking,"payment-at-site");assert.equal(payment.status,200);
  assert.equal((await balance()).get("points"),before+5);
});

test("guest edits are scoped, repriced and committed once with their projections", async () => {
  const db = getFirestore();
  const settings = db.doc("publicConfig/booking");
  const start = day(80) + "T10:00", end = day(81) + "T10:00", later = day(83) + "T10:00";
  await settings.update({ capacity: 20, dailyRateBani: 3000, loyaltyVersion: 2, requestsEnabled: true });
  const initial = { ...input, arrival: start, departure: end, licensePlate: "IS 77 TST" };
  const quote = (await call("POST", "/v1/quotes", guest, { arrival: start, departure: end, applyBenefit: false })).body.quote;
  const created = await call("POST", "/v1/bookings/requests", guest, {
    ...initial, applyBenefit: false, configRevision: quote.configRevision,
    benefitRevision: quote.benefitRevision, expiresAt: quote.expiresAt,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const b = created.body.booking, ref = db.doc("bookings/" + b.id);
  const path = "/v1/bookings/" + b.id;
  const edit = { arrival: start, departure: later, licensePlate: "IS 88 TST", expectedRevision: b.revision };
  const preview = (body = edit, actor = guest) => call("POST", path + "/edit-preview", actor, body);
  const apply = (body, idem = key(), actor = guest) => call("PATCH", path, actor, body, idem);
  const first = await preview();
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal((await preview(edit, other)).status, 404);
  assert.equal((await apply({ ...edit, token: first.body.token }, key(), other)).status, 404);
  assert.equal((await preview({ ...edit, ownerUid: other.uid })).status, 400);
  assert.equal((await preview({ ...edit, licensePlate: "!" })).status, 400);
  assert.equal((await preview({ ...edit, arrival: day(-2) + "T10:00" })).status, 400);
  assert.equal((await preview({ ...edit, expectedRevision: b.revision + 1 })).status, 409);
  const conflict = db.doc("bookings/edit-test-overlap");
  await conflict.set({ ...(await ref.get()).data(), licensePlate: edit.licensePlate });
  assert.equal((await preview()).status, 409);
  await conflict.update({ licensePlate: "IS 11 GAP" }); await settings.update({ capacity: 1 });
  assert.equal((await preview()).status, 409);
  await conflict.delete();
  await settings.update({ dailyRateBani: 5000 });
  assert.equal((await apply({ ...edit, token: first.body.token })).status, 409);
  assert.equal((await ref.get()).get("revision"), b.revision);
  const fresh = (await preview()).body;
  const args = { ...edit, token: fresh.token }, idem = key();
  const [one, two] = await Promise.all([apply(args, idem), apply(args, idem)]);
  assert.equal(one.status, 200, JSON.stringify(one.body)); assert.deepEqual(one.body,two.body);
  const updated = one.body.booking;
  assert.equal(updated.revision, b.revision + 1); assert.equal(updated.code, b.code);
  assert.equal(updated.pricing.totalBani, fresh.totalBani); assert.equal(updated.licensePlate, edit.licensePlate);
  assert.equal((await ref.collection("audit").where("action","==","guest-edit").get()).size, 1);
  assert.equal((await db.doc("movements/"+b.id+"_departure").get()).get("scheduledLocal"), later);
  assert.equal((await db.doc("jobs/"+b.id+"_arrival").get()).get("revision"), updated.revision);
  assert.equal((await apply(args)).status, 409);
  await ref.update({ paymentStatus: "paid_online", paidAmountBani: fresh.totalBani, source: "manual" });
  const plateOnly = { ...edit, licensePlate:"IS 99 TST", expectedRevision:updated.revision };
  assert.equal((await preview({ ...plateOnly, departure:end })).status, 409);
  const paidPreview = (await preview(plateOnly)).body;
  const paid = await apply({ ...plateOnly, token:paidPreview.token });
  assert.equal(paid.status,200); assert.equal(paid.body.booking.paidAmountBani,fresh.totalBani);
  assert.deepEqual(paid.body.booking.pricing,updated.pricing);
  const next = { ...edit, expectedRevision:paid.body.booking.revision };
  for (const patch of [{ movementStatus:"parked" },{ movementStatus:"departed" },
    {movementStatus:"waiting",cancellationRequest:{status:"pending"}},{bookingStatus:"cancelled"}]) {
    await ref.update(patch); assert.equal((await preview(next)).status,409);
  }
  // Model a confirmed linked booking using its free day and an already awarded point.
  await ref.update({ bookingStatus:"confirmed", source:"manual", paymentStatus:"unpaid",
    cancellationRequest:null, departure:end, loyaltyV2:{enabled:true,threshold:4,awarded:true,reversed:false,methodDiscount:0,freeDay:"consumed"} });
  const customerRef=db.doc("customers/"+b.customerId);
  const before=(await customerRef.get()).data();
  const free=await preview(next); assert.equal(free.status,200); assert.equal(free.body.returnsFreeDay,false);
  const saved=await apply({...next,token:free.body.token}); assert.equal(saved.status,200);
  const after=(await customerRef.get()).data();
  assert.equal(after.freeDays.available,before.freeDays.available);
  assert.equal(saved.body.booking.pricing.freeDaysApplied,1);
  assert.equal(after.freeDays.points,before.freeDays.points);assert.equal(after.reservationCount,before.reservationCount);
});
test("online checkout charges through Stripe; pay-at-parking never does", async () => {
  const Stripe = require("stripe");
  const { setStripeGateway } = require("../lib/commerce/stripe-client");
  const { expireOnlineHolds } = require("../lib/commerce/online-payment");
  const intents = new Map();
  let creates = 0;
  setStripeGateway({
    async createPaymentIntent(input) {
      creates += 1;
      const existing = [...intents.values()].find((item) => item.idempotencyKey === input.idempotencyKey);
      if (existing) return existing;
      const intent = {
        id: `pi_test_${creates}`,
        clientSecret: `secret_${creates}`,
        amount: input.amount,
        currency: input.currency,
        status: "requires_payment_method",
        livemode: false,
        metadata: input.metadata,
        idempotencyKey: input.idempotencyKey,
      };
      intents.set(intent.id, intent);
      return intent;
    },
    async retrievePaymentIntent(id) {
      const intent = intents.get(id);
      if (!intent) throw new Error("missing intent");
      return intent;
    },
    async cancelPaymentIntent(id) {
      intents.get(id).status = "canceled";
    },
  });
  process.env.STRIPE_SECRET_KEY = "sk_test_local_only";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";
  const settings = (current, patch = {}) => ({
    expectedRevision: current.revision,
    dailyRateBani: current.dailyRateBani,
    requestsEnabled: true,
    loyaltyEnabled: current.loyaltyEnabled,
    pointsPerDay: current.pointsPerDay,
    benefitThreshold: current.benefitThreshold,
    benefitPercent: current.benefitPercent,
    arrivalReminderMinutes: current.arrivalReminderMinutes,
    departureReminderMinutes: current.departureReminderMinutes,
    capacity: patch.capacity === undefined ? current.capacity : patch.capacity,
    onlineDiscountPercent: patch.onlineDiscountPercent ?? current.onlineDiscountPercent ?? 0,
    atParkingDiscountPercent: current.atParkingDiscountPercent || 0,
    operatorPhone: current.operatorPhone || "",
    privacyPolicyUrl: current.privacyPolicyUrl || "",
    ...(current.loyaltyVersion ? { loyaltyVersion: current.loyaltyVersion } : {}),
  });
  let current = (await call("GET", "/v1/config")).body.config;
  const reset = await call("PUT", "/v1/admin/config", staff, settings(current, { capacity: 20, onlineDiscountPercent: 0 }));
  assert.equal(reset.status, 200, JSON.stringify(reset.body));
  current = reset.body.config;
  async function request(method, plate, offset, days = 2) {
    const data = {
      ...input,
      licensePlate: plate,
      paymentMethod: method,
      arrival: day(offset) + "T10:00",
      departure: day(offset + days - 1) + "T18:00",
    };
    const quote = (await call("POST", "/v1/quotes", guest, {
      arrival: data.arrival,
      departure: data.departure,
      paymentMethod: method,
    })).body.quote;
    return call("POST", "/v1/bookings/requests", guest, {
      ...data,
      configRevision: quote.configRevision,
      benefitRevision: quote.benefitRevision,
      expiresAt: quote.expiresAt,
    });
  }
  const parking = await request("at_parking", "IS 30 PAR", 400);
  assert.equal(parking.status, 200, JSON.stringify(parking.body));
  assert.equal(parking.body.booking.bookingStatus, "requested");
  assert.equal(parking.body.payment, undefined);
  assert.equal(creates, 0);
  const online = await request("online", "IS 31 ONL", 410);
  assert.equal(online.status, 200, JSON.stringify(online.body));
  assert.equal(online.body.booking.bookingStatus, "pending_payment");
  assert.equal(online.body.payment.clientSecret, "secret_1");
  assert.equal(creates, 1);
  const resumed = await call("POST", `/v1/bookings/${online.body.booking.id}/payments/stripe`, guest, {});
  assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
  assert.equal(resumed.body.payment.clientSecret, "secret_1");
  assert.equal(creates, 1);
  assert.equal((await call("POST", `/v1/bookings/${online.body.booking.id}/payments/stripe`, other, {})).status, 404);
  assert.equal((await call("POST", `/v1/admin/bookings/${online.body.booking.id}/confirm`, staff, { expectedRevision: online.body.booking.revision })).status, 409);
  assert.equal((await call("POST", `/v1/admin/bookings/${online.body.booking.id}/payment-at-site`, staff, { expectedRevision: online.body.booking.revision })).status, 409);
  const piId = (await getFirestore().doc(`bookings/${online.body.booking.id}`).get()).get("stripePaymentIntentId");
  async function webhook(bookingId, intentId, amount, eventId, signature, project) {
    const payload = {
      id: eventId,
      object: "event",
      type: "payment_intent.succeeded",
      livemode: false,
      data: {
        object: {
          id: intentId,
          object: "payment_intent",
          amount,
          currency: "ron",
          livemode: false,
          status: "succeeded",
          metadata: project === undefined ? { bookingId, project: "parcare-iasi" } : { bookingId, ...(project ? { project } : {}) },
        },
      },
    };
    const raw = JSON.stringify(payload);
    const header = signature === undefined
      ? Stripe.webhooks.generateTestHeaderString({ payload: raw, secret: process.env.STRIPE_WEBHOOK_SECRET })
      : signature;
    const response = await fetch(base + "/v1/webhooks/stripe", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Stripe-Signature": header },
      body: raw,
    });
    return { status: response.status, body: await response.json() };
  }
  assert.equal((await webhook(online.body.booking.id, piId, online.body.booking.pricing.totalBani, "evt_bad", "bad")).status, 400);
  const mismatch = await webhook(online.body.booking.id, piId, online.body.booking.pricing.totalBani + 1, "evt_mismatch");
  assert.equal(mismatch.status, 200, JSON.stringify(mismatch.body));
  assert.equal(mismatch.body.ignored, true);
  assert.equal((await getFirestore().doc(`bookings/${online.body.booking.id}`).get()).get("bookingStatus"), "pending_payment");
  // The Stripe account is shared with another business: its payments are never settled here,
  // even with a matching bookingId, and neither are live ones while the key is a test key.
  for (const project of ["", "takeandeat"]) {
    const foreign = await webhook(online.body.booking.id, piId, online.body.booking.pricing.totalBani, "evt_foreign_" + project, undefined, project);
    assert.equal(foreign.status, 200, JSON.stringify(foreign.body));
    assert.equal(foreign.body.ignored, true);
  }
  assert.equal((await getFirestore().doc(`bookings/${online.body.booking.id}`).get()).get("bookingStatus"), "pending_payment");
  const paid = await webhook(online.body.booking.id, piId, online.body.booking.pricing.totalBani, "evt_ok");
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal(paid.body.booking.paymentStatus, "paid_online");
  assert.equal(paid.body.booking.bookingStatus, "confirmed");
  if (current.loyaltyVersion === 2) {
    assert.equal(paid.body.loyalty.freeDays.points, (online.body.loyalty.freeDays?.points || 0) + 1);
  } else {
    assert.equal(paid.body.loyalty.points, online.body.loyalty.points + online.body.booking.pricing.days * current.pointsPerDay);
  }
  const duplicate = await webhook(online.body.booking.id, piId, online.body.booking.pricing.totalBani, "evt_ok");
  assert.equal(duplicate.body.booking.revision, paid.body.booking.revision);
  assert.equal((await getFirestore().collection(`customers/${online.body.loyalty.id}/loyaltyLedger`).where("bookingId", "==", online.body.booking.id).get()).size, 1);
  assert.equal((await call("POST", `/v1/admin/bookings/${paid.body.booking.id}/payment-at-site`, staff, { expectedRevision: paid.body.booking.revision })).status, 409);
  current = (await call("GET", "/v1/config")).body.config;
  const discounted = await call("PUT", "/v1/admin/config", staff, settings(current, { onlineDiscountPercent: 100 }));
  assert.equal(discounted.status, 200, JSON.stringify(discounted.body));
  const beforeCreates = creates;
  const free = await request("online", "IS 32 FRE", 420);
  assert.equal(free.status, 200, JSON.stringify(free.body));
  assert.equal(free.body.booking.pricing.totalBani, 0);
  assert.equal(free.body.booking.bookingStatus, "confirmed");
  assert.equal(free.body.booking.paymentStatus, "paid_online");
  assert.equal(creates, beforeCreates);
  current = discounted.body.config;
  const narrowed = await call("PUT", "/v1/admin/config", staff, settings(current, { onlineDiscountPercent: 0, capacity: 1 }));
  assert.equal(narrowed.status, 200, JSON.stringify(narrowed.body));
  const held = await request("online", "IS 33 CAP", 430);
  assert.equal(held.status, 200, JSON.stringify(held.body));
  assert.equal((await request("at_parking", "IS 34 OTH", 430)).status, 409);
  const heldPi = (await getFirestore().doc(`bookings/${held.body.booking.id}`).get()).get("stripePaymentIntentId");
  await getFirestore().doc(`bookings/${held.body.booking.id}`).update({ paymentHoldExpiresAt: Timestamp.fromMillis(Date.now() - 1000) });
  const late = await webhook(held.body.booking.id, heldPi, held.body.booking.pricing.totalBani, "evt_late");
  assert.equal(late.status, 200, JSON.stringify(late.body));
  assert.equal(late.body.booking.bookingStatus, "confirmed");
  const expiring = await request("online", "IS 35 EXP", 440);
  assert.equal(expiring.status, 200, JSON.stringify(expiring.body));
  await getFirestore().doc(`bookings/${expiring.body.booking.id}`).update({ paymentHoldExpiresAt: Timestamp.fromMillis(Date.now() - 1000) });
  const expired = await expireOnlineHolds();
  assert.equal(expired.expired >= 1, true);
  assert.equal((await getFirestore().doc(`bookings/${expiring.body.booking.id}`).get()).get("bookingStatus"), "cancelled");
  assert.equal((await request("online", "IS 36 NEW", 440)).status, 200);
  const settingsRef = getFirestore().doc("publicConfig/booking");
  const customerRef = getFirestore().doc(`customers/${online.body.loyalty.id}`);
  const priorConfig = (await settingsRef.get()).data();
  const priorFreeDays = (await customerRef.get()).get("freeDays");
  try {
    await settingsRef.update({ loyaltyEnabled: true, loyaltyVersion: 2, dailyRateBani: 3000, onlineDiscountPercent: 15, atParkingDiscountPercent: 0 });
    await customerRef.update({ freeDays: { points: 4, progress: 0, available: 1, reserved: 0, debt: 0 } });
    const ten = await request("online", "IS 37 ZEC", 450, 10);
    assert.equal(ten.status, 200, JSON.stringify(ten.body));
    const { pricing, loyaltyV2 } = ten.body.booking;
    assert.equal(pricing.totalBeforeLoyaltyBani, 25500);
    assert.equal(pricing.totalBani, 22950);
    assert.equal(loyaltyV2.freeDaysApplied, 1);
    const intent = [...intents.values()].find((item) => item.metadata.bookingId === ten.body.booking.id);
    assert.equal(intent.amount, 22950);
    await getFirestore().doc(`bookings/${ten.body.booking.id}`).update({ paymentHoldExpiresAt: Timestamp.fromMillis(Date.now() - 1000) });
    await expireOnlineHolds();
    assert.equal((await customerRef.get()).get("freeDays.available"), 1);

    await customerRef.update({ "freeDays.available": 3 });
    const multiday = await request("at_parking", "IS 38 MUL", 470, 3);
    assert.equal(multiday.status, 200, JSON.stringify(multiday.body));
    assert.equal(multiday.body.booking.pricing.totalBani, 0);
    assert.equal(multiday.body.loyalty.freeDays.reserved, 3);
    const shortened = await call("PATCH", `/v1/admin/bookings/${multiday.body.booking.id}`, staff, {
      expectedRevision: multiday.body.booking.revision,
      reason: "Scurtare rezervare",
      details: { ...input, licensePlate: "IS 38 MUL", arrival: day(470) + "T10:00", departure: day(470) + "T18:00" },
    });
    assert.equal(shortened.status, 200, JSON.stringify(shortened.body));
    assert.equal(shortened.body.loyalty.freeDays.reserved, 1);
    assert.equal(shortened.body.loyalty.freeDays.available, 2);
    const cancelled = await action(shortened.body.booking, "cancel", { reason: "Test anulare" });
    assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
    assert.equal(cancelled.body.loyalty.freeDays.available, 3);
    const beforeFree = creates;
    const fullyCovered = await request("online", "IS 39 ZERO", 475, 3);
    assert.equal(fullyCovered.status, 200, JSON.stringify(fullyCovered.body));
    assert.equal(fullyCovered.body.booking.pricing.totalBani, 0);
    assert.equal(fullyCovered.body.booking.loyaltyV2.freeDay, "consumed");
    assert.equal(fullyCovered.body.loyalty.freeDays.reserved, 0);
    assert.equal(creates, beforeFree);
  } finally {
    await settingsRef.set(priorConfig);
    if (priorFreeDays) await customerRef.update({ freeDays: priorFreeDays });
  }

});

test("admin can confirm a stay that fills every day, guests cannot", async () => {
  const db = getFirestore();
  const settings = db.doc("publicConfig/booking");
  await settings.update({ capacity: 20, requestsEnabled: true });
  const stay = { ...input, arrival: day(500) + "T10:00", departure: day(502) + "T10:00" };
  const open = { ...input, arrival: day(510) + "T10:00", departure: day(511) + "T10:00", licensePlate: "IS 03 OVR" };
  const first = await manualBooking(staff, { ...stay, licensePlate: "IS 01 OVR" });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  const second = await manualBooking(staff, { ...stay, licensePlate: "IS 02 OVR" });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  const quote = (await call("POST", "/v1/quotes", guest, { arrival: open.arrival, departure: open.departure, applyBenefit: false })).body.quote;
  const requested = await call("POST", "/v1/bookings/requests", guest, {
    ...open, applyBenefit: false, configRevision: quote.configRevision,
    benefitRevision: quote.benefitRevision, expiresAt: quote.expiresAt,
  });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  await settings.update({ capacity: 1 });
  const booked = second.body.booking;
  const details = {
    name: booked.name, phone: booked.phone, licensePlate: booked.licensePlate,
    flight: booked.flight || "", arrival: booked.arrival, departure: booked.departure,
  };
  const blocked = await call("PATCH", `/v1/admin/bookings/${booked.id}`, staff, {
    expectedRevision: booked.revision, details,
  });
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.match(blocked.body.message, new RegExp(stay.arrival.slice(0, 10)));
  const missingReason = await call("PATCH", `/v1/admin/bookings/${booked.id}`, staff, {
    expectedRevision: booked.revision, details, allowOverCapacity: true, reason: "nu",
  });
  assert.equal(missingReason.status, 400, JSON.stringify(missingReason.body));
  const forced = await call("PATCH", `/v1/admin/bookings/${booked.id}`, staff, {
    expectedRevision: booked.revision, details, allowOverCapacity: true, reason: "Confirmat de operator",
  });
  assert.equal(forced.status, 200, JSON.stringify(forced.body));
  const audit = await db.collection(`bookings/${booked.id}/audit`).get();
  assert.equal(audit.docs.some((doc) => doc.get("overCapacity") === true), true);
  const guestBooking = requested.body.booking;
  const preview = await call("POST", `/v1/bookings/${guestBooking.id}/edit-preview`, guest, {
    arrival: stay.arrival, departure: stay.departure, licensePlate: guestBooking.licensePlate,
    expectedRevision: guestBooking.revision,
  });
  assert.equal(preview.status, 409, JSON.stringify(preview.body));
  assert.match(preview.body.message, /Nu sunt locuri disponibile/);
  await settings.update({ capacity: 100 });
});

test("manual bookings require client details, reuse the client and the same email claims the app profile", async () => {
  const rejected = await call("POST", "/v1/admin/bookings", staff, {
    ...input,
    customerId: "missing",
    phone: "0700888777",
    arrival: day(240) + "T10:00",
    departure: day(241) + "T10:00",
    omitCustomerDetails: true,
  });
  assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
  const email = "operator-client@example.com";
  const details = staffDetails("Maria Popescu", email);
  const contact = customerInput(details, "0700888777", ["IS 44 MAR", "IS 45 MAR"]);
  contact.preferredCarId = contact.cars[1].id;
  const lookup = (term) => call("GET", "/v1/admin/customer-lookup?search=" + encodeURIComponent(term), staff);
  assert.equal((await lookup(email)).body.items.length, 0);
  assert.equal((await call("POST", "/v1/admin/customers", other, contact)).status, 403);
  const register = (body, idem) => call("POST", "/v1/admin/customers", operator, body, idem);
  const idem = key();
  const [first, replay, duplicate] = await Promise.all([
    register(contact, idem),
    register(contact, idem),
    register({ ...contact, email: email.toUpperCase() }),
  ]);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.deepEqual(replay, first);
  assert.equal(duplicate.body.customer.id, first.body.customer.id);
  assert.notEqual(duplicate.body.created, first.body.created);
  const customerId = first.body.customer.id;
  const db = getFirestore();
  const customerDoc = await db.doc(`customers/${customerId}`).get();
  assert.equal(customerDoc.get("reservationCount"), 0);
  assert.equal(customerDoc.get("ownerUid"), null);
  assert.equal(customerDoc.get("customerDetails"), undefined);
  assert.equal((await db.collection("customers").where("email", "==", email).get()).size, 1);
  assert.equal((await db.collection("bookings").where("customerId", "==", customerId).get()).size, 0);
  for (const term of ["Maria Popescu", contact.phone, email])
    assert.ok((await lookup(term)).body.items.some((item) => item.id === customerId));

  assert.equal((await register({ ...contact, email: "missing-car@example.com", cars: [] })).status, 400);
  assert.equal((await register({ ...contact, email: "duplicate-car@example.com", cars: [
    contact.cars[0], { ...contact.cars[1], plate: "IS44MAR" },
  ] })).status, 400);
  const valid = { ...input, customerDetails: details, savedCarId: "unknown-car" };
  assert.equal((await call("POST", "/v1/admin/bookings", staff, { ...valid, customerId })).status, 409);
  assert.equal((await call("POST", "/v1/admin/bookings", staff, valid)).status, 400);
  assert.equal((await call("POST", "/v1/admin/bookings", staff, { ...valid, customerId: "missing" })).status, 404);
  const created = await manualBooking(staff, {
    customerId,
    ...input,
    name: "Maria Popescu",
    phone: "0700888777",
    licensePlate: "IS 44 MAR",
    arrival: day(242) + "T10:00",
    departure: day(243) + "T10:00",
    customerDetails: details,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal(created.body.loyalty.email, email);
  assert.equal(created.body.booking.ownerUid, null);
  const again = await manualBooking(staff, {
    ...input,
    customerId,
    name: "Maria Popescu",
    phone: "0700888666",
    licensePlate: "IS 45 MAR",
    arrival: day(244) + "T10:00",
    departure: day(245) + "T10:00",
    customerDetails: details,
  });
  assert.equal(again.status, 200, JSON.stringify(again.body));
  assert.equal(again.body.booking.customerId, created.body.booking.customerId);
  const customerPath = `/v1/admin/customers/${customerId}`;
  const currentProfile = (await call("GET", customerPath, staff)).body.profile;
  const updatedContact = { ...contact, savedBilling: { ...contact.savedBilling, address: "Strada Nouă 2" } };
  const change = {
    details: updatedContact, customerRevision: currentProfile.customerRevision, profileRevision: currentProfile.profileRevision,
  };
  assert.equal((await call("PATCH", customerPath, staff, change)).status, 200);
  assert.equal((await call("PATCH", customerPath, staff, change)).status, 409);
  assert.equal((await call("GET", "/v1/admin/bookings/" + created.body.booking.id, staff)).body.booking.customerDetails.address, contact.savedBilling.address);
  const found = await call(
    "GET",
    "/v1/admin/customer-lookup?search=" + encodeURIComponent(email),
    staff,
  );
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.ok(found.body.items.some((item) => item.id === created.body.booking.customerId));
  const session = await call("POST", "/v1/guest/session", null, {
    email,
    phone: "0700888777",
  });
  assert.equal(session.status, 200, JSON.stringify(session.body));
  assert.equal(session.body.profile.email, email);
  assert.equal(session.body.profile.firstName, "Maria");
  assert.equal(session.body.profile.licensePlate, "IS 45 MAR");
  assert.equal(session.body.profile.cars[0].model, "Dacia");
  assert.deepEqual(session.body.profile.cars.map((car) => car.id), contact.cars.map((car) => car.id));
  assert.equal(session.body.profile.savedBilling.address, updatedContact.savedBilling.address);
  const owner = {
    uid: session.body.profile.uid,
    token: session.body.sessionToken,
    guest: true,
  };
  const mine = await call("GET", "/v1/bookings?tab=upcoming", owner);
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.ok(mine.body.items.some((item) => item.id === again.body.booking.id));
  assert.equal((await call("GET", "/v1/bookings/" + again.body.booking.id, other)).status, 404);
  const registeredAgain = await register(contact);
  assert.equal(registeredAgain.body.customer.id, customerId);
  assert.equal(registeredAgain.body.customer.ownerUid, owner.uid);
  assert.equal(registeredAgain.body.created, false);
  const quote = (
    await call("POST", "/v1/quotes", owner, {
      arrival: day(246) + "T10:00",
      departure: day(247) + "T10:00",
      applyBenefit: false,
    })
  ).body.quote;
  const requested = await call("POST", "/v1/bookings/requests", owner, {
    ...input,
    name: "Maria Popescu",
    phone: "0700888777",
    licensePlate: "IS 46 MAR",
    arrival: quote.arrival,
    departure: quote.departure,
    customerDetails: details,
    configRevision: quote.configRevision,
    benefitRevision: quote.benefitRevision,
    expiresAt: quote.expiresAt,
  });
  assert.equal(requested.status, 200, JSON.stringify(requested.body));
  assert.equal(requested.body.booking.customerId, created.body.booking.customerId);
});

test("staff may leave email, address, county and city empty; the app still requires them", async () => {
  const db = getFirestore();
  const blank = { email: "", address: "", county: "", city: "" };
  const details = { ...staffDetails("Ion Fără Email"), ...blank };
  const contact = customerInput(details, "0700555111", ["IS 61 ION"]);
  const register = (body) => call("POST", "/v1/admin/customers", operator, body);
  const first = await register(contact);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.created, true);
  assert.equal(first.body.customer.email, "");
  const second = await register({ ...customerInput(details, "0700555222", ["IS 62 ION"]), email: "  ", firstName: "Vasile" });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.created, true);
  assert.notEqual(second.body.customer.id, first.body.customer.id);
  const customerId = first.body.customer.id;
  const customerPath = `/v1/admin/customers/${customerId}`;
  const load = async () => (await call("GET", customerPath, staff)).body.profile;
  const loaded = await load();
  assert.equal(loaded.complete, true);
  assert.equal(loaded.profileRevision, null);
  const byPhone = await call("GET", "/v1/admin/customer-lookup?search=0700555111", staff);
  assert.ok(byPhone.body.items.some((item) => item.id === customerId));

  for (const patch of [{ email: "invalid" }, { firstName: "" }, { phone: "" },
    { savedBilling: { ...contact.savedBilling, county: "invalid" } },
    { savedBilling: { ...contact.savedBilling, county: "București", city: "Sector 8" } },
    { savedBilling: { ...contact.savedBilling, country: "" } },
    { savedBilling: { ...contact.savedBilling, billingType: "company" } }])
    assert.equal((await register({ ...contact, ...patch })).status, 400, JSON.stringify(patch));

  const times = { arrival: day(260) + "T10:00", departure: day(261) + "T10:00" };
  const created = await call("POST", "/v1/admin/bookings", staff, {
    ...input, ...times, customerId, licensePlate: "IS 61 ION", savedCarId: contact.cars[0].id,
    customerDetails: details,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  for (const field of Object.keys(blank)) assert.equal(created.body.booking.customerDetails[field], "", field);
  const edited = await call("PATCH", "/v1/admin/bookings/" + created.body.booking.id, staff, {
    expectedRevision: created.body.booking.revision,
    details: { ...input, ...times, licensePlate: "IS 61 ION", flight: "RO 702", customerDetails: details },
  });
  assert.equal(edited.status, 200, JSON.stringify(edited.body));
  assert.equal(edited.body.booking.flight, "RO 702");

  // Two clients without an email can both be edited, and nothing is indexed for the empty email.
  const save = async (change) => {
    const { customerRevision, profileRevision, complete, ...current } = await load();
    return call("PATCH", customerPath, staff, { details: { ...current, ...change }, customerRevision, profileRevision });
  };
  const renamed = await save({ lastName: "Popa" });
  assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  const emptyIdentity = require("node:crypto").createHash("sha256").update("").digest("hex");
  assert.equal((await db.doc(`emailIdentities/${emptyIdentity}`).get()).exists, false);

  // An email added before the client opens an app account still links the bookings.
  const email = "ion-later@example.com";
  const withEmail = await save({ email });
  assert.equal(withEmail.status, 200, JSON.stringify(withEmail.body));
  const owner = await guestOf(email);
  const mine = await call("GET", "/v1/bookings?tab=upcoming", owner);
  assert.ok(mine.body.items.some((item) => item.id === created.body.booking.id));
  const linked = await save({ email: "" });
  assert.equal(linked.status, 400, JSON.stringify(linked.body));
  assert.equal((await load()).email, email);
  // The other fields stay optional for a linked client.
  assert.equal((await save({ lastName: "Ionescu" })).status, 200);

  const quote = (await call("POST", "/v1/quotes", owner, {
    arrival: day(262) + "T10:00", departure: day(263) + "T10:00", applyBenefit: false,
  })).body.quote;
  const request = (patch) => call("POST", "/v1/bookings/requests", owner, {
    ...input, licensePlate: "IS 63 ION", arrival: quote.arrival, departure: quote.departure,
    customerDetails: { ...staffDetails("Ion Ionescu", email), ...patch },
    configRevision: quote.configRevision, benefitRevision: quote.benefitRevision, expiresAt: quote.expiresAt,
  });
  for (const field of Object.keys(blank))
    assert.equal((await request({ [field]: "" })).status, 400, field);
  const me = (await call("GET", "/v1/me", owner)).body.profile;
  assert.equal((await call("PATCH", "/v1/me", owner, {
    savedBilling: contact.savedBilling, expectedRevision: me.revision,
  })).status, 400);
  assert.equal((await request({})).status, 200);
});

test("administrator can permanently delete a booking and resume a mobile customer cascade", async () => {
  const db = getFirestore();
  const linked = await guestOf("deletion-check@example.com");
  await getAuth().createUser({ uid: linked.uid });
  const cid = `guest_${linked.uid}`;
  const client = db.doc(`customers/${cid}`);
  await client.set({ id: cid, ownerUid: linked.uid, revision: 1, name: "Client test",
    phone: "0700000000", email: "deletion-check@example.com", reservationCount: 1, points: 15 });
  const arrival = day(10) + "T10:00", departure = day(11) + "T10:00";
  const record = (code, patch) => ({ code, revision: 1, customerId: cid, ownerUid: linked.uid,
    bookingStatus: "confirmed", movementStatus: "waiting", paymentStatus: "unpaid",
    arrivalAt: localInstant(arrival), departureAt: localInstant(departure),
    arrivalDay: day(10), departureDay: day(11), ...patch });
  const parked = db.doc("bookings/delete-parked");
  await parked.set(record("TEST-PARKED", { movementStatus: "parked", loyaltyAwarded: true, loyaltyPoints: 5 }));
  const stats = db.doc("liveStats/parking");
  const parkedBefore = (await stats.get()).get("parked") || 0;
  await stats.set({ parked: parkedBefore + 1 }, { merge: true });
  await parked.collection("audit").doc("1").set({ action: "arrive" });
  await db.doc("movements/delete-parked_arrival").set({ bookingId: parked.id });
  await db.doc("jobs/delete-parked_departure").set({ bookingId: parked.id });
  await client.collection("loyaltyLedger").doc("test").set({ bookingId: parked.id });
  const inbox = db.doc(`users/${staff.uid}/meta/notifications`);
  await inbox.set({ unread: 1, sequence: 999, readThrough: 998 });
  await db.doc(`users/${staff.uid}/notifications/delete-test`).set({ bookingId: parked.id, sequence: 999 });
  await db.doc("idempotency/delete-test").set({ fingerprint: "old", result: { booking: { id: parked.id } } });
  const route = "/v1/admin/bookings/delete-parked";
  assert.equal((await call("GET", route + "/deletion-preview", operator)).status, 403);
  const preview = await call("GET", route + "/deletion-preview", staff);
  await parked.update({ revision: 2 });
  const remove = (path, token, as = staff) => call("POST", path + "/delete", as, { token });
  assert.equal((await remove(route, preview.body.token)).status, 409);
  const fresh = await call("GET", route + "/deletion-preview", staff);
  assert.equal((await remove(route, fresh.body.token, operator)).status, 403);
  assert.equal((await call("POST", route + "/delete", staff, {
    token: fresh.body.token,
    confirmation: "ȘTERGE",
  })).body.done, true);
  assert.equal((await remove(route, fresh.body.token)).body.done, true);
  assert.equal((await stats.get()).get("parked"), parkedBefore);
  assert.equal((await client.get()).get("points"), 10);
  assert.equal((await client.get()).get("reservationCount"), 0);
  assert.equal((await inbox.get()).get("unread"), 0);
  for (const ref of [parked, parked.collection("audit").doc("1"),
    db.doc("jobs/delete-parked_departure"), db.doc("movements/delete-parked_arrival"),
    client.collection("loyaltyLedger").doc("test"), db.doc(`users/${staff.uid}/notifications/delete-test`)])
    assert.equal((await ref.get()).exists, false, ref.path);
  assert.equal((await db.doc("idempotency/delete-test").get()).get("result"), undefined);

  const cascade = "/v1/admin/customers/" + cid;
  const paid = db.doc("bookings/delete-online");
  await paid.set(record("TEST-ONLINE", { paymentStatus: "paid_online" }));
  const blocked = await call("GET", cascade + "/deletion-preview", staff);
  assert.equal(blocked.body.blockedBookings.length, 1);
  assert.equal(blocked.body.blockedBookings[0].paymentNeedsReview, true); // informational only: never blocks deletion
  for (let index = 0; index < 11; index++)
    await db.doc(`bookings/delete-cascade-${index}`).set(record("TEST-CASCADE", { bookingStatus: "requested" }));
  const cascadePreview = await call("GET", cascade + "/deletion-preview", staff);
  assert.equal(cascadePreview.body.bookingCount, 12);
  assert.equal(cascadePreview.body.customer.hasMobileAccount, true);
  assert.equal((await remove(cascade, cascadePreview.body.token)).body.done, false);
  assert.equal((await call("GET", "/v1/me", linked)).status, 401);
  assert.equal((await call("GET", cascade + "/deletion-preview", staff)).body.resume, true);
  const auth = getAuth();
  const originalDelete = auth.deleteUser;
  auth.deleteUser = async () => { throw new Error("Temporary Auth failure"); };
  try {
    assert.equal((await remove(cascade, cascadePreview.body.token)).status, 503);
    assert.equal((await client.get()).get("deletionInProgress"), true);
  } finally {
    auth.deleteUser = originalDelete;
  }
  assert.equal((await remove(cascade, cascadePreview.body.token)).body.done, true);
  assert.equal((await client.get()).exists, false);
  assert.equal((await db.doc(`users/${linked.uid}`).get()).exists, false);
  assert.equal((await db.collection("bookings").where("customerId", "==", cid).get()).empty, true);
  assert.equal((await db.collection("guestSessions").where("uid", "==", linked.uid).get()).empty, true);
  assert.equal((await db.collection("emailIdentities").where("uid", "==", linked.uid).get()).empty, true);
  await assert.rejects(getAuth().getUser(linked.uid), { code: "auth/user-not-found" });
});

test("mobile update policy is public, audited, and editable only by administrators", async () => {
  const path = "/v1/mobile-update";
  const adminPath = "/v1/admin/mobile-update";
  const defaults = (await call("GET", path)).body.policy;
  assert.equal(defaults.revision, 0);
  assert.equal(defaults.ios.enabled, false);
  assert.equal(defaults.android.enabled, false);

  const update = {
    ...defaults,
    ios: { enabled: true, minimumBuild: "12.3", storeUrl: "https://apps.apple.com/ro/app/parcare/id123456789" },
  };
  assert.equal((await call("PUT", adminPath, null, update)).status, 401);
  assert.equal((await call("PUT", adminPath, operator, update)).status, 403);
  for (const ios of [
    { ...update.ios, minimumBuild: "" },
    { ...update.ios, storeUrl: "https://apps.apple.com.example.org/app/id123456789" },
  ]) assert.equal((await call("PUT", adminPath, staff, { ...update, ios })).status, 400);
  const android = { enabled: true, minimumBuild: "20", storeUrl: "https://play.google.com/store/apps/details?id=another.app" };
  assert.equal((await call("PUT", adminPath, staff, { ...update, android })).status, 400);

  const saved = await call("PUT", adminPath, staff, update);
  assert.equal(saved.status, 200);
  assert.deepEqual((await call("GET", path)).body.policy, { ...update, revision: 1 });
  assert.equal((await call("PUT", adminPath, staff, update)).status, 409);
  const off = { ...saved.body.policy, ios: { ...update.ios, enabled: false } };
  assert.equal((await call("PUT", adminPath, staff, off)).status, 200);
  assert.deepEqual((await call("GET", path)).body.policy, { ...off, revision: 2 });
  const audit = await getFirestore().collection("configurationAudit").where("action", "==", "mobile-update").get();
  assert.equal(audit.size, 2);
  assert.ok(audit.docs.every(doc => doc.get("actorUid") === staff.uid));
});
