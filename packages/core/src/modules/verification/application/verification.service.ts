import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import type { EnrichmentRequestResult, EnrichmentSkipReason } from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import {
  CONTACT_EMAIL_SET,
  type ContactEmailSetEvent,
  DISCOVERY_FINISHED,
  type DiscoveryFinishedEvent,
  IMPORT_FINISHED,
  type ImportFinishedEvent,
} from '../../../platform/events/domain-events.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { parseWorkspaceSettings } from '../../../tenancy/workspace-settings.js';
import { RateLimiter, type RateLimitRule } from '../../../platform/rate-limit/rate-limiter.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { CreditsService } from '../../billing/index.js';
import { SuppressionChecker } from '../../compliance/index.js';
import { decideVerify, freshSince } from '../domain/index.js';
import { VerificationJobs } from '../infrastructure/verification-jobs.js';

const CREDIT_MILLI = CreditsService.cost('VERIFICATION');
/** Contacts marked per automatic sweep (the reconciler picks up the rest 5 minutes later). */
const AUTO_BATCH = 2_000;
/** Credit-spending commands: 30 per minute per workspace (03-api §8). */
export const ENRICHMENT_REQUEST_LIMIT: RateLimitRule = {
  scope: 'enrichment:request',
  limit: 30,
  windowSeconds: 60,
};

const verifySelect = {
  id: true,
  email: true,
  emailStatus: true,
  emailVerifiedAt: true,
  status: true,
  deletedAt: true,
  verificationRequestedAt: true,
  company: { select: { status: true } },
} satisfies Prisma.ContactSelect;

/**
 * Email verification requests (PRD ENR-02, ADR-0050). A request only marks contacts
 * (`verification_requested_at`) and enqueues `verify.batch`; the worker verifies them through
 * the platform verifier and charges 1 credit per address, never twice within 60 days. Automatic
 * verification (default ON, ENR-02 AC1) follows discovery, import and new emails.
 */
