import Stripe from "stripe";
import { ApiError } from "../access";

export type PaymentIntentView = {
  id: string;
  clientSecret: string | null;
  amount: number;
  currency: string;
  status: string;
  livemode: boolean;
  metadata: Record<string, string>;
};

export type StripeGateway = {
  createPaymentIntent(input: {
    amount: number;
    currency: string;
    metadata: Record<string, string>;
    idempotencyKey: string;
  }): Promise<PaymentIntentView>;
  retrievePaymentIntent(id: string): Promise<PaymentIntentView>;
  cancelPaymentIntent(id: string): Promise<void>;
};

let override: StripeGateway | null = null;

export function setStripeGateway(gateway: StripeGateway | null) {
  override = gateway;
}

export function stripeSecret() {
  return process.env.IASI_STRIPE_SECRET_KEY || process.env.STRIPE_SECRET_KEY || "";
}

/**
 * Whether the configured key is a live one (sk_live_ or a restricted rk_live_). Payments and
 * events must be in the same mode as the key; anything else is ignored.
 */
export function stripeLiveMode() {
  return /^(sk|rk)_live_/.test(stripeSecret());
}

/** The account is shared with other businesses: this labels the parking's payments. */
export const PAYMENT_DESCRIPTION = "Parcare Aeroport Iasi";
export const STATEMENT_SUFFIX = "PARCARE";

function missing(error: unknown) {
  return (error as { code?: string })?.code === "resource_missing";
}

export function stripeWebhookSecret() {
  return (
    process.env.IASI_STRIPE_WEBHOOK_SECRET || process.env.STRIPE_WEBHOOK_SECRET || ""
  );
}

export function paymentsConfigured() {
  return Boolean(override || stripeSecret());
}

function view(intent: Stripe.PaymentIntent): PaymentIntentView {
  return {
    id: intent.id,
    clientSecret: intent.client_secret,
    amount: intent.amount,
    currency: intent.currency,
    status: intent.status,
    livemode: intent.livemode,
    metadata: intent.metadata || {},
  };
}

function liveGateway(): StripeGateway {
  const key = stripeSecret();
  if (!key)
    throw new ApiError(503, "UNAVAILABLE", "Plata online nu este configurată.");
  const stripe = new Stripe(key);
  return {
    async createPaymentIntent(input) {
      const intent = await stripe.paymentIntents.create(
        {
          amount: input.amount,
          currency: input.currency,
          metadata: input.metadata,
          description: PAYMENT_DESCRIPTION,
          statement_descriptor_suffix: STATEMENT_SUFFIX,
          automatic_payment_methods: { enabled: true },
        },
        { idempotencyKey: input.idempotencyKey },
      );
      return view(intent);
    },
    async retrievePaymentIntent(id) {
      try {
        return view(await stripe.paymentIntents.retrieve(id));
      } catch (error) {
        // A payment started before the switch between test and live keys does not exist for
        // the new key: it can no longer be paid, so it counts as cancelled.
        if (!missing(error)) throw error;
        return { id, clientSecret: null, amount: 0, currency: "ron", status: "canceled", livemode: stripeLiveMode(), metadata: {} };
      }
    },
    async cancelPaymentIntent(id) {
      let intent: Stripe.PaymentIntent;
      try {
        intent = await stripe.paymentIntents.retrieve(id);
      } catch (error) {
        if (missing(error)) return;
        throw error;
      }
      if (intent.status === "canceled" || intent.status === "succeeded") return;
      await stripe.paymentIntents.cancel(id);
    },
  };
}

export function stripeGateway() {
  return override || liveGateway();
}

export function constructStripeEvent(raw: Buffer, signature: string) {
  const secret = stripeWebhookSecret();
  if (!secret || !stripeSecret())
    throw new ApiError(503, "UNAVAILABLE", "Plata online nu este configurată.");
  if (!signature)
    throw new ApiError(400, "VALIDATION_ERROR", "Semnătura plății lipsește.");
  try {
    return new Stripe(stripeSecret()).webhooks.constructEvent(raw, signature, secret);
  } catch {
    throw new ApiError(400, "VALIDATION_ERROR", "Semnătura plății nu este validă.");
  }
}
