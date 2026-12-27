import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { createTenantClient, type TenantClient } from '../../../tenancy/tenant-client.js';
import { CreditsService } from '../../billing/index.js';
import { SuppressionChecker, SuppressionWriter } from '../../compliance/index.js';
import { type EmailCheck, ProviderCaller, ProviderError } from '../../integrations/index.js';
import { freshUntil, isChargeable, verificationCreditKey } from '../domain/index.js';
import type { VerificationJobRef } from '../infrastructure/verification-jobs.js';

/** The platform verifier (owner decision 2026-12-04). */
export const VERIFIER_PROVIDER = 'millionverifier';
/** Contacts per job run; the processor re-enqueues while more are pending. */
const BATCH = 100;

/** The verifier itself cannot be used (rejected key, empty account): stop, keep contacts as they are. */
const PLATFORM_FAILURES = new Set(['AUTH', 'NOT_CONNECTED', 'QUOTA_EXHAUSTED', 'PLAN_LIMITED']);
/** This one address could not be checked (our request or its answer was wrong): skip it. */
const ADDRESS_FAILURES = new Set(['BAD_REQUEST', 'INVALID_RESPONSE']);

export type VerifyOutcome = 'verified' | 'fresh' | 'skipped' | 'failed';

/** Results that put the address on the suppression list (CMP-01, owner decision 2026-12-04). */
const SUPPRESSING_RESULTS = new Set(['INVALID', 'DISPOSABLE']);

export interface VerificationRunResult {
  verified: number;
  fresh: number;
  /** More contacts are still pending: run again. */
  more: boolean;
  /** Why the run stopped early, when it did (pending markers were cleared). */
  stopped: 'NO_CREDITS' | 'VERIFIER_UNAVAILABLE' | null;
}

const pendingSelect = {
  id: true,
  email: true,
  emailNormalized: true,
  status: true,
  deletedAt: true,
  company: { select: { status: true } },
} satisfies Prisma.ContactSelect;
type PendingContact = Prisma.ContactGetPayload<{ select: typeof pendingSelect }>;

/**
 * Worker side of `verify.batch` (PRD ENR-02, ADR-0050). Per pending contact:
 * 1. a check of the same address in this workspace younger than 60 days is copied at no charge
 *    (ENR-02 AC5; no cross-workspace re-use);
 * 2. otherwise 1 credit is reserved (`ver:{contactId}:{yyyymmdd}`), the platform verifier is
 *    called through ProviderCaller, the check is stored and the reservation settled. UNKNOWN is
 *    stored and shown but released (not charged); a failed call is released.
 * The fairness lease runs one batch per workspace at a time, so the same address is never checked
 * twice concurrently; replays are safe (reservation keys are idempotent, markers are cleared last).
 * A contact suppressed after its request is skipped before any charge, and an INVALID or
 * DISPOSABLE result adds the address to the suppression list (`INVALID_ADDRESS`, ADR-0051).
 */
@Injectable()
export class VerificationRunner {
  /** Replaceable in tests (the 60-day window). */
  now: () => Date = () => new Date();

  constructor(
    private readonly prisma: PrismaService,
    private readonly credits: CreditsService,
    private readonly caller: ProviderCaller,
    private readonly suppression: SuppressionChecker,
    private readonly suppressionWriter: SuppressionWriter,
    @InjectPinoLogger(VerificationRunner.name) private readonly logger: PinoLogger,
  ) {}

  async run(
    ref: VerificationJobRef,
    keepAlive: () => Promise<void> = () => Promise.resolve(),
  ): Promise<VerificationRunResult> {
    const db = createTenantClient(this.prisma, ref.workspaceId);
    const pending = await db.contact.findMany({
      where: { workspaceId: ref.workspaceId, verificationRequestedAt: { not: null } },
      select: pendingSelect,
      orderBy: [{ verificationRequestedAt: 'asc' }, { id: 'asc' }],
      take: BATCH,
    });
    const result: VerificationRunResult = { verified: 0, fresh: 0, more: false, stopped: null };
    for (const contact of pending) {
      await keepAlive();
      const outcome = await this.verifyOne(db, ref, contact);
      if (outcome === 'NO_CREDITS' || outcome === 'VERIFIER_UNAVAILABLE') {
        result.stopped = outcome;
        await this.clearAll(ref.workspaceId);
        this.logger.warn({ workspaceId: ref.workspaceId, reason: outcome }, 'Verification stopped');
        return result;
      }
      if (outcome === 'verified') result.verified += 1;
      if (outcome === 'fresh') result.fresh += 1;
    }
    result.more =
      (await db.contact.count({
        where: { workspaceId: ref.workspaceId, verificationRequestedAt: { not: null } },
      })) > 0;
    this.logger.info(
      { workspaceId: ref.workspaceId, verified: result.verified, fresh: result.fresh },
      'Verification batch done',
    );
    return result;
  }

  /** The job gave up (retries exhausted): pending contacts stay as they are, markers cleared. */
  async giveUp(ref: VerificationJobRef): Promise<void> {
    await this.clearAll(ref.workspaceId);
  }

