import { Inject, Injectable } from '@nestjs/common';
import {
  JOB_NAMES,
  type JobEnvelope,
  parseNotificationPreferences,
  QUEUE_NAMES,
  REPLY_CATEGORY_LABELS,
} from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { z } from 'zod';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { ROLE_KEYS, ROLES } from '../../../platform/tenancy/permissions.js';
import { createJobEnvelope, jobId } from '../../../queue/jobs.js';
import { QueueRegistry } from '../../../queue/queue.module.js';
import { digestDue, digestTimezone } from '../domain/index.js';
import { SYSTEM_MAILER, type SystemMailer } from '../system-mailer.js';
import { renderEmail } from '../templates.js';

const PAGE = 500;
/** Names shown in one digest; the rest is a number. */
export const DIGEST_MAX_LINES = 10;

const DigestArgsSchema = z.strictObject({ localDate: z.iso.date() });
/** Who can answer a reply gets the digest. */
const DIGEST_ROLES = ROLE_KEYS.filter((r) =>
  (ROLES[r].permissions as readonly string[]).includes('inbox.reply'),
);

const dateOf = (day: string) => new Date(`${day}T00:00:00.000Z`);
const dayOf = (date: Date | null) => date?.toISOString().slice(0, 10) ?? null;

/**
 * The daily digest of replies needing attention (NOT-02 AC1, ADR-0067). The dispatcher picks the
 * members whose local time passed 07:00; one job per member and workspace writes the email. Names
 * and categories are read at send time and never enter a job.
 */
