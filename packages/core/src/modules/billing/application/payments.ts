import { readFileSync } from 'node:fs';
import { Inject, Injectable } from '@nestjs/common';
import type { BaseServerEnv } from '../../../config/env.js';
import { DomainError } from '../../../errors/domain-error.js';
import {
  FAKE_STRIPE_WEBHOOK_SECRET,
  type PaymentsPort,
  ProviderCaller,
  providerDefinition,
  ProviderError,
  type ProviderHttp,
} from '../../integrations/index.js';
import { fakePriceMap, PriceMap } from '../domain/index.js';

export interface PaymentsConfig {
  prices: PriceMap;
  webhookSecret: string;
}
/** null: payments are not set up on this server. */
export const PAYMENTS_CONFIG = Symbol('PAYMENTS_CONFIG');

/** Reads and checks the payment settings at start-up; throws a readable error when wrong. */
export function paymentsConfigFromEnv(
  env: Pick<
    BaseServerEnv,
    'INTEGRATIONS_MODE' | 'STRIPE_SECRET_KEY' | 'STRIPE_WEBHOOK_SECRET' | 'STRIPE_PRICE_MAP_FILE'
  >,
): PaymentsConfig | null {
  if (env.INTEGRATIONS_MODE === 'fake') {
    return { prices: new PriceMap(fakePriceMap()), webhookSecret: FAKE_STRIPE_WEBHOOK_SECRET };
  }
  const {
    STRIPE_SECRET_KEY: key,
    STRIPE_WEBHOOK_SECRET: secret,
    STRIPE_PRICE_MAP_FILE: file,
  } = env;
  if (!key || !secret || !file) return null;
  if (!/^(sk|rk)_test_/.test(key) && !providerDefinition('stripe')!.realAdapter) {
    throw new Error(
      'STRIPE_SECRET_KEY: only test keys work until `pnpm billing:sandbox` has passed (docs/LONG_LEAD_TASKS.md item 11)',
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error('STRIPE_PRICE_MAP_FILE: not a readable JSON file. Run `pnpm billing:prices`.');
  }
  return { prices: new PriceMap(raw), webhookSecret: secret };
}

/** The payment provider for the billing module: every call goes through ProviderCaller. */
@Injectable()
export class Payments {
  constructor(
    private readonly caller: ProviderCaller,
    @Inject(PAYMENTS_CONFIG) private readonly config: PaymentsConfig | null,
  ) {}

  get available(): boolean {
    return this.config !== null;
  }

  get webhookSecret(): string | null {
    return this.config?.webhookSecret ?? null;
  }

  get prices(): PriceMap {
    return this.require().prices;
  }

  /** Throws when payments are not set up. */
  require(): PaymentsConfig {
    if (!this.config) {
      throw new DomainError('SERVICE_UNAVAILABLE', 'Online payments are not set up yet.');
    }
    return this.config;
  }

  async call<T>(
    ctx: { workspaceId: string; actorUserId?: string | null },
    name: string,
    run: (payments: PaymentsPort, http: ProviderHttp) => Promise<T>,
  ): Promise<T> {
    this.require();
    const { value } = await this.caller.call(
      { ...ctx, provider: 'stripe', interactive: Boolean(ctx.actorUserId) },
      { name, run: (adapter, http) => run(adapter.payments!, http) },
    );
    return value;
  }
}

/** Runs a customer's action; a provider failure becomes a message they can act on. */
export async function forCustomer<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    if (error.httpStatus === 402) {
      throw new DomainError(
        'UNPROCESSABLE',
        'The payment was declined. Check your card and retry.',
        {
          cause: error,
        },
      );
    }
    throw new DomainError(
      'PROVIDER_ERROR',
      'The payment provider did not answer as expected. Nothing was changed; try again in a minute.',
      { cause: error },
    );
  }
}
