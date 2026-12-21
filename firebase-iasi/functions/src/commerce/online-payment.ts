import { Timestamp, getFirestore } from "firebase-admin/firestore";
import { ApiError } from "../access";
import { releaseOnlineHold, settleOnlinePayment } from "./service";
import {
  constructStripeEvent,
  stripeLiveMode,
  stripeGateway,
  type PaymentIntentView,
} from "./stripe-client";

const db = () => getFirestore();
const openStatus = new Set([
  "requires_payment_method",
  "requires_confirmation",
  "requires_action",
  "processing",
  "requires_capture",
]);

async function bookingForOwner(uid: string, bookingId: string) {
  const snap = await db().doc(`bookings/${bookingId}`).get();
  if (!snap.exists || snap.get("ownerUid") !== uid)
    throw new ApiError(404, "NOT_FOUND", "Rezervarea nu este disponibilă.");
  return snap;
}

export async function onlinePaymentView(uid: string, bookingId: string) {
  const snap = await bookingForOwner(uid, bookingId);
  const data = snap.data()!;
  return {
    payment: {
      status:
        data.bookingStatus === "pending_payment" ? "pending" : data.paymentStatus,
      amountBani: data.pricing.totalBani,
      bookingStatus: data.bookingStatus,
    },
  };
}

async function saveIntent(bookingId: string, intent: PaymentIntentView) {
  await db().doc(`bookings/${bookingId}`).update({ stripePaymentIntentId: intent.id });
  return intent;
}

export async function beginOnlinePayment(uid: string, bookingId: string) {
  const snap = await bookingForOwner(uid, bookingId);
  const data = snap.data()!;
  if (data.paymentMethod !== "online" || data.bookingStatus !== "pending_payment")
    throw new ApiError(409, "CONFLICT", "Rezervarea nu așteaptă plata online.");
  const hold = data.paymentHoldExpiresAt?.toMillis?.() || 0;
  if (hold <= Date.now()) {
    await expireOnlineHold(bookingId);
    throw new ApiError(
      409,
      "CONFLICT",
      "Intervalul de plată a expirat. Trimite din nou cererea.",
    );
  }
  const amount = data.pricing.totalBani as number;
  let intent: PaymentIntentView | undefined;
  if (data.stripePaymentIntentId)
    intent = await stripeGateway().retrievePaymentIntent(data.stripePaymentIntentId);
  if (!intent || intent.status === "canceled" || intent.amount !== amount) {
    intent = await saveIntent(
      bookingId,
      await stripeGateway().createPaymentIntent({
        amount,
        currency: "ron",
        metadata: { bookingId, project: "parcare-iasi" },
        idempotencyKey: `booking_${bookingId}_${amount}_${data.revision}_${intent?.status || "new"}`,
      }),
    );
  }
  if (intent.status === "succeeded") {
    await settleOnlinePayment(
      bookingId,
      {
        id: intent.id,
        amount: intent.amount,
        currency: intent.currency,
        livemode: intent.livemode,
      },
      `retrieve_${intent.id}`,
    );
    return { status: "paid_online" as const };
  }
  if (!openStatus.has(intent.status) || !intent.clientSecret)
    throw new ApiError(503, "UNAVAILABLE", "Plata online nu a putut fi pregătită.");
  return { status: "pending" as const, clientSecret: intent.clientSecret };
}

export async function expireOnlineHold(bookingId: string) {
  const snap = await db().doc(`bookings/${bookingId}`).get();
  if (!snap.exists || snap.get("bookingStatus") !== "pending_payment") return false;
  const intentId = snap.get("stripePaymentIntentId") as string | undefined;
  if (intentId) {
    const intent = await stripeGateway().retrievePaymentIntent(intentId);
    if (intent.status === "succeeded") {
      await settleOnlinePayment(
        bookingId,
        {
          id: intent.id,
          amount: intent.amount,
          currency: intent.currency,
          livemode: intent.livemode,
        },
        `expire_${intent.id}`,
      );
      return false;
    }
    if (intent.status === "processing") return false;
    await stripeGateway().cancelPaymentIntent(intentId).catch(() => undefined);
  }
  await releaseOnlineHold(bookingId);
  return true;
}

export async function expireOnlineHolds(limit = 20) {
  const due = await db()
    .collection("bookings")
    .where("bookingStatus", "==", "pending_payment")
    .where("paymentHoldExpiresAt", "<", Timestamp.now())
    .limit(limit)
    .get();
  let expired = 0;
  for (const doc of due.docs) if (await expireOnlineHold(doc.id)) expired++;
  return { expired };
}

export async function handleStripeWebhook(raw: Buffer, signature: string) {
  const event = constructStripeEvent(raw, signature);
  if (event.type !== "payment_intent.succeeded") return { received: true };
  const intent = event.data.object as {
    id: string;
    amount: number;
    currency: string;
    livemode: boolean;
    metadata?: { bookingId?: string; project?: string };
  };
  // The Stripe account is shared: only this parking's payments, in the key's mode, count.
  if (event.livemode !== stripeLiveMode() || intent.livemode !== stripeLiveMode())
    return { received: true, ignored: true };
  if (intent.metadata?.project !== "parcare-iasi" || !intent.metadata.bookingId)
    return { received: true, ignored: true };
  return {
    received: true,
    ...(await settleOnlinePayment(
      intent.metadata.bookingId,
      {
        id: intent.id,
        amount: intent.amount,
        currency: intent.currency,
        livemode: intent.livemode,
      },
      event.id,
    )),
  };
}