@Injectable()
export class DigestService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queues: QueueRegistry,
    @Inject(SYSTEM_MAILER) private readonly mailer: SystemMailer,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
    @InjectPinoLogger(DigestService.name) private readonly logger: PinoLogger,
  ) {}

  /** `notify.digest-dispatch` (platform): enqueues the digests due now. */
  async dispatch(now: Date = new Date()): Promise<{ examined: number; queued: number }> {
    let examined = 0;
    let queued = 0;
    let cursor: string | undefined;
    for (;;) {
      const members = await this.prisma.workspaceMember.findMany({
        where: {
          roleKey: { in: DIGEST_ROLES },
          user: { deletedAt: null, emailVerifiedAt: { not: null } },
          workspace: {
            deletedAt: null,
            status: { notIn: ['CLOSED', 'PENDING_DELETION'] },
            tasks: { some: { status: 'OPEN' } },
          },
          ...(cursor ? { id: { gt: cursor } } : {}),
        },
        orderBy: { id: 'asc' },
        take: PAGE,
        select: {
          id: true,
          workspaceId: true,
          digestSentOn: true,
          notificationPreferences: true,
          user: { select: { timezone: true } },
          workspace: { select: { defaultTimezone: true } },
        },
      });
      for (const m of members) {
        if (!parseNotificationPreferences(m.notificationPreferences).dailyDigest) continue;
        const due = digestDue(
          now,
          digestTimezone(m.user.timezone, m.workspace.defaultTimezone),
          dayOf(m.digestSentOn),
        );
        if (!due) continue;
        await this.queues.get(QUEUE_NAMES.notifications).add(
          JOB_NAMES.notifyDigest,
          createJobEnvelope({
            workspaceId: m.workspaceId,
            requestId: 'digest',
            actorUserId: null,
            entity: { type: 'workspace_member', id: m.id },
            args: { localDate: due.localDate },
          }),
          {
            // One job per member and day: later ticks of the same morning are dropped.
            jobId: jobId('digest', m.id, due.localDate),
            attempts: 5,
            backoff: { type: 'exponential', delay: 30_000 },
            removeOnComplete: { age: 2 * 86_400 },
            removeOnFail: { age: 2 * 86_400 },
          },
        );
        queued++;
      }
      examined += members.length;
      if (members.length < PAGE) return { examined, queued };
      cursor = members.at(-1)!.id;
    }
  }

  /** `notify.digest`: one member's email. */
  async deliver(envelope: JobEnvelope, now: Date = new Date()): Promise<'sent' | 'skipped'> {
    const { localDate } = DigestArgsSchema.parse(envelope.args);
    const { workspaceId } = envelope;
    if (!workspaceId) return 'skipped';
    // Everything is read again: the choice, the role and the time may have changed since.
    const member = await this.prisma.workspaceMember.findFirst({
      where: { id: envelope.entity.id, workspaceId, roleKey: { in: DIGEST_ROLES } },
      select: {
        id: true,
        userId: true,
        digestSentOn: true,
        notificationPreferences: true,
        user: { select: { email: true, name: true, timezone: true, deletedAt: true } },
        workspace: { select: { name: true, slug: true, defaultTimezone: true, deletedAt: true } },
      },
    });
    if (!member || member.user.deletedAt || member.workspace.deletedAt) return 'skipped';
    if (!parseNotificationPreferences(member.notificationPreferences).dailyDigest) return 'skipped';
    const due = digestDue(
      now,
      digestTimezone(member.user.timezone, member.workspace.defaultTimezone),
      dayOf(member.digestSentOn),
    );
    if (!due || due.localDate !== localDate) return 'skipped';

    const lines = await this.openReplies(workspaceId, member.userId, due.cutoff, now);
    if (lines.total === 0) return 'skipped';

    // Claimed before sending: a crash loses one digest, never sends two.
    const today = dateOf(due.localDate);
    const { count } = await this.prisma.workspaceMember.updateMany({
      where: {
        id: member.id,
        workspaceId,
        OR: [{ digestSentOn: null }, { digestSentOn: { lt: today } }],
      },
      data: { digestSentOn: today },
    });
    if (count === 0) return 'skipped';
    const rest = lines.total - lines.shown.length;
    try {
      await this.mailer.send({
        to: member.user.email,
        template: 'reply.digest',
        ...renderEmail('reply.digest', {
          name: member.user.name,
          workspaceName: member.workspace.name,
          count: lines.total,
          items: [
            ...lines.shown.map((l) => ({
              label: l.label,
              link: this.link(`/${member.workspace.slug}/inbox?c=${l.conversationId}`),
            })),
          ],
          ...(rest > 0 ? { summaryLines: [`And ${rest} more in the inbox.`] } : {}),
          link: this.link(`/${member.workspace.slug}/inbox`),
        }),
      });
    } catch (error) {
      // The mail server refused it: nothing was sent, so the retry may claim the day again.
      await this.prisma.workspaceMember.updateMany({
        where: { id: member.id, workspaceId, digestSentOn: today },
        data: { digestSentOn: member.digestSentOn },
      });
      throw error;
    }
    this.logger.info({ workspaceId, memberId: member.id, count: lines.total }, 'Digest sent');
    return 'sent';
  }

  /** Replies open since before 07:00: the member's own and the ones nobody has. Newest first. */
  private async openReplies(workspaceId: string, userId: string, cutoff: Date, now: Date) {
    const tasks = await this.prisma.task.findMany({
      where: {
        workspaceId,
        status: 'OPEN',
        createdAt: { lte: cutoff },
        AND: [
          { OR: [{ assigneeUserId: userId }, { assigneeUserId: null }] },
          { conversation: { OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }] } },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      distinct: ['conversationId'],
      take: 1_000,
      select: {
        type: true,
        conversationId: true,
        conversation: {
          select: { contact: { select: { fullName: true, company: { select: { name: true } } } } },
        },
        message: {
          select: { classification: { select: { category: true, overriddenCategory: true } } },
        },
      },
    });
    return {
      total: tasks.length,
      shown: tasks.slice(0, DIGEST_MAX_LINES).map((t) => {
        const contact = t.conversation.contact;
        const who = [contact?.fullName ?? 'Someone', contact?.company?.name]
          .filter(Boolean)
          .join(', ');
        const c = t.message.classification;
        const category = c?.overriddenCategory ?? c?.category;
        const what =
          t.type === 'REVIEW_CLASSIFICATION' || !category
            ? 'Needs review'
            : REPLY_CATEGORY_LABELS[category];
        return { conversationId: t.conversationId, label: `${who}: ${what}` };
      }),
    };
  }

  private link(path: string): string {
    return new URL(path, this.env.APP_ORIGIN).toString();
  }
}
