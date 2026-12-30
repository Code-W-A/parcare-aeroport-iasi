import { createHmac, timingSafeEqual } from "node:crypto";
import type { WebsiteOrder } from "./foundation-contracts";

/** The parts of a WooCommerce REST v3 order (what its webhooks send) that a booking needs. */
export type WooOrder = {
  id?: number;
  number?: string;
  status?: string;
  currency?: string;
  total?: string;
  date_modified_gmt?: string | null;
  date_paid_gmt?: string | null;
  payment_method?: string;
  payment_method_title?: string;
  customer_note?: string;
  billing?: Record<string, string | undefined>;
  meta_data?: { key?: string; value?: unknown }[];
};

export type MappedOrder = { order: WebsiteOrder } | { ignored: string };

const cancelReasons: Record<string, string> = {
  cancelled: "Comanda a fost anulată pe site.",
  refunded: "Comanda a fost rambursată pe site.",
  failed: "Plata comenzii a eșuat pe site.",
  trash: "Comanda a fost ștearsă de pe site.",
};

/** WooCommerce signs the exact bytes it sends: base64 HMAC-SHA256 with the webhook's secret. */
export function validSignature(raw: string, signature: string, secret: string) {
  const expected = createHmac("sha256", secret).update(raw, "utf8").digest();
  const presented = Buffer.from(signature, "base64");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

/** A checkout field: WooCommerce prefixes its key with the section the field is shown in. */
function field(meta: Map<string, string>, id: string) {
  for (const section of ["billing", "shipping", "other"]) {
    const value = meta.get(`_wc_${section}/${id}`);
    if (value) return value;
  }
  return "";
}

function countryName(code: string) {
  if (!/^[A-Z]{2}$/.test(code)) return "";
  return new Intl.DisplayNames(["ro"], { type: "region" }).of(code) || "";
}

/** Today in Iași, as YYYY-MM-DD. */
const localDay = (now: Date) => new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Bucharest" }).format(now);

export function mapWooOrder(woo: WooOrder, now = new Date()): MappedOrder {
  const meta = new Map<string, string>();
  for (const { key, value } of woo.meta_data || [])
    if (key && (typeof value === "string" || typeof value === "number")) meta.set(key, String(value).trim());
  const dateIn = meta.get("_parking_date_in") || "", dateOut = meta.get("_parking_date_out") || "";
  // Each language has its own product, so the dates identify a parking order, not the product.
  if (!woo.id || (!dateIn && !dateOut)) return { ignored: "not-a-parking-order" };

  const number = String(woo.number || woo.id);
  const modified = Date.parse(`${woo.date_modified_gmt || ""}Z`);
  const base = {
    orderId: String(woo.id),
    orderNumber: number,
    modifiedAt: new Date(Number.isNaN(modified) ? now : modified).toISOString(),
  };
  const status = woo.status || "";
  if (cancelReasons[status])
    return { order: { ...base, state: "cancelled", reason: cancelReasons[status], booking: null } };
  if (status !== "processing" && status !== "completed") return { ignored: `status-${status || "missing"}` };

  // WooCommerce fills the payment date for pay-at-parking orders too: only a card order is paid.
  const online = woo.payment_method === "netopiapayments";
  if (online && !woo.date_paid_gmt) return { ignored: "awaiting-payment" };

  const billing = woo.billing || {};
  const arrivalTime = field(meta, "parcare-iasi/ora-sosire"), departureTime = field(meta, "parcare-iasi/ora-plecare");
  const totalBani = Math.round(Number(woo.total) * 100);
  const isDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value);
  const isTime = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  const problem =
    !isDay(dateIn) || !isDay(dateOut) ? "Datele de intrare și ieșire nu pot fi citite."
    : !isTime(arrivalTime) || !isTime(departureTime) ? `Lipsește ora sosirii sau a plecării. Perioada: ${dateIn} – ${dateOut}. Adaugă rezervarea manual.`
    : `${dateOut}T${departureTime}` <= `${dateIn}T${arrivalTime}` ? `Plecarea (${dateOut} ${departureTime}) nu este după sosire (${dateIn} ${arrivalTime}).`
    : !(totalBani >= 0) || (woo.currency && woo.currency !== "RON") ? "Totalul comenzii nu poate fi citit."
    : "";
  if (problem) {
    // Orders older than the integration keep changing status on the site; only upcoming ones matter.
    if (isDay(dateOut) && dateOut < localDay(now)) return { ignored: "old-order" };
    return { order: { ...base, state: "active", reason: problem, booking: null } };
  }

  const takeoff = field(meta, "thwcfe-block/ora_decolare"), landing = field(meta, "thwcfe-block/ora_aterizare");
  const persons = Number.parseInt(field(meta, "thwcfe-block/nr_persoane"), 10);
  return {
    order: {
      ...base,
      state: "active",
      reason: "",
      booking: {
        firstName: billing.first_name || "",
        lastName: billing.last_name || "",
        email: billing.email || "",
        phone: billing.phone || "",
        licensePlate: field(meta, "thwcfe-block/nr_inmatriculare"),
        numberOfPersons: persons >= 1 && persons <= 1000 ? persons : 1,
        arrival: `${dateIn}T${arrivalTime}`,
        departure: `${dateOut}T${departureTime}`,
        address: [billing.address_1, billing.address_2].filter(Boolean).join(", "),
        country: countryName(billing.country || ""),
        city: billing.city || "",
        postalCode: billing.postcode || "",
        notes: [
          `Comanda site #${number}`,
          takeoff && `Decolare: ${takeoff}`,
          landing && `Aterizare: ${landing}`,
          billing.company && `Firmă: ${billing.company}`,
          !online && woo.payment_method !== "cod" && `Metodă de plată pe site: ${woo.payment_method_title || woo.payment_method || "necunoscută"}`,
          woo.customer_note,
        ].filter(Boolean).join(" · "),
        paymentMethod: online ? "online" : "at_parking",
        paid: online,
        totalBani,
      },
    },
  };
}
