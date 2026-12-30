import { z } from 'zod';

const id = z.string().min(1).max(255);
const text = z.unknown().transform((v) => (typeof v === 'string' && v.length <= 255 ? v : null));

/**
 * What is kept of a webhook event: its id, its type and the ids it mentions. They only say where
 * to look; the state itself is always read from Stripe (TM-09). No customer details, no amounts.
 */
export interface PaymentEventNote {
  id: string;
  type: string;
  createdAt: Date;
  objectId: string;
  ids: {
    checkoutRef: string | null;
    subscriptionId: string | null;
    customerId: string | null;
    paymentId: string | null;
    chargeId: string | null;
  };
}

const EventSchema = z.looseObject({
  id,
  type: z.string().min(1).max(100),
  created: z.number().int(),
  data: z.looseObject({ object: z.looseObject({ id }) }),
});

const Loose = z.looseObject({}).catch({});
const metaRef = (v: unknown) => text.parse(Loose.parse(v).checkoutId);

/** Reads a signed event body; null when it is not an event we can use. */
export function parseStripeEvent(rawBody: Buffer): PaymentEventNote | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return null;
  }
  const parsed = EventSchema.safeParse(json);
  if (!parsed.success) return null;
  const { id: eventId, type, created, data } = parsed.data;
  const o = data.object as Record<string, unknown> & { id: string };
  const details = Loose.parse(Loose.parse(o.parent).subscription_details);
  return {
    id: eventId,
    type,
    createdAt: new Date(created * 1000),
    objectId: o.id,
    ids: {
      checkoutRef:
        text.parse(o.client_reference_id) ?? metaRef(o.metadata) ?? metaRef(details.metadata),
      subscriptionId: type.startsWith('customer.subscription.')
        ? o.id
        : (text.parse(o.subscription) ?? text.parse(details.subscription)),
      customerId: text.parse(o.customer),
      paymentId: text.parse(o.payment_intent),
      chargeId: text.parse(o.charge),
    },
  };
}
