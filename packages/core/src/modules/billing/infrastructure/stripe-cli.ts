/* eslint-disable no-console -- a command-line tool: its output is the report. */
// Two commands the owner runs with their own Stripe keys (ADR-0069, docs/OPS_SETUP.md):
//
//   pnpm billing:prices [--live]
//     Creates the products and prices of the plan catalog in the Stripe account and writes the
//     price map file. Safe to repeat: existing prices are found by their lookup key and reused.
//
//   pnpm billing:sandbox
//     Lives a plan's whole life in the Stripe sandbox (test keys only, no real money) with a test
//     clock: start, upgrade, planned downgrade, renewal, declined card, recovery, cancellation,
//     payment pages and the portal. Checks our reading of Stripe's real answers. Takes 5 to 10
//     minutes. It must pass before `realAdapter` is switched on for `stripe`.
//
// Keys come from the environment or .env (STRIPE_SECRET_KEY, STRIPE_PRICE_MAP_FILE) and are never
// printed. Output is object ids, amounts and pass/fail.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PlanChoice } from '@lga/contracts';
import { z } from 'zod';
import { PLAN_CATALOG_VERSION, PLANS } from '../../../platform/billing/plans.js';
import {
  type ChangedItem,
  type PaymentSubscription,
  type PaymentsPort,
  providerDefinition,
  ProviderError,
  ProviderHttp,
  ProviderHttpClient,
  stripeAdapter,
  toForm,
} from '../../integrations/index.js';
import { paidPeriod } from '../application/plan-credits.js';
import { type PriceItem, PRICE_CATALOG, PriceMap, type PriceMapFile } from '../domain/index.js';

const DEFAULT_FILE = (live: boolean) =>
  path.resolve(
    import.meta.dirname,
    '../../../../../..',
    `infra/stripe/prices.${live ? 'live' : 'test'}.json`,
  );

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function stripeHttp(key: string): ProviderHttp {
  const def = providerDefinition('stripe')!;
  return new ProviderHttp(
    new ProviderHttpClient({
      provider: 'stripe',
      hosts: def.hosts,
      userAgent: 'LeadGenAgent/1.0 (billing setup)',
    }),
    {
      provider: 'stripe',
      baseUrl: def.baseUrl,
      timeoutMs: 30_000,
      authHeaders: stripeAdapter.authHeaders(key),
      errorMessage: (b) => stripeAdapter.errorMessage(b),
      secrets: [key],
    },
  );
}

const WithId = z.looseObject({ id: z.string() });
const post = <T = { id: string }>(
  http: ProviderHttp,
  url: string,
  form: Record<string, unknown>,
  schema: z.ZodType<T> = WithId as unknown as z.ZodType<T>,
): Promise<T> => http.json({ method: 'POST', path: url, form: toForm(form), schema });

// ---------------------------------------------------------------- prices

function describe(item: PriceItem): { name: string; description: string } {
  if (item.type === 'PACK') {
    return {
      name: `Credit pack ${item.packKey.replace('pack_', '')}`,
      description: 'One-off credits',
    };
  }
  const plan = PLANS[item.planKey].name;
  if (item.type === 'PLAN') return { name: `${plan} plan`, description: `${plan} subscription` };
  return {
    name: `${plan}: extra ${item.type === 'SEAT' ? 'seat' : 'mailbox'}`,
    description: `Add-on of the ${plan} plan`,
  };
}

