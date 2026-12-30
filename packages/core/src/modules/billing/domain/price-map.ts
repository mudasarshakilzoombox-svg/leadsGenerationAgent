import { z } from 'zod';
import {
  BILLING_INTERVALS,
  type BillingIntervalKey,
  PACK_KEYS,
  type PackKey,
  PAID_PLAN_KEYS,
  type PaidPlanKey,
  type PlanChoice,
} from '@lga/contracts';
import { CREDIT_PACKS, PLAN_CATALOG_VERSION, PLANS } from '../../../platform/billing/plans.js';

/**
 * Which provider price stands for what we sell (ADR-0019, ADR-0069). The ids live in one JSON
 * file per environment; plans, amounts and limits always come from the catalog.
 */
export type PriceItem =
  | { type: 'PLAN' | 'SEAT' | 'MAILBOX'; planKey: PaidPlanKey; interval: BillingIntervalKey }
  | { type: 'PACK'; packKey: PackKey };

export function priceKey(item: PriceItem): string {
  return item.type === 'PACK'
    ? `pack:${item.packKey}`
    : `${item.type.toLowerCase()}:${item.planKey}:${item.interval}`;
}

/** Everything that needs a price, with its amount in cents per billing interval. */
export const PRICE_CATALOG: ReadonlyMap<string, { item: PriceItem; amountMinor: number }> = new Map(
  [
    ...PAID_PLAN_KEYS.flatMap((planKey) =>
      BILLING_INTERVALS.flatMap((interval) => {
        const plan = PLANS[planKey];
        const months = interval === 'ANNUAL' ? 12 : 1;
        const monthly = interval === 'ANNUAL' ? plan.prices.annualPerMonth : plan.prices.monthly;
        return [
          { item: { type: 'PLAN' as const, planKey, interval }, amountMinor: monthly * months },
          {
            item: { type: 'SEAT' as const, planKey, interval },
            amountMinor: plan.addOns.seat * months,
          },
          {
            item: { type: 'MAILBOX' as const, planKey, interval },
            amountMinor: plan.addOns.mailbox * months,
          },
        ];
      }),
    ),
    ...PACK_KEYS.map((packKey) => ({
      item: { type: 'PACK' as const, packKey },
      amountMinor: CREDIT_PACKS[packKey].price,
    })),
  ].map((e) => [priceKey(e.item), e] as const),
);

const PriceMapFileSchema = z.strictObject({
  /** PLAN_CATALOG_VERSION the prices were created from. */
  catalogVersion: z.number().int(),
  currency: z.string().length(3),
  prices: z.record(z.string(), z.string().min(1)),
  /** Old price ids still used by running subscriptions: id → catalog key. */
  legacy: z.record(z.string(), z.string()).default({}),
});
export type PriceMapFile = z.input<typeof PriceMapFileSchema>;

export class PriceMap {
  readonly version: number;
  readonly currency: string;
  private readonly byKey: ReadonlyMap<string, string>;
  private readonly byId: ReadonlyMap<string, PriceItem>;

  /** Throws a readable error unless the file covers the catalog exactly. */
  constructor(raw: unknown) {
    const parsed = PriceMapFileSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`Price map: ${z.prettifyError(parsed.error)}`);
    const file = parsed.data;
    if (file.catalogVersion !== PLAN_CATALOG_VERSION) {
      throw new Error(
        `Price map: made for plan catalog ${file.catalogVersion}, but this release uses ${PLAN_CATALOG_VERSION}. Run pnpm billing:prices.`,
      );
    }
    const missing = [...PRICE_CATALOG.keys()].filter((k) => !file.prices[k]);
    const unknown = [...Object.keys(file.prices), ...Object.values(file.legacy)].filter(
      (k) => !PRICE_CATALOG.has(k),
    );
    if (missing.length || unknown.length) {
      throw new Error(
        `Price map: missing [${missing.join(', ')}], unknown [${unknown.join(', ')}]`,
      );
    }
    const byId = new Map<string, PriceItem>();
    for (const [id, key] of [
      ...Object.entries(file.legacy),
      ...Object.entries(file.prices).map(([key, id]) => [id, key] as const),
    ]) {
      if (byId.has(id)) throw new Error(`Price map: ${id} is used twice`);
      byId.set(id, PRICE_CATALOG.get(key)!.item);
    }
    this.version = file.catalogVersion;
    this.currency = file.currency.toUpperCase();
    this.byKey = new Map(Object.entries(file.prices));
    this.byId = byId;
  }

  idOf(item: PriceItem): string {
    return this.byKey.get(priceKey(item))!;
  }

  itemOf(priceId: string): PriceItem | null {
    return this.byId.get(priceId) ?? null;
  }

  /** The lines of a plan with its add-ons; quantity 0 included only when asked. */
  lines(choice: PlanChoice): Array<{ priceId: string; quantity: number; type: PriceItem['type'] }> {
    const { planKey, interval } = choice;
    return [
      { type: 'PLAN' as const, quantity: 1 },
      { type: 'SEAT' as const, quantity: choice.extraSeats },
      { type: 'MAILBOX' as const, quantity: choice.extraMailboxes },
    ].map((l) => ({ ...l, priceId: this.idOf({ type: l.type, planKey, interval }) }));
  }

  /** Reads a subscription's lines back into a plan. Throws when a line is not ours. */
  choiceOf(lines: ReadonlyArray<{ priceId: string; quantity: number }>): PlanChoice {
    let plan: { planKey: PaidPlanKey; interval: BillingIntervalKey } | null = null;
    let extraSeats = 0;
    let extraMailboxes = 0;
    for (const line of lines) {
      if (line.quantity === 0) continue;
      const item = this.itemOf(line.priceId);
      if (!item || item.type === 'PACK') throw new Error(`Unknown price ${line.priceId}`);
      if (item.type === 'SEAT') extraSeats += line.quantity;
      else if (item.type === 'MAILBOX') extraMailboxes += line.quantity;
      else if (plan || line.quantity !== 1) throw new Error('More than one plan on a subscription');
      else plan = { planKey: item.planKey, interval: item.interval };
    }
    if (!plan) throw new Error('No plan on the subscription');
    return { ...plan, extraSeats, extraMailboxes };
  }
}

/** Fake mode: ids made from the catalog keys. */
export function fakePriceMap(): PriceMapFile {
  return {
    catalogVersion: PLAN_CATALOG_VERSION,
    currency: 'USD',
    prices: Object.fromEntries(
      [...PRICE_CATALOG.keys()].map((k) => [k, `price_fake_${k.replaceAll(':', '_')}`]),
    ),
  };
}
