// Run with: npm run test:woocommerce (Node 22.18 or newer reads the TypeScript files directly).
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".")) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
});
const { mapWooOrder, validSignature } = await import("../lib/woocommerce.ts");
const { POST } = await import("../app/api/integrations/woocommerce/route.ts");

const SECRET = "local-webhook-secret";
const now = new Date("2027-01-10T09:00:00Z");
const metaOf = (values) => Object.entries(values).map(([key, value], index) => ({ id: index + 1, key, value }));
const meta = {
  _parking_date_in: "2027-01-15",
  _parking_date_out: "2027-01-18",
  _parking_days: 4,
  "_wc_billing/thwcfe-block/nr_inmatriculare": "IS00XYZ",
  "_wc_billing/thwcfe-block/ora_decolare": "14.30",
  "_wc_billing/thwcfe-block/ora_aterizare": "18:45",
  "_wc_billing/thwcfe-block/nr_persoane": "2",
};
const woo = (extra = {}, extraMeta = {}) => ({
  id: 999001, number: "999001", status: "processing", currency: "RON", total: "150.00",
  date_modified_gmt: "2027-01-10T08:00:00", date_paid_gmt: "2027-01-10T08:00:00",
  payment_method: "cod", payment_method_title: "Plata la parcare", customer_note: "Ajung cu copii",
  billing: { first_name: "Ana", last_name: "Popescu", email: "ana@example.com", phone: "0700123456", country: "RO", company: "", city: "" },
  meta_data: metaOf({ ...meta, ...extraMeta }), ...extra,
});

test("pay-at-parking order maps to an unpaid booking, although WooCommerce dates its payment", () => {
  const { order } = mapWooOrder(woo(), now);
  assert.deepEqual(order, {
    orderId: "999001", orderNumber: "999001", modifiedAt: "2027-01-10T08:00:00.000Z", state: "active", reason: "",
    booking: {
      firstName: "Ana", lastName: "Popescu", email: "ana@example.com", phone: "0700123456",
      licensePlate: "IS00XYZ", numberOfPersons: 2, arrivalDay: "2027-01-15", departureDay: "2027-01-18",
      takeoff: "14.30", landing: "18:45",
      address: "", country: "România", city: "", postalCode: "",
      notes: "Ajung cu copii", paymentMethod: "at_parking", paid: false, totalBani: 15000, refundedBani: 0,
    },
  });
});

test("card order counts only once it is paid", () => {
  const card = { payment_method: "netopiapayments" };
  const { order } = mapWooOrder(woo(card), now);
  assert.equal(order.booking.paid, true);
  assert.equal(order.booking.paymentMethod, "online");
  assert.deepEqual(mapWooOrder(woo({ ...card, date_paid_gmt: null }), now), { ignored: "awaiting-payment" });
  for (const status of ["pending", "on-hold", "checkout-draft"])
    assert.deepEqual(mapWooOrder(woo({ ...card, status }), now), { ignored: `status-${status}` });
});

test("cancelled, refunded and failed orders are sent as cancelled", () => {
  for (const status of ["cancelled", "refunded", "failed"]) {
    const { order } = mapWooOrder(woo({ status }), now);
    assert.equal(order.state, "cancelled");
    assert.equal(order.booking, null);
    assert.ok(order.reason);
  }
});

test("orders for other products are ignored, in any language of the site", () => {
  assert.deepEqual(mapWooOrder(woo({ meta_data: [] }), now), { ignored: "not-a-parking-order" });
  for (const product_id of [72, 102, 103]) assert.ok(mapWooOrder(woo({ line_items: [{ product_id }] }), now).order.booking);
});

test("the checkout fields are found in any section, and a one-day stay is valid", () => {
  for (const section of ["billing", "shipping", "other"]) {
    const { order } = mapWooOrder(woo({ meta_data: metaOf({
      _parking_date_in: "2027-01-15", _parking_date_out: "2027-01-15",
      [`_wc_${section}/thwcfe-block/nr_inmatriculare`]: "IS 11 SEC",
    }) }), now);
    assert.equal(order.booking.licensePlate, "IS 11 SEC");
    assert.deepEqual([order.booking.arrivalDay, order.booking.departureDay], ["2027-01-15", "2027-01-15"]);
    assert.deepEqual([order.booking.takeoff, order.booking.landing], ["", ""]);
    assert.equal(order.booking.numberOfPersons, 1);
  }
});

test("an upcoming order that cannot be read goes to the staff; an old one is ignored", () => {
  const cases = [
    [{ _parking_date_out: "2027-01-14" }, /înaintea datei de intrare/],
    [{ _parking_date_in: "15.01.2027" }, /nu pot fi citite/],
    [{ _parking_date_in: "" }, /nu pot fi citite/],
  ];
  for (const [change, reason] of cases) {
    const { order } = mapWooOrder(woo({}, change), now);
    assert.equal(order.booking, null);
    assert.match(order.reason, reason);
  }
  assert.match(mapWooOrder(woo({ total: "abc" }), now).order.reason, /Totalul/);
  assert.match(mapWooOrder(woo({ currency: "EUR" }), now).order.reason, /Totalul/);
  assert.deepEqual(
    mapWooOrder(woo({ status: "completed", total: "abc" }, { _parking_date_in: "2027-01-02", _parking_date_out: "2027-01-09" }), now),
    { ignored: "old-order" },
  );
});