async function prices(http: ProviderHttp, file: string): Promise<void> {
  const Found = z.looseObject({
    data: z.array(
      z.looseObject({ id: z.string(), unit_amount: z.number().nullable(), currency: z.string() }),
    ),
  });
  const map: Record<string, string> = {};
  const products = new Map<string, string>();
  let created = 0;
  for (const [key, { item, amountMinor }] of PRICE_CATALOG) {
    const lookup = `lga_${PLAN_CATALOG_VERSION}_${key}`;
    const found = await http.json({
      method: 'GET',
      path: '/v1/prices',
      query: { 'lookup_keys[0]': lookup, active: 'true', limit: 1 },
      schema: Found,
    });
    const existing = found.data[0];
    if (existing) {
      if (existing.unit_amount !== amountMinor || existing.currency !== 'usd') {
        fail(`${key}: the price in Stripe differs from the catalog (${existing.id}).`);
      }
      map[key] = existing.id;
      continue;
    }
    const { name, description } = describe(item);
    let product = products.get(name);
    if (!product) {
      // The same id on a second run, so a half-finished run never doubles a product.
      const id = `lga_${PLAN_CATALOG_VERSION}_${name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`;
      try {
        product = (await http.json({ method: 'GET', path: `/v1/products/${id}`, schema: WithId }))
          .id;
      } catch (error) {
        if (!(error instanceof ProviderError) || error.httpStatus !== 404) throw error;
        // txcd_10103001: software as a service, business use. Stripe Tax needs it.
        product = (
          await post(http, '/v1/products', { id, name, description, tax_code: 'txcd_10103001' })
        ).id;
      }
      products.set(name, product);
    }
    const price = await post(http, '/v1/prices', {
      product,
      currency: 'usd',
      unit_amount: amountMinor,
      tax_behavior: 'exclusive',
      lookup_key: lookup,
      ...(item.type === 'PACK'
        ? {}
        : { recurring: { interval: item.interval === 'ANNUAL' ? 'year' : 'month' } }),
    });
    map[key] = price.id;
    created++;
  }
  const out: PriceMapFile = {
    catalogVersion: PLAN_CATALOG_VERSION,
    currency: 'USD',
    prices: map,
    legacy: legacyOf(file, map),
  };
  new PriceMap(out);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`${created} prices created, ${PRICE_CATALOG.size - created} already there.`);
  console.log(
    `Set this in the environment of the api and the worker:\nSTRIPE_PRICE_MAP_FILE=${file}`,
  );
}

/** Prices of an older catalog stay readable: running subscriptions keep them. */
function legacyOf(file: string, next: Record<string, string>): Record<string, string> {
  let old: PriceMapFile;
  try {
    old = JSON.parse(readFileSync(file, 'utf8')) as PriceMapFile;
  } catch {
    return {};
  }
  const legacy = { ...old.legacy };
  for (const [key, id] of Object.entries(old.prices)) {
    if (next[key] !== id && PRICE_CATALOG.has(key)) legacy[id] = key;
  }
  return legacy;
}

// ---------------------------------------------------------------- sandbox

