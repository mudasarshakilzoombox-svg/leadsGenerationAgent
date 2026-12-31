import { Inject, Injectable } from '@nestjs/common';
import {
  type NotificationPage,
  type NotificationPreferences,
  type NotificationQuery,
  type NotificationRefs,
  NotificationRefsSchema,
  type NotificationType,
  NotificationTypeSchema,
  parseNotificationPreferences,
  type UpdateNotificationPreferences,
} from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { ApiEnv } from '../../../config/env.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import { afterDesc, decodeCursor, pageOf } from '../../../platform/pagination/cursor.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { type NotificationFacts, notificationText } from '../domain/index.js';

const nameOf = (u: { name: string | null; email: string } | null | undefined) =>
  u ? (u.name ?? u.email) : null;

/**
 * The bell and the preferences of the signed-in member (NOT-01, NOT-02, ADR-0067). Every query is
 * bound to the caller: nobody reads or changes someone else's.
 */
@Injectable()
export class NotificationCenter {
  constructor(@Inject(APP_CONFIG) private readonly env: ApiEnv) {}

  async list(access: WorkspaceAccess, query: NotificationQuery): Promise<NotificationPage> {
    const position = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const rows = await access.db.notification.findMany({
      where: { ...this.mine(access), ...(position ? afterDesc('createdAt', position) : {}) },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: { id: true, type: true, refs: true, readAt: true, createdAt: true },
    });
    const page = pageOf(rows, query.limit, (r) => r.createdAt, this.env.SESSION_PEPPER);
    const known = page.rows.flatMap((r) => {
      // A type that was removed from the catalog since is not shown.
      const type = NotificationTypeSchema.safeParse(r.type);
      const refs = NotificationRefsSchema.safeParse(r.refs);
      return type.success && refs.success ? [{ ...r, type: type.data, refs: refs.data }] : [];
    });
    const facts = await this.facts(access, known);
    return {
      data: known.map((r) => ({
        id: r.id,
        type: r.type,
        ...notificationText(r.type, r.refs, facts),
        createdAt: r.createdAt.toISOString(),
        readAt: r.readAt?.toISOString() ?? null,
      })),
      nextCursor: page.nextCursor,
    };
  }

  unreadCount(access: WorkspaceAccess): Promise<number> {
    return access.db.notification.count({ where: { ...this.mine(access), readAt: null } });
  }

  async markRead(access: WorkspaceAccess, id: string): Promise<number> {
    const { count } = await access.db.notification.updateMany({
      where: { ...this.mine(access), id, readAt: null },
      data: { readAt: new Date() },
    });
    if (count === 0) {
      const exists = await access.db.notification.findFirst({
        where: { ...this.mine(access), id },
        select: { id: true },
      });
      if (!exists) throw new DomainError('NOT_FOUND', 'Notification not found.');
    }
    return this.unreadCount(access);
  }

  async markAllRead(access: WorkspaceAccess): Promise<number> {
    await access.db.notification.updateMany({
      where: { ...this.mine(access), readAt: null },
      data: { readAt: new Date() },
    });
    return this.unreadCount(access);
  }

  async preferences(access: WorkspaceAccess): Promise<NotificationPreferences> {
    const member = await access.db.workspaceMember.findFirst({
      where: { workspaceId: access.workspaceId, userId: access.userId },
      select: { notificationPreferences: true },
    });
    return parseNotificationPreferences(member?.notificationPreferences);
  }

  async setPreferences(
    access: WorkspaceAccess,
    change: UpdateNotificationPreferences,
  ): Promise<NotificationPreferences> {
    const where = { workspaceId: access.workspaceId, userId: access.userId };
    await access.db.$transaction(async (tx) => {
      // Locked: two switches flipped at once must not undo each other.
      const [row] = await tx.$queryRaw<Array<{ id: string; prefs: unknown }>>`
        SELECT id, notification_preferences AS prefs FROM workspace_members
        WHERE workspace_id = ${where.workspaceId}::uuid AND user_id = ${where.userId}::uuid
        FOR UPDATE`;
      if (!row) throw new DomainError('NOT_FOUND', 'Member not found.');
      const current = parseNotificationPreferences(row.prefs);
      const next: NotificationPreferences = {
        dailyDigest: change.dailyDigest ?? current.dailyDigest,
        emails: { ...current.emails, ...change.emails },
      };
      await tx.workspaceMember.updateMany({
        where,
        data: { notificationPreferences: next as unknown as Prisma.InputJsonValue },
      });
    });
    return this.preferences(access);
  }

