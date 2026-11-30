import { Inject, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../config/config.module.js';
import type { BaseServerEnv } from '../../config/env.js';
import type { CreditAction } from '../../platform/billing/plans.js';

export interface CreditReservationRequest {
  workspaceId: string;
  action: CreditAction;
  millicredits: number;
  /** Deterministic per unit of work, e.g. `website-analysis_<analysisId>` (ADR-0018). */
  idempotencyKey: string;
}

export interface CreditReservation {
  id: string;
}

/**
 * Credit reservations: reserve → settle (success) or release (failure). The ledger
 * (`credit_grants`, `usage_ledger`) arrives in Phase 2; until then this is a stub (ADR-0041):
 *
 * - `INTEGRATIONS_MODE=fake` approves without writing anything, so priced flows can be tried
 *   locally. The reservation id is derived from the idempotency key (retries reuse it).
 * - `INTEGRATIONS_MODE=real` refuses every priced reservation (`CREDITS_INSUFFICIENT` for the
 *   caller), the same rule as AiActionPipeline's `NO_CREDITS` (ADR-0037).
 *
 * Callers never decrement balances themselves; free actions never reach this service.
 */
@Injectable()
export class CreditsService {
  constructor(
    @Inject(APP_CONFIG) private readonly env: Pick<BaseServerEnv, 'INTEGRATIONS_MODE'>,
    @InjectPinoLogger(CreditsService.name) private readonly logger: PinoLogger,
  ) {}

  /** Whether priced actions can run at all in this environment (for the UI cost notice). */
  get available(): boolean {
    return this.env.INTEGRATIONS_MODE === 'fake';
  }

  reserve(request: CreditReservationRequest): Promise<CreditReservation | null> {
    if (request.millicredits <= 0) throw new Error('Free actions do not reserve credits');
    if (!this.available) {
      this.logger.info(
        { workspaceId: request.workspaceId, action: request.action },
        'Credit reservation refused: the credit ledger arrives in Phase 2',
      );
      return Promise.resolve(null);
    }
    this.logger.info(
      {
        workspaceId: request.workspaceId,
        action: request.action,
        millicredits: request.millicredits,
      },
      'Credit reservation approved by the fake-mode stub (nothing charged)',
    );
    return Promise.resolve({ id: `stub_${request.idempotencyKey}` });
  }

  settle(reservationId: string): Promise<void> {
    this.logger.debug({ reservationId }, 'Credit reservation settled (stub)');
    return Promise.resolve();
  }

  release(reservationId: string): Promise<void> {
    this.logger.debug({ reservationId }, 'Credit reservation released (stub)');
    return Promise.resolve();
  }
}
