import { Inject, Injectable } from '@nestjs/common';
import type { SuppressionReason } from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { normalizeEmail } from '../../identity/domain/index.js';
import { suppressionEmailHash, type SuppressionValue } from '../domain/index.js';

export interface SuppressionSource {
  reason: SuppressionReason;
  /** `manual`, `csv`, `email_verification`, ... */
  sourceType: string;
  sourceId?: string | null;
  note?: string | null;
  createdByUserId?: string | null;
}

const INSERT_BATCH = 1_000;

/**
 * Write side of the suppression list (CMP-01, ADR-0051), shared by the API (manual add, CSV
 * upload) and the worker (verification results). Inserts skip entries that already exist (the
 * partial unique indexes on `email_hash` and `domain`), so a replay never duplicates and an
 * existing entry, including a protected one, keeps its reason.
 */
@Injectable()
export class SuppressionWriter {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly env: Pick<BaseServerEnv, 'EMAIL_HASH_PEPPER'>,
  ) {}

  async add(
    workspaceId: string,
    values: readonly SuppressionValue[],
    source: SuppressionSource,
  ): Promise<{ added: number; alreadySuppressed: number }> {
    const seen = new Set<string>();
    const rows = values.flatMap((v) => {
      const key = v.kind === 'EMAIL' ? `e:${normalizeEmail(v.email)}` : `d:${v.domain}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [
        {
          workspaceId,
          ...(v.kind === 'EMAIL'
            ? {
                emailHash: suppressionEmailHash(v.email, this.env.EMAIL_HASH_PEPPER),
                emailNormalized: normalizeEmail(v.email),
              }
            : { domain: v.domain }),
          reason: source.reason,
          sourceType: source.sourceType,
          sourceId: source.sourceId ?? null,
          note: source.note ?? null,
          createdByUserId: source.createdByUserId ?? null,
        },
      ];
    });
    const db = createTenantClient(this.prisma, workspaceId);
    let added = 0;
    for (let i = 0; i < rows.length; i += INSERT_BATCH) {
      const { count } = await db.suppression.createMany({
        data: rows.slice(i, i + INSERT_BATCH),
        skipDuplicates: true,
      });
      added += count;
    }
    return { added, alreadySuppressed: rows.length - added };
  }

  /** One address from a system source (no user), e.g. an INVALID verification result. */
  async addAddress(
    workspaceId: string,
    email: string,
    source: Omit<SuppressionSource, 'createdByUserId' | 'note'>,
  ): Promise<boolean> {
    const { added } = await this.add(workspaceId, [{ kind: 'EMAIL', email }], source);
    return added === 1;
  }
}
