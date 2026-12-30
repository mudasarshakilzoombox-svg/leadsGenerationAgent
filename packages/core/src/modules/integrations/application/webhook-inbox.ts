import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';

/** Received webhooks are deleted after this long (DATABASE_DESIGN §8.1). */
export const WEBHOOK_RETENTION_DAYS = 30;
/** After this many tries only the nightly comparison repairs what the event was about. */
const MAX_ATTEMPTS = 20;
const DAY = 86_400_000;

export interface InboxEvent {
  id: string;
  provider: string;
  externalId: string;
  eventType: string;
  payload: unknown;
  status: 'RECEIVED' | 'PROCESSED' | 'FAILED' | 'IGNORED';
  attempts: number;
}

/**
 * Verified provider webhooks (`webhook_events`, ADR-0069): stored once per provider event, then
 * processed by a job. The payload holds ids only. Callers verify the signature first.
 */
@Injectable()
export class WebhookInbox {
  constructor(private readonly prisma: PrismaService) {}

  /** `fresh` is false when this event was stored before. */
  async store(event: {
    provider: string;
    externalId: string;
    eventType: string;
    payload: Record<string, string | number | null>;
  }): Promise<{ id: string; fresh: boolean }> {
    const [row] = await this.prisma.webhookEvent.createManyAndReturn({
      data: [{ ...event, signatureValid: true }],
      skipDuplicates: true,
      select: { id: true },
    });
    if (row) return { id: row.id, fresh: true };
    const { provider, externalId } = event;
    const existing = await this.prisma.webhookEvent.findUniqueOrThrow({
      where: { provider_externalId: { provider, externalId } },
      select: { id: true },
    });
    return { id: existing.id, fresh: false };
  }

  find(id: string): Promise<InboxEvent | null> {
    return this.prisma.webhookEvent.findUnique({
      where: { id },
      select: {
        id: true,
        provider: true,
        externalId: true,
        eventType: true,
        payload: true,
        status: true,
        attempts: true,
      },
    });
  }

  async finish(
    id: string,
    result: { status: 'PROCESSED' | 'IGNORED'; workspaceId: string | null; note?: string },
  ): Promise<void> {
    await this.prisma.webhookEvent.updateMany({
      where: { id },
      data: {
        status: result.status,
        workspaceId: result.workspaceId,
        processedAt: new Date(),
        error: result.note ?? null,
        attempts: { increment: 1 },
      },
    });
  }

  /** `error` is a code, never provider text. */
  async fail(id: string, error: string): Promise<void> {
    await this.prisma.webhookEvent.updateMany({
      where: { id, status: { in: ['RECEIVED', 'FAILED'] } },
      data: { status: 'FAILED', error, attempts: { increment: 1 } },
    });
  }

  /** Stored but not finished: a lost job, or a failure worth another try within 3 days. */
  async waiting(now: Date, limit: number): Promise<Array<{ id: string; attempts: number }>> {
    return this.prisma.webhookEvent.findMany({
      where: {
        status: { in: ['RECEIVED', 'FAILED'] },
        attempts: { lt: MAX_ATTEMPTS },
        receivedAt: {
          lt: new Date(now.getTime() - 2 * 60_000),
          gt: new Date(now.getTime() - 3 * DAY),
        },
      },
      orderBy: { receivedAt: 'asc' },
      take: limit,
      select: { id: true, attempts: true },
    });
  }
}

/** `webhook-events-purge`: deletes received webhooks after 30 days. */
@Injectable()
export class WebhookEventsPurgeReconciler implements Reconciler {
  readonly key = 'webhook-events-purge';
  readonly description = 'Delete received webhooks after 30 days';

  constructor(private readonly prisma: PrismaService) {}

  async run(): Promise<ReconcileResult> {
    const { count } = await this.prisma.webhookEvent.deleteMany({
      where: { receivedAt: { lt: new Date(Date.now() - WEBHOOK_RETENTION_DAYS * DAY) } },
    });
    return { examined: count, acted: count };
  }
}
