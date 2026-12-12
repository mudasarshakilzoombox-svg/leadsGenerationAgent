import { Inject, Injectable } from '@nestjs/common';
import type { SuppressionReason } from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { createTenantClient, type TenantTx } from '../../../tenancy/tenant-client.js';
import { normalizeEmail } from '../../identity/domain/index.js';
import {
  suppressionEmailHash,
  suppressionStrength,
  type SuppressionValue,
} from '../domain/index.js';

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
 * upload) and the worker (verification results). `add` skips entries that already exist (the
 * partial unique indexes on `email_hash` and `domain`), so a replay never duplicates and an
 * existing entry, including a protected one, keeps its reason. `protect` upgrades instead.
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

  /**
   * Records the person's own request on the list (Gate 2 R3, ADR-0059), inside the caller's
   * transaction. Unlike `add`, an existing entry for the same hash is upgraded when the new reason
   * is stronger (erasure > objection, unsubscribe, complaint > anything else) and never
   * downgraded. An erasure keeps only
   * the hash: the display address and the note are cleared, whatever the entry said before.
   */
  async protect(
    tx: TenantTx,
    workspaceId: string,
    subject: { emailHash: Uint8Array<ArrayBuffer>; email: string | null },
    source: SuppressionSource & {
      reason: 'ERASURE_REQUEST' | 'OBJECTION' | 'UNSUBSCRIBED' | 'COMPLAINT';
    },
  ): Promise<{ id: string; reason: SuppressionReason; created: boolean; upgraded: boolean }> {
    const erasure = source.reason === 'ERASURE_REQUEST';
    // Insert-or-skip first, so a concurrent writer of the same hash cannot fail the transaction.
    const { count } = await tx.suppression.createMany({
      data: [
        {
          workspaceId,
          emailHash: subject.emailHash,
          emailNormalized: erasure || !subject.email ? null : normalizeEmail(subject.email),
          reason: source.reason,
          sourceType: source.sourceType,
          sourceId: source.sourceId ?? null,
          note: erasure ? null : (source.note ?? null),
          createdByUserId: source.createdByUserId ?? null,
        },
      ],
      skipDuplicates: true,
    });
    const row = await tx.suppression.findFirstOrThrow({
      where: { workspaceId, emailHash: subject.emailHash },
      select: { id: true, reason: true, emailNormalized: true, note: true },
    });
    if (count === 1) return { id: row.id, reason: row.reason, created: true, upgraded: false };

    const upgrade = suppressionStrength(source.reason) > suppressionStrength(row.reason);
    const redact = erasure && (row.emailNormalized !== null || row.note !== null);
    if (!upgrade && !redact) {
      return { id: row.id, reason: row.reason, created: false, upgraded: false };
    }
    await tx.suppression.updateMany({
      where: { id: row.id, workspaceId },
      data: {
        ...(upgrade
          ? {
              reason: source.reason,
              sourceType: source.sourceType,
              sourceId: source.sourceId ?? null,
            }
          : {}),
        ...(erasure ? { emailNormalized: null, note: null } : {}),
      },
    });
    return {
      id: row.id,
      reason: upgrade ? source.reason : row.reason,
      created: false,
      upgraded: upgrade,
    };
  }

  /**
   * One address from a system source inside the caller's transaction (a synchronous hard bounce,
   * ADR-0060). Skips an existing entry, which keeps its reason. Returns whether a row was added.
   */
  async addAddressInTx(
    tx: Pick<TenantTx, 'suppression'>,
    workspaceId: string,
    email: string,
    source: Omit<SuppressionSource, 'createdByUserId' | 'note'>,
  ): Promise<boolean> {
    const { count } = await tx.suppression.createMany({
      data: [
        {
          workspaceId,
          emailHash: suppressionEmailHash(email, this.env.EMAIL_HASH_PEPPER),
          emailNormalized: normalizeEmail(email),
          reason: source.reason,
          sourceType: source.sourceType,
          sourceId: source.sourceId ?? null,
        },
      ],
      skipDuplicates: true,
    });
    return count === 1;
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
