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
          automatic_payment_methods: { enabled: true },
        },
        { idempotencyKey: input.idempotencyKey },
      );
      return view(intent);
    },
    async retrievePaymentIntent(id) {
      return view(await stripe.paymentIntents.retrieve(id));
    },
    async cancelPaymentIntent(id) {
      const intent = await stripe.paymentIntents.retrieve(id);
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
