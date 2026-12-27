import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { type EnrichmentKind, EnrichmentJobs } from '../infrastructure/enrichment-jobs.js';

const MINUTE_MS = 60 * 1000;
const WORKSPACES_PER_SWEEP = 50;
/** A request still pending after this long has lost its job: enqueue again. */
const STALE_AFTER_MS = 30 * MINUTE_MS;
/** A request pending this long is given up (records stay as they are). */
const GIVE_UP_AFTER_MS = 6 * 60 * MINUTE_MS;
const DELETE_BATCH = 1_000;

/**
 * `enrichment-requests-stale` (ADR-0050): find-email, company enrichment and research markers
 * older than 30 minutes mean the job was lost: enqueue a new one per workspace. After 6 hours the
 * request is given up and the markers cleared (a research reservation is released by the
 * credit-reservations-stale reconciler).
 */
@Injectable()
export class EnrichmentRequestsStaleReconciler implements Reconciler {
  readonly key = 'enrichment-requests-stale';
  readonly description = 'Re-enqueue or give up enrichment requests that stopped moving';

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: EnrichmentJobs,
  ) {}

  async run(): Promise<ReconcileResult> {
    const now = Date.now();
    const giveUp = new Date(now - GIVE_UP_AFTER_MS);
    const stale = new Date(now - STALE_AFTER_MS);
    const cleared = [
      await this.prisma.contact.updateMany({
        where: { emailSearchRequestedAt: { lt: giveUp } },
        data: { emailSearchRequestedAt: null },
      }),
      await this.prisma.company.updateMany({
        where: { enrichmentRequestedAt: { lt: giveUp } },
        data: { enrichmentRequestedAt: null },
      }),
      await this.prisma.company.updateMany({
        where: { researchRequestedAt: { lt: giveUp } },
        data: { researchRequestedAt: null },
      }),
    ].reduce((n, r) => n + r.count, 0);

    const targets: Array<[EnrichmentKind, Array<{ workspaceId: string }>]> = [
      [
        'find-email',
        await this.prisma.contact.findMany({
          where: { emailSearchRequestedAt: { lt: stale } },
          select: { workspaceId: true },
          distinct: ['workspaceId'],
          take: WORKSPACES_PER_SWEEP,
        }),
      ],
      [
        'company',
        await this.prisma.company.findMany({
          where: { enrichmentRequestedAt: { lt: stale } },
          select: { workspaceId: true },
          distinct: ['workspaceId'],
          take: WORKSPACES_PER_SWEEP,
        }),
      ],
      [
        'research',
        await this.prisma.company.findMany({
          where: { researchRequestedAt: { lt: stale } },
          select: { workspaceId: true },
          distinct: ['workspaceId'],
          take: WORKSPACES_PER_SWEEP,
        }),
      ],
    ];
    let examined = cleared;
    let acted = cleared;
    for (const [kind, rows] of targets) {
      for (const { workspaceId } of rows) {
        examined += 1;
        const ok = await this.jobs.enqueue(kind, {
          workspaceId,
          actorUserId: null,
          requestId: 'reconciler',
        });
        if (ok) acted += 1;
      }
    }
    return { examined, acted };
  }
}

/** `research-facts-expired` (DATABASE_DESIGN §7): facts are deleted at `expires_at` (90 days). */
@Injectable()
export class ResearchFactsExpiredReconciler implements Reconciler {
  readonly key = 'research-facts-expired';
  readonly description = 'Delete homepage facts past their 90-day expiry';

  constructor(private readonly prisma: PrismaService) {}

  async run(): Promise<ReconcileResult> {
    const expired = await this.prisma.researchFact.findMany({
      where: { expiresAt: { lt: new Date() } },
      select: { id: true },
      take: DELETE_BATCH,
    });
    if (expired.length === 0) return { examined: 0, acted: 0 };
    const { count } = await this.prisma.researchFact.deleteMany({
      where: { id: { in: expired.map((f) => f.id) } },
    });
    return { examined: expired.length, acted: count };
  }
}
