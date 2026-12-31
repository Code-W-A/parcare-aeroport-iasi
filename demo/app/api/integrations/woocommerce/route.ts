import type { WebsiteOrder, WebsiteOrderResult } from "../../../../lib/foundation-contracts";
import { mapWooOrder, validSignature, type WooOrder } from "../../../../lib/woocommerce";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// WooCommerce waits up to 60 seconds and never sends a failed delivery again.
export const maxDuration = 60;

const attempts = 3;
/** WooCommerce logs only the status code, so it tells whether a booking was really saved. */
const statusOf = { created: 201, attention: 202 } as Partial<Record<WebsiteOrderResult["result"], number>>;
const reply = (status: number, body: Record<string, unknown>) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
// Order numbers and outcomes only: no client data in the logs.
const log = (entry: Record<string, unknown>) =>
  console.info(JSON.stringify({ event: "woocommerce_order", ...entry }));

async function save(order: WebsiteOrder): Promise<{ status: number; result?: WebsiteOrderResult }> {
  let status = 503;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetch(`${process.env.NEXT_PUBLIC_IASI_API_BASE_URL}/v1/integrations/website/bookings`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Client-Authorization": `Integration ${process.env.IASI_INTEGRATION_KEY}`,
        },
        body: JSON.stringify(order),
        cache: "no-store",
        signal: AbortSignal.timeout(15_000),
      });
      status = response.status;
      if (response.ok) return { status, result: await response.json() };
      if (status < 500 && status !== 429) return { status };
    } catch {
      status = 503;
    }
    if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
  }
  return { status };
}

export async function POST(request: Request) {
  const secret = process.env.WOOCOMMERCE_WEBHOOK_SECRET;
  if (!secret || !process.env.IASI_INTEGRATION_KEY || !process.env.NEXT_PUBLIC_IASI_API_BASE_URL)
    return reply(503, { error: "Integrarea cu site-ul nu este configurată." });
  const raw = await request.text();
  // Sent, unsigned, when the webhook is saved in WooCommerce. It carries no order.
  if (/^webhook_id=\d+$/.test(raw)) return reply(200, { ok: true });
  if (!validSignature(raw, request.headers.get("x-wc-webhook-signature") || "", secret))
    return reply(401, { error: "Semnătura nu este validă." });

  let woo: WooOrder;
  try {
    woo = JSON.parse(raw);
  } catch {
    return reply(400, { error: "Corpul cererii nu este JSON valid." });
  }
  // An error instead of an order: the WordPress account behind the webhook can no longer read orders.
  if (!woo?.id) return reply(422, { error: "Cererea nu conține o comandă." });
  const mapped = mapWooOrder(woo);
  if ("ignored" in mapped) {
    log({ orderId: woo.id, result: "ignored", reason: mapped.ignored });
    return reply(200, { result: "ignored", reason: mapped.ignored });
  }
  let saved = await save(mapped.order);
  // The API refuses the data itself: hand the order to the staff instead of losing it.
  if (saved.status === 400 && mapped.order.booking)
    saved = await save({ ...mapped.order, booking: null, reason: "Datele comenzii nu au putut fi citite automat. Adaugă rezervarea manual." });
  log({ orderId: mapped.order.orderId, status: saved.status, result: saved.result?.result, code: saved.result?.code });
  return saved.result ? reply(statusOf[saved.result.result] ?? 200, saved.result) : reply(502, { error: "Rezervarea nu a putut fi salvată." });
}