@Injectable()
export class VerificationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly credits: CreditsService,
    private readonly suppression: SuppressionChecker,
    private readonly jobs: VerificationJobs,
    private readonly audit: AuditService,
    private readonly limiter: RateLimiter,
    @InjectPinoLogger(VerificationService.name) private readonly logger: PinoLogger,
  ) {}

  /** POST /verifications: verify these contacts now (the user confirmed up to N credits). */
  async request(
    access: WorkspaceAccess,
    contactIds: readonly string[],
    meta: RequestMeta,
  ): Promise<EnrichmentRequestResult> {
    await this.limiter.consume(ENRICHMENT_REQUEST_LIMIT, access.workspaceId);
    const now = new Date();
    const rows = await access.db.contact.findMany({
      where: { workspaceId: access.workspaceId, id: { in: [...contactIds] } },
      select: verifySelect,
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const skipped: EnrichmentRequestResult['skipped'] = [];
    const skip = (id: string, reason: EnrichmentSkipReason) => skipped.push({ id, reason });
    const candidates: Array<{ id: string; email: string }> = [];
    let alreadyFresh = 0;
    for (const id of contactIds) {
      const row = byId.get(id);
      if (!row) {
        skip(id, 'NOT_FOUND');
        continue;
      }
      const decision = decideVerify({ ...row, companyStatus: row.company?.status ?? null }, now);
      if (decision.kind === 'skip') skip(id, decision.reason);
      else if (decision.kind === 'fresh') alreadyFresh += 1;
      else candidates.push({ id, email: row.email! });
    }

    const hit = candidates.length
      ? await this.suppression.check(access.workspaceId, {
          emails: candidates.map((c) => c.email),
        })
      : { emails: new Set<string>() };
    const queue = candidates.filter((c) => {
      if (!hit.emails.has(c.email)) return true;
      skip(c.id, 'SUPPRESSED');
      return false;
    });

    if (queue.length > 0) {
      // Refuse up front when not even one check can be paid for (PRD §9 "out of credits").
      const balance = await this.credits.balance(access.workspaceId, now);
      if (balance.availableMillicredits < CREDIT_MILLI) {
        throw new DomainError(
          'CREDITS_INSUFFICIENT',
          'Verifying an email uses 1 credit and none are available.',
          { extensions: { required: queue.length, available: 0 } },
        );
      }
      await access.db.contact.updateMany({
        where: {
          workspaceId: access.workspaceId,
          id: { in: queue.map((c) => c.id) },
          verificationRequestedAt: null,
        },
        data: { verificationRequestedAt: now },
      });
      await this.audit.record(
        {
          action: 'contacts.verification_requested',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'contact',
          metadata: { count: queue.length, alreadyFresh, skipped: skipped.length },
        },
        meta,
        access.db,
      );
      await this.jobs.enqueue({
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        requestId: meta.requestId ?? randomUUID(),
      });
    }
    return { queued: queue.length, alreadyFresh, skipped };
  }

  /**
   * Automatic verification (ENR-02 AC1): marks the workspace's unverified, active contacts with
   * an address, up to what the balance can pay for. Skipped when the setting is off. `olderThan`
   * is the reconciler's grace period (06 §9: 30 minutes).
   */
  async autoSweep(
    workspaceId: string,
    actorUserId: string | null,
    options: { olderThan?: Date } = {},
  ): Promise<number> {
    const ws = await this.prisma.workspace.findFirst({
      where: { id: workspaceId, deletedAt: null },
      select: { settings: true },
    });
    if (!ws || !parseWorkspaceSettings(ws.settings).autoVerify) return 0;
    const db = createTenantClient(this.prisma, workspaceId);
    const [balance, pending] = await Promise.all([
      this.credits.balance(workspaceId),
      db.contact.count({ where: { workspaceId, verificationRequestedAt: { not: null } } }),
    ]);
    const affordable = Number(balance.availableMillicredits / CREDIT_MILLI) - pending;
    if (affordable <= 0) return 0;
    const rows = await db.contact.findMany({
      where: {
        workspaceId,
        deletedAt: null,
        status: 'ACTIVE',
        emailStatus: 'UNVERIFIED',
        email: { not: null },
        verificationRequestedAt: null,
        // Contacts of excluded companies are never checked or charged (Gate 2 F1).
        OR: [{ companyId: null }, { company: { status: 'ACTIVE' } }],
        ...(options.olderThan ? { createdAt: { lt: options.olderThan } } : {}),
      },
      select: { id: true, email: true },
      orderBy: { createdAt: 'asc' },
      take: Math.min(affordable, AUTO_BATCH),
    });
    if (rows.length === 0) return 0;
    const hit = await this.suppression.check(workspaceId, { emails: rows.map((r) => r.email!) });
    const ids = rows.filter((r) => !hit.emails.has(r.email!)).map((r) => r.id);
    if (ids.length === 0) return 0;
    const { count } = await db.contact.updateMany({
      where: { workspaceId, id: { in: ids }, verificationRequestedAt: null },
      data: { verificationRequestedAt: new Date() },
    });
    if (count > 0) {
      await this.jobs.enqueue({
        workspaceId,
        actorUserId,
        requestId: `auto-verify-${randomUUID()}`,
      });
    }
    return count;
  }

  /**
   * Phase 3 enrollment hook (ENR-02 AC4): contacts whose last check is older than `maxAgeDays`
   * (or missing) are queued again before their first send. Returns how many were queued.
   */
  async ensureFresh(
    workspaceId: string,
    contactIds: readonly string[],
    actorUserId: string | null,
    maxAgeDays?: number,
  ): Promise<number> {
    const db = createTenantClient(this.prisma, workspaceId);
    const { count } = await db.contact.updateMany({
      where: {
        workspaceId,
        id: { in: [...contactIds] },
        deletedAt: null,
        status: 'ACTIVE',
        email: { not: null },
        verificationRequestedAt: null,
        OR: [
          { emailVerifiedAt: null },
          { emailVerifiedAt: { lt: freshSince(new Date(), maxAgeDays) } },
          { emailStatus: { in: ['UNVERIFIED', 'UNKNOWN'] } },
        ],
      },
      data: { verificationRequestedAt: new Date() },
    });
    if (count > 0) {
      await this.jobs.enqueue({
        workspaceId,
        actorUserId,
        requestId: `ensure-fresh-${randomUUID()}`,
      });
    }
    return count;
  }

  @OnEvent(DISCOVERY_FINISHED, { async: true, promisify: true, suppressErrors: true })
  async onDiscoveryFinished(event: DiscoveryFinishedEvent): Promise<void> {
    await this.sweepSafely(event.workspaceId, event.actorUserId);
  }

  @OnEvent(IMPORT_FINISHED, { async: true, promisify: true, suppressErrors: true })
  async onImportFinished(event: ImportFinishedEvent): Promise<void> {
    await this.sweepSafely(event.workspaceId, event.actorUserId);
  }

  @OnEvent(CONTACT_EMAIL_SET, { async: true, promisify: true, suppressErrors: true })
  async onContactEmailSet(event: ContactEmailSetEvent): Promise<void> {
    await this.sweepSafely(event.workspaceId, event.actorUserId);
  }

  /** A failed automatic sweep is retried by the `verification-auto` reconciler. */
  private async sweepSafely(workspaceId: string, actorUserId: string | null): Promise<void> {
    try {
      await this.autoSweep(workspaceId, actorUserId);
    } catch (error) {
      this.logger.warn(
        { err: error, workspaceId },
        'Auto-verify sweep failed; the reconciler retries',
      );
    }
  }
}