const sign = (raw, secret = SECRET) => createHmac("sha256", secret).update(raw).digest("base64");
test("the signature covers the exact body", () => {
  const raw = JSON.stringify(woo());
  assert.equal(validSignature(raw, sign(raw), SECRET), true);
  assert.equal(validSignature(raw + " ", sign(raw), SECRET), false);
  assert.equal(validSignature(raw, sign(raw, "other"), SECRET), false);
  assert.equal(validSignature(raw, "", SECRET), false);
});

const realFetch = globalThis.fetch, realInfo = console.info;
let calls, answers, logs;
beforeEach(() => {
  Object.assign(process.env, { WOOCOMMERCE_WEBHOOK_SECRET: SECRET, IASI_INTEGRATION_KEY: "key", NEXT_PUBLIC_IASI_API_BASE_URL: "http://api.test" });
  calls = []; answers = []; logs = [];
  console.info = (line) => logs.push(line);
  globalThis.fetch = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
    const answer = answers.shift() ?? { status: 200, body: { result: "created", code: "IAS-TEST" } };
    if (answer instanceof Error) throw answer;
    return Response.json(answer.body ?? {}, { status: answer.status });
  };
});
afterEach(() => { globalThis.fetch = realFetch; console.info = realInfo; });
const post = (raw, signature = sign(raw)) => POST(new Request("http://site.test/api/integrations/woocommerce", {
  method: "POST", body: raw, headers: signature ? { "X-WC-Webhook-Signature": signature } : {},
}));
// Far enough ahead for the real clock the route uses.
const upcoming = () => JSON.stringify(woo({}, { _parking_date_in: "2099-01-15", _parking_date_out: "2099-01-18" }));

test("webhook: accepts the unsigned ping, refuses anything else without a valid signature", async () => {
  assert.equal((await post("webhook_id=5", "")).status, 200);
  assert.equal((await post(upcoming(), "")).status, 401);
  assert.equal((await post(upcoming(), sign(upcoming(), "wrong"))).status, 401);
  assert.equal((await post("webhook_id=5&x=1", "")).status, 401);
  assert.equal((await post("not json")).status, 400);
  assert.equal(calls.length, 0);
  delete process.env.WOOCOMMERCE_WEBHOOK_SECRET;
  assert.equal((await post(upcoming())).status, 503);
});

test("webhook: forwards the mapped order with the integration key and logs no client data", async () => {
  const response = await post(upcoming());
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), { result: "created", code: "IAS-TEST" });
  assert.equal(calls[0].url, "http://api.test/v1/integrations/website/bookings");
  assert.equal(calls[0].headers["X-Client-Authorization"], "Integration key");
  assert.equal(calls[0].body.booking.arrivalDay, "2099-01-15");
  assert.equal(/Ana|Popescu|0700|IS00XYZ|example\.com/.test(logs.join()), false);
  const other = await post(JSON.stringify(woo({ meta_data: [] })));
  assert.deepEqual(await other.json(), { result: "ignored", reason: "not-a-parking-order" });
  assert.equal(calls.length, 1);
});

test("webhook: retries an unavailable API, then reports the failure", async () => {
  answers = [{ status: 503 }, new Error("network")];
  assert.equal((await post(upcoming())).status, 201);
  assert.equal(calls.length, 3);
  answers = [{ status: 503 }, { status: 503 }, { status: 503 }];
  assert.equal((await post(upcoming())).status, 502);
  assert.equal(calls.length, 6);
  answers = [{ status: 401 }];
  assert.equal((await post(upcoming())).status, 502);
  assert.equal(calls.length, 7);
});

test("webhook: an order the API refuses is handed to the staff", async () => {
  answers = [{ status: 400 }, { status: 200, body: { result: "attention" } }];
  const response = await post(upcoming());
  assert.equal(response.status, 202);
  assert.deepEqual(await response.json(), { result: "attention" });
  assert.equal(calls[1].body.booking, null);
  assert.match(calls[1].body.reason, /manual/);
});

test("webhook: the status code tells a saved booking from everything else", async () => {
  for (const [result, status] of [["created", 201], ["attention", 202], ["updated", 200], ["unchanged", 200], ["cancelled", 200], ["ignored", 200]]) {
    answers = [{ status: 200, body: { result } }];
    assert.equal((await post(upcoming())).status, status, result);
  }
});

test("webhook: a signed error instead of an order is reported, not accepted in silence", async () => {
  for (const body of [{ code: "woocommerce_rest_cannot_view", message: "Sorry" }, null, []]) {
    assert.equal((await post(JSON.stringify(body))).status, 422);
  }
  assert.equal(calls.length, 0);
});

test("partial refunds travel with the order", () => {
  const { order } = mapWooOrder(woo({ refunds: [{ id: 1, total: "-50.00" }, { id: 2, total: "-10.50" }] }), now);
  assert.equal(order.booking.refundedBani, 6050);
});