  private mine(access: WorkspaceAccess) {
    return { workspaceId: access.workspaceId, userId: access.userId };
  }

  /** Looks up what the notifications are about, once per kind, in this workspace only. */
  private async facts(
    access: WorkspaceAccess,
    rows: Array<{ type: NotificationType; refs: NotificationRefs }>,
  ): Promise<NotificationFacts> {
    const { db, workspaceId } = access;
    const where = (key: Exclude<keyof NotificationRefs, 'code' | 'used' | 'limit' | 'period'>) => ({
      workspaceId,
      id: { in: [...new Set(rows.flatMap((r) => r.refs[key] ?? []))] },
    });
    const has = (key: keyof NotificationRefs) => rows.some((r) => r.refs[key]);
    const byId = <T extends { id: string }, V>(list: T[], value: (row: T) => V) =>
      new Map(list.map((row) => [row.id, value(row)]));
    const [
      campaigns,
      approvals,
      leadRuns,
      mailboxes,
      tasks,
      profiles,
      discoveryRuns,
      imports,
      supportSessions,
    ] = await Promise.all([
      has('campaignId')
        ? db.campaign.findMany({
            where: { ...where('campaignId'), deletedAt: null },
            select: { id: true, name: true },
          })
        : [],
      has('approvalId')
        ? db.campaignApproval.findMany({
            where: where('approvalId'),
            select: { id: true, status: true, requestedByUserId: true, decidedByUserId: true },
          })
        : [],
      has('leadRunId')
        ? db.campaignLeadRun.findMany({
            where: where('leadRunId'),
            select: { id: true, kind: true, enrolled: true, draftsQueued: true },
          })
        : [],
      has('mailboxId')
        ? db.inboxConnection.findMany({
            where: { ...where('mailboxId'), deletedAt: null },
            select: { id: true, emailAddress: true },
          })
        : [],
      has('taskId')
        ? db.task.findMany({
            where: where('taskId'),
            select: {
              id: true,
              conversationId: true,
              conversation: { select: { contact: { select: { fullName: true } } } },
              message: {
                select: {
                  classification: { select: { category: true, overriddenCategory: true } },
                },
              },
            },
          })
        : [],
      has('businessProfileId')
        ? db.businessProfile.findMany({
            where: { ...where('businessProfileId'), deletedAt: null },
            select: { id: true, name: true },
          })
        : [],
      has('discoveryRunId')
        ? db.discoveryRun.findMany({
            where: where('discoveryRunId'),
            select: { id: true, status: true, resultsNew: true },
          })
        : [],
      has('importBatchId')
        ? db.importBatch.findMany({
            where: where('importBatchId'),
            select: { id: true, status: true, rowsImported: true, rowsUpdated: true },
          })
        : [],
      has('supportSessionId')
        ? db.supportSession.findMany({
            where: where('supportSessionId'),
            select: { id: true, reason: true },
          })
        : [],
    ]);
    const people = [
      ...new Set(approvals.flatMap((a) => [a.requestedByUserId, a.decidedByUserId])),
    ].filter((id): id is string => !!id);
    const members = people.length
      ? await db.workspaceMember.findMany({
          where: { workspaceId, userId: { in: people } },
          select: { userId: true, user: { select: { name: true, email: true } } },
        })
      : [];
    const names = new Map(members.map((m) => [m.userId, nameOf(m.user)]));
    return {
      campaigns: byId(campaigns, (c) => ({ name: c.name })),
      approvals: byId(approvals, (a) => ({
        status: a.status,
        requestedBy: (a.requestedByUserId && names.get(a.requestedByUserId)) || null,
        decidedBy: (a.decidedByUserId && names.get(a.decidedByUserId)) || null,
      })),
      leadRuns: byId(leadRuns, (r) => r),
      mailboxes: byId(mailboxes, (m) => ({ address: m.emailAddress })),
      tasks: byId(tasks, (t) => ({
        conversationId: t.conversationId,
        contactName: t.conversation.contact?.fullName ?? null,
        category:
          t.message.classification?.overriddenCategory ??
          t.message.classification?.category ??
          null,
      })),
      profiles: byId(profiles, (p) => ({ name: p.name })),
      discoveryRuns: byId(discoveryRuns, (r) => ({ status: r.status, found: r.resultsNew })),
      imports: byId(imports, (b) => ({
        status: b.status,
        imported: b.rowsImported,
        updated: b.rowsUpdated,
      })),
      supportSessions: byId(supportSessions, (s) => ({ reason: s.reason })),
    };
  }
}
