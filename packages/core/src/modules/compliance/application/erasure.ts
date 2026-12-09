import { Inject, Injectable } from '@nestjs/common';
import type { Prisma } from '../../../generated/prisma/client.js';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { normalizeEmail } from '../../identity/domain/index.js';
import { suppressionEmailHash } from '../domain/index.js';

/**
 * The person an erasure or objection is about (ADR-0059). Built by `ErasureService.resolve`
 * inside the caller's transaction, so every participant sees the same contacts.
 */
export interface ErasureSubject {
  workspaceId: string;
  emailHash: Uint8Array<ArrayBuffer>;
  /**
   * Normalized addresses that belong to the person. One address for a request; for a re-apply
   * after a restore (only the hash is known) the addresses found by hashing the workspace's rows.
   */
  emails: readonly string[];
  /** Every contact with one of those addresses, live or in "Recently deleted". */
  contactIds: readonly string[];
  /** The request being handled, or null for a re-apply. */
  requestId: string | null;
  /** The Owner or Admin who ran it, or null for a re-apply (system). */
  actorUserId: string | null;
}

/** What a participant did, counts per kind of record (no personal data). */
export type ErasureCounts = Record<string, number>;

/**
 * One owning module's part of an erasure (DATABASE_DESIGN §8.3, ADR-0059). Compliance owns the
 * port; prospecting, verification, campaigns (and later email-engine, inbox, meetings) implement
 * it, because they import compliance and compliance cannot import them. All participants run in
 * one tenant transaction, lowest `order` first; a failure rolls the whole erasure back.
 */
export interface ErasureParticipant {
  readonly key: string;
  readonly order: number;
  /** The models this participant deletes or redacts (checked against `ERASURE_COVERAGE`). */
  readonly models: readonly Prisma.ModelName[];
  erase(tx: TenantTx, subject: ErasureSubject): Promise<ErasureCounts>;
  /** CMP-04 objection: stop contacting the person, keep their data. */
  onObjection?(tx: TenantTx, subject: ErasureSubject): Promise<ErasureCounts>;
}

export const ERASURE_PARTICIPANTS = Symbol('ERASURE_PARTICIPANTS');

/** Hash-only resolution scans in pages of this many rows. */
const SCAN_PAGE = 2_000;

@Injectable()
export class ErasureService {
  private readonly participants: readonly ErasureParticipant[];

  constructor(
    @Inject(ERASURE_PARTICIPANTS) participants: ErasureParticipant[],
    @Inject(APP_CONFIG) private readonly env: Pick<BaseServerEnv, 'EMAIL_HASH_PEPPER'>,
  ) {
    this.participants = [...participants].sort((a, b) => a.order - b.order);
  }

  /** The participants in the order they run (for the coverage test and the CLI report). */
  list(): readonly ErasureParticipant[] {
    return this.participants;
  }

  hashOf(email: string): Uint8Array<ArrayBuffer> {
    return suppressionEmailHash(email, this.env.EMAIL_HASH_PEPPER);
  }

  /**
   * Finds the person's contacts. With the address, by `email_normalized`; with only the hash
   * (re-apply after a restore), by hashing every address in the workspace's contacts and email
   * verifications. Takes a transaction-scoped advisory lock on (workspace, hash) first, so two
   * requests for the same person run one after the other.
   */
  async resolve(
    tx: TenantTx,
    input: {
      workspaceId: string;
      email?: string | null;
      emailHash?: Uint8Array<ArrayBuffer>;
      requestId?: string | null;
      actorUserId?: string | null;
    },
  ): Promise<ErasureSubject> {
    const email = input.email ? normalizeEmail(input.email) : null;
    const emailHash = email ? this.hashOf(email) : input.emailHash;
    if (!emailHash) throw new Error('ErasureService.resolve needs an address or a hash');
    const hex = Buffer.from(emailHash).toString('hex');
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`dsar:${input.workspaceId}:${hex}`}, 0))`;

    const emails = email ? [email] : await this.addressesForHash(tx, input.workspaceId, hex);
    const contacts = emails.length
      ? await tx.contact.findMany({
          where: { workspaceId: input.workspaceId, emailNormalized: { in: emails } },
          select: { id: true },
        })
      : [];
    return {
      workspaceId: input.workspaceId,
      emailHash,
      emails,
      contactIds: contacts.map((c) => c.id),
      requestId: input.requestId ?? null,
      actorUserId: input.actorUserId ?? null,
    };
  }

  /** CMP-04 erasure: every participant, in order, in the caller's transaction. */
  async erase(tx: TenantTx, subject: ErasureSubject): Promise<ErasureCounts> {
    const counts: ErasureCounts = {};
    for (const p of this.participants) merge(counts, await p.erase(tx, subject));
    return counts;
  }

  /** CMP-04 objection: suppress and stop outreach; the data stays. */
  async object(tx: TenantTx, subject: ErasureSubject): Promise<ErasureCounts> {
    const counts: ErasureCounts = {};
    for (const p of this.participants) {
      if (p.onObjection) merge(counts, await p.onObjection(tx, subject));
    }
    return counts;
  }

  private async addressesForHash(tx: TenantTx, workspaceId: string, hex: string) {
    const found = new Set<string>();
    const scan = async (
      page: (cursor: string | undefined) => Promise<Array<{ id: string; email: string | null }>>,
    ) => {
      let cursor: string | undefined;
      for (;;) {
        const rows = await page(cursor);
        for (const r of rows) {
          if (r.email && Buffer.from(this.hashOf(r.email)).toString('hex') === hex) {
            found.add(normalizeEmail(r.email));
          }
        }
        if (rows.length < SCAN_PAGE) return;
        cursor = rows[rows.length - 1]!.id;
      }
    };
    await scan(async (cursor) =>
      (
        await tx.contact.findMany({
          where: {
            workspaceId,
            emailNormalized: { not: null },
            ...(cursor ? { id: { gt: cursor } } : {}),
          },
          select: { id: true, emailNormalized: true },
          orderBy: { id: 'asc' },
          take: SCAN_PAGE,
        })
      ).map((r) => ({ id: r.id, email: r.emailNormalized })),
    );
    await scan(async (cursor) =>
      (
        await tx.emailVerification.findMany({
          where: { workspaceId, ...(cursor ? { id: { gt: cursor } } : {}) },
          select: { id: true, emailNormalized: true },
          orderBy: { id: 'asc' },
          take: SCAN_PAGE,
        })
      ).map((r) => ({ id: r.id, email: r.emailNormalized })),
    );
    return [...found];
  }
}

function merge(into: ErasureCounts, add: ErasureCounts): void {
  for (const [k, v] of Object.entries(add)) into[k] = (into[k] ?? 0) + v;
}