  private async verifyOne(
    db: TenantClient,
    ref: VerificationJobRef,
    contact: PendingContact,
  ): Promise<VerifyOutcome | 'NO_CREDITS' | 'VERIFIER_UNAVAILABLE'> {
    const workspaceId = ref.workspaceId;
    if (
      contact.deletedAt ||
      !contact.email ||
      !contact.emailNormalized ||
      contact.status !== 'ACTIVE' ||
      // Excluded since the request (Gate 2 F1): never checked, never charged.
      (contact.company !== null && contact.company.status !== 'ACTIVE')
    ) {
      await this.clear(db, workspaceId, contact.id);
      return 'skipped';
    }
    // Suppressed since the request (CMP-01): never checked, never charged.
    const hit = await this.suppression.check(workspaceId, { emails: [contact.email] });
    if (hit.emails.size > 0) {
      await this.clear(db, workspaceId, contact.id);
      return 'skipped';
    }
    const now = this.now();

    // 1. Fresh check of this address in this workspace: re-used, no charge (ENR-02 AC5).
    const fresh = await db.emailVerification.findFirst({
      where: { workspaceId, emailNormalized: contact.emailNormalized, expiresAt: { gt: now } },
      select: { result: true, checkedAt: true },
      orderBy: { checkedAt: 'desc' },
    });
    if (fresh) {
      await db.contact.updateMany({
        where: { id: contact.id, workspaceId, emailNormalized: contact.emailNormalized },
        data: {
          emailStatus: fresh.result,
          emailVerifiedAt: fresh.checkedAt,
          verificationRequestedAt: null,
        },
      });
      await this.suppressIfUndeliverable(workspaceId, contact.id, contact.email, fresh.result);
      return 'fresh';
    }

    // 2. Reserve 1 credit, check, store, settle (or release).
    const reservation = await this.credits.reserve({
      workspaceId,
      action: 'VERIFICATION',
      idempotencyKey: verificationCreditKey(contact.id, now),
      actorUserId: ref.actorUserId,
      reference: { type: 'contact', id: contact.id },
    });
    if (!reservation.ok) return 'NO_CREDITS';

    let check: EmailCheck;
    try {
      const call = await this.caller.call(
        {
          workspaceId,
          provider: VERIFIER_PROVIDER,
          actorUserId: ref.actorUserId,
          entityType: 'contact',
          entityId: contact.id,
        },
        {
          name: 'email.verify',
          run: (adapter, http) => {
            if (!adapter.emailVerifier) throw new Error('The verifier has no verify capability');
            return adapter.emailVerifier.verifyEmail(http, contact.email!);
          },
          units: () => 1,
        },
      );
      check = call.value;
    } catch (error) {
      await this.credits.release(workspaceId, reservation.reservationId, 'FAILED');
      const kind = error instanceof ProviderError ? error.kind : null;
      if (kind && PLATFORM_FAILURES.has(kind)) return 'VERIFIER_UNAVAILABLE';
      if (kind && ADDRESS_FAILURES.has(kind)) {
        await this.clear(db, workspaceId, contact.id);
        return 'failed';
      }
      throw error; // Outage or rate limit: the job retries with backoff.
    }

    const chargeable = isChargeable(check.result);
    await db.$transaction(async (raw) => {
      const tx = raw as unknown as TenantClient;
      await tx.emailVerification.create({
        data: {
          workspaceId,
          emailNormalized: contact.emailNormalized!,
          contactId: contact.id,
          provider: VERIFIER_PROVIDER,
          result: check.result,
          subStatus: check.subStatus,
          raw: check.raw,
          checkedAt: now,
          // UNKNOWN is never re-used: it expires immediately.
          expiresAt: chargeable ? freshUntil(now) : now,
          // The platform's own per-check price is tracked on provider_calls, not here.
          costMicros: null,
        },
      });
      // Applied only if the address is unchanged (an edit meanwhile queues a new check).
      await tx.contact.updateMany({
        where: { id: contact.id, workspaceId, emailNormalized: contact.emailNormalized },
        data: { emailStatus: check.result, emailVerifiedAt: now, verificationRequestedAt: null },
      });
    });
    if (chargeable) await this.credits.settle(workspaceId, reservation.reservationId);
    else await this.credits.release(workspaceId, reservation.reservationId, 'FAILED');
    await this.suppressIfUndeliverable(workspaceId, contact.id, contact.email, check.result);
    return 'verified';
  }

  /** INVALID and DISPOSABLE addresses join the suppression list (skipped when already there). */
  private async suppressIfUndeliverable(
    workspaceId: string,
    contactId: string,
    email: string,
    result: string,
  ): Promise<void> {
    if (!SUPPRESSING_RESULTS.has(result)) return;
    await this.suppressionWriter.addAddress(workspaceId, email, {
      reason: 'INVALID_ADDRESS',
      sourceType: 'email_verification',
      sourceId: contactId,
    });
  }

  private async clear(db: TenantClient, workspaceId: string, contactId: string): Promise<void> {
    await db.contact.updateMany({
      where: { id: contactId, workspaceId },
      data: { verificationRequestedAt: null },
    });
  }

  private async clearAll(workspaceId: string): Promise<void> {
    const db = createTenantClient(this.prisma, workspaceId);
    await db.contact.updateMany({
      where: { workspaceId, verificationRequestedAt: { not: null } },
      data: { verificationRequestedAt: null },
    });
  }
}