async function sandbox(http: ProviderHttp, map: PriceMap): Promise<boolean> {
  const payments: PaymentsPort = stripeAdapter.payments!;
  const run = Date.now().toString(36);
  let n = 0;
  const key = () => `sandbox_${run}_${++n}`;
  let failed = 0;
  const check = (what: string, ok: boolean, detail: unknown = '') => {
    if (!ok) failed++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}${ok ? '' : `  ${JSON.stringify(detail)}`}`);
  };
  const step = async (what: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (error) {
      failed++;
      const e = error instanceof ProviderError ? `${error.kind} ${error.providerMessage}` : error;
      console.log(`FAIL  ${what}  ${String(e)}`);
    }
  };
  const starter: PlanChoice = {
    planKey: 'starter',
    interval: 'MONTHLY',
    extraSeats: 1,
    extraMailboxes: 0,
  };
  const growth: PlanChoice = { ...starter, planKey: 'growth' };
  const lines = (c: PlanChoice) => map.lines(c).filter((l) => l.quantity > 0);
  const ref = { workspaceId: `sandbox-${run}`, checkoutId: `sandbox-${run}` };

  const DAY = 86_400;
  let time = Math.floor(Date.now() / 1000);
  const Clock = z.looseObject({ id: z.string(), status: z.string() });
  const clock = await post(
    http,
    '/v1/test_helpers/test_clocks',
    { frozen_time: time, name: `lga ${run}` },
    Clock,
  );
  const advance = async (to: number) => {
    time = to;
    const base = `/v1/test_helpers/test_clocks/${clock.id}`;
    await post(http, `${base}/advance`, { frozen_time: to }, Clock);
    for (let i = 0; i < 100; i++) {
      const c = await http.json({ method: 'GET', path: base, schema: Clock });
      if (c.status === 'ready') return;
      if (c.status !== 'advancing') throw new Error(`Test clock: ${c.status}`);
      await sleep(3_000);
    }
    throw new Error('The test clock did not get there in 5 minutes');
  };
  /** The change items BillingService sends: existing lines keep their id. */
  const changes = (sub: PaymentSubscription, to: PlanChoice): ChangedItem[] => {
    const typeOf = (priceId: string) => map.itemOf(priceId)?.type;
    return map.lines(to).flatMap((l) => {
      const itemId = sub.items.find((i) => typeOf(i.priceId) === l.type)?.itemId ?? null;
      return itemId || l.quantity > 0 ? [{ ...l, itemId }] : [];
    });
  };

  try {
    const customer = (
      await post(http, '/v1/customers', {
        test_clock: clock.id,
        payment_method: 'pm_card_visa',
        invoice_settings: { default_payment_method: 'pm_card_visa' },
        address: { country: 'US', postal_code: '94107', state: 'CA' },
      })
    ).id;
    const { id } = await post(http, '/v1/subscriptions', {
      customer,
      items: lines(starter).map((l) => ({ price: l.priceId, quantity: l.quantity })),
      metadata: ref,
      automatic_tax: { enabled: true },
    });
    const get = () => payments.getSubscription(http, id);
    const period = async () => paidPeriod(await payments.paidInvoices(http, id), map);

    await step('start', async () => {
      const sub = await get();
      check('a new plan reads as active', sub.status === 'ACTIVE', sub.status);
      check('it reads back as the plan that was bought', same(map.choiceOf(sub.items), starter));
      check('it names our workspace', sub.ref.workspaceId === ref.workspaceId, sub.ref);
      const paid = await period();
      check('its first invoice pays the period', paid?.planKey === 'starter', paid);
      check('the paid period is the plan period', paid?.end.getTime() === sub.periodEnd.getTime());
    });

    await step('upgrade', async () => {
      await advance(time + 10 * DAY);
      const sub = await get();
      const items = changes(sub, growth);
      const quote = await payments.previewChange(http, {
        subscriptionId: id,
        items,
        pricedAt: time,
      });
      check('an upgrade has a price', quote.dueNowMinor > 0, quote);
      const after = await payments.changeNow(http, key(), {
        subscriptionId: id,
        items,
        pricedAt: time,
      });
      check('the upgrade applies at once', same(map.choiceOf(after.items), growth), after.items);
      const invoice = await payments.getInvoice(http, after.latestInvoiceId!);
      check('it costs what was shown', invoice.amountPaidMinor === quote.dueNowMinor, invoice);
      check(
        'its lines are read as prorations',
        invoice.lines.length > 0 && invoice.lines.every((l) => l.proration),
        invoice.lines,
      );
      check('the paid period is still the first one', (await period())?.planKey === 'starter');
    });

    await step('declined upgrade', async () => {
      await card(http, customer, 'pm_card_chargeCustomerFail');
      const more = { ...growth, extraSeats: 3 };
      const after = await payments.changeNow(http, key(), {
        subscriptionId: id,
        items: changes(await get(), more),
        pricedAt: time,
      });
      check('a declined upgrade is only pending', after.hasPendingUpdate, after);
      check('and the plan stays', same(map.choiceOf(after.items), growth));
      const open = await payments.getInvoice(http, after.latestInvoiceId!);
      check('its invoice has a page to pay', open.payUrl !== null && open.status === 'OPEN', open);
      await card(http, customer, 'pm_card_visa');
      await post(http, `/v1/invoices/${open.id}/pay`, {});
      const paid = await get();
      check('it applies once it is paid', same(map.choiceOf(paid.items), more), paid.items);
      await payments.changeNow(http, key(), {
        subscriptionId: id,
        items: changes(paid, growth),
        pricedAt: time,
      });
    });

    await step('planned downgrade', async () => {
      const plan = async () =>
        payments.changeAtPeriodEnd(http, key(), {
          subscription: await get(),
          lines: map.lines(starter),
          yearly: false,
        });
      const first = await plan();
      await payments.releaseSchedule(http, key(), first);
      check('a planned change can be undone', (await get()).scheduleId === null);
      const second = await plan();
      const planned = await get();
      check('a planned change is seen', planned.scheduleId === second, planned.scheduleId);
      check('and changes nothing yet', same(map.choiceOf(planned.items), growth));
      await advance(Math.floor(planned.periodEnd.getTime() / 1000) + 2 * 3600);
      const after = await get();
      check('it applies at the period end', same(map.choiceOf(after.items), starter), after.items);
      check('it still names our workspace', after.ref.workspaceId === ref.workspaceId, after.ref);
      const paid = await period();
      check('the renewal pays the new plan', paid?.planKey === 'starter', paid);
      check('for the new period', paid?.start.getTime() === after.periodStart.getTime(), paid);
      if (after.scheduleId) await payments.releaseSchedule(http, key(), after.scheduleId);
    });

    await step('failed renewal', async () => {
      await card(http, customer, 'pm_card_chargeCustomerFail');
      const end = Math.floor((await get()).periodEnd.getTime() / 1000);
      await advance(end + 2 * 3600);
      const late = await get();
      check('a declined renewal is past due', late.status === 'PAST_DUE', late.status);
      const open = await payments.getInvoice(http, late.latestInvoiceId!);
      check('with an attempt on the invoice', open.attempts > 0 && open.status === 'OPEN', open);
      await card(http, customer, 'pm_card_visa');
      await post(http, `/v1/invoices/${open.id}/pay`, {});
      check('paying it makes the plan active', (await get()).status === 'ACTIVE');
      check(
        'and pays the period',
        (await period())?.start.getTime() === late.periodStart.getTime(),
      );
    });

    await step('cancel', async () => {
      const stopping = await payments.setCancelAtPeriodEnd(http, key(), id, true);
      check('a cancelled plan has an end date', stopping.cancelAt !== null, stopping);
      const kept = await payments.setCancelAtPeriodEnd(http, key(), id, false);
      check('it can be kept', kept.cancelAt === null, kept);
      await payments.setCancelAtPeriodEnd(http, key(), id, true);
      await advance(Math.floor(stopping.periodEnd.getTime() / 1000) + 3600);
      const over = await get();
      check('it ends at the period end', over.status === 'CANCELED' && over.endedAt !== null, over);
    });

    await step('payment pages', async () => {
      for (const mode of ['SUBSCRIPTION', 'PACK'] as const) {
        const page = await payments.createCheckout(http, key(), {
          mode,
          lines:
            mode === 'PACK'
              ? [{ priceId: map.idOf({ type: 'PACK', packKey: 'pack_1k' }), quantity: 1 }]
              : lines(starter),
          ref,
          customerId: null,
          successUrl: 'https://example.com/ok',
          cancelUrl: 'https://example.com/back',
          expiresAt: new Date(Date.now() + 3_600_000),
        });
        check(`a payment page opens (${mode.toLowerCase()})`, page.url !== null, page);
        check('it names our checkout', page.ref.checkoutId === ref.checkoutId, page.ref);
        const closed = await payments.expireCheckout(http, key(), page.id);
        check('and can be closed', closed.status === 'EXPIRED', closed.status);
      }
      const portal = await payments.createPortal(http, key(), {
        customerId: customer,
        returnUrl: 'https://example.com/back',
      });
      check('the portal opens', portal.url.startsWith('https://'));
    });
  } finally {
    // Removes the test customer and its plan too.
    await http
      .json({
        method: 'DELETE',
        path: `/v1/test_helpers/test_clocks/${clock.id}`,
        schema: z.unknown(),
      })
      .catch(() => console.log(`Note: delete the test clock ${clock.id} in the dashboard.`));
  }
  console.log(failed ? `\n${failed} checks failed.` : '\nEverything passed.');
  return failed === 0;
}

const same = (a: PlanChoice, b: PlanChoice) =>
  a.planKey === b.planKey &&
  a.interval === b.interval &&
  a.extraSeats === b.extraSeats &&
  a.extraMailboxes === b.extraMailboxes;

async function card(http: ProviderHttp, customer: string, method: string): Promise<void> {
  const attached = await post(http, `/v1/payment_methods/${method}/attach`, { customer });
  await post(http, `/v1/customers/${customer}`, {
    invoice_settings: { default_payment_method: attached.id },
  });
}

// ---------------------------------------------------------------- main

const [command, ...flags] = process.argv.slice(2);
const live = flags.includes('--live');
const secret = process.env.STRIPE_SECRET_KEY;
if (command !== 'prices' && command !== 'sandbox') {
  fail('Usage: pnpm billing:prices [--live]   or   pnpm billing:sandbox');
}
if (!secret) fail('Set STRIPE_SECRET_KEY in .env first (docs/OPS_SETUP.md).');
if (live ? command === 'sandbox' : !/^(sk|rk)_test_/.test(secret)) {
  fail(
    command === 'sandbox'
      ? 'The sandbox run works with a test key only.'
      : 'This is not a test key. Add --live to create the real prices.',
  );
}
const file = process.env.STRIPE_PRICE_MAP_FILE || DEFAULT_FILE(live);
const http = stripeHttp(secret);
try {
  if (command === 'prices') {
    await prices(http, file);
  } else {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      fail(`No price file at ${file}. Run pnpm billing:prices first.`);
    }
    process.exitCode = (await sandbox(http, new PriceMap(raw))) ? 0 : 1;
  }
} catch (error) {
  fail(
    error instanceof ProviderError
      ? `Stripe refused: ${error.kind} ${error.providerMessage ?? ''}`
      : String(error),
  );
}
