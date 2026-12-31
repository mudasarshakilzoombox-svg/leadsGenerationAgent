import { Inject, Injectable } from '@nestjs/common';
import type { CreditBalance, CreditHistoryPage, CreditHistoryQuery } from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { ApiEnv } from '../../../config/env.js';
import { decodeCursor, encodeCursor } from '../../../platform/pagination/cursor.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { CreditsService } from './credits.service.js';
import { toCredits } from '../domain/index.js';

/**
 * Credit balance and history for the Billing page and the in-app notices (10-billing §5.5).
 * Read-only for every member; spending decisions never use these values.
 */
@Injectable()
export class CreditQueries {
  constructor(
    private readonly credits: CreditsService,
    @Inject(APP_CONFIG) private readonly env: Pick<ApiEnv, 'SESSION_PEPPER'>,
  ) {}

  async balance(access: WorkspaceAccess): Promise<CreditBalance> {
    const b = await this.credits.balance(access.workspaceId);
    return {
      available: toCredits(b.availableMillicredits),
      reserved: toCredits(b.reservedMillicredits),
      granted: toCredits(b.grantedMillicredits),
      usedPercent: b.usedPercent,
      level: b.level,
      grants: b.grants.map((g) => ({
        id: g.id,
        source: g.source,
        granted: toCredits(g.grantedMillicredits),
        remaining: toCredits(g.remainingMillicredits),
        expiresAt: g.expiresAt.toISOString(),
      })),
    };
  }

  async history(access: WorkspaceAccess, query: CreditHistoryQuery): Promise<CreditHistoryPage> {
    const position = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const page = await this.credits.history(access.workspaceId, {
      cursor: position?.id,
      limit: query.limit,
    });
    const last = page.entries.at(-1);
    return {
      data: page.entries.map((e) => ({
        id: e.id,
        action: e.action,
        credits: toCredits(e.millicredits),
        status: e.status,
        releaseReason: e.releaseReason,
        note: e.note,
        reference:
          e.referenceType && e.referenceId ? { type: e.referenceType, id: e.referenceId } : null,
        createdAt: e.createdAt.toISOString(),
      })),
      nextCursor:
        page.nextCursor && last
          ? encodeCursor({ k: last.createdAt.toISOString(), id: last.id }, this.env.SESSION_PEPPER)
          : null,
    };
  }
}
