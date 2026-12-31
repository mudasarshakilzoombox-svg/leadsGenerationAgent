import { Inject, Injectable } from '@nestjs/common';
import {
  type ActiveSupport,
  SUPPORT_RULES,
  type SupportEndReason,
  type SupportSessionPage,
  type SupportSessionQuery,
} from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { afterDesc, decodeCursor, pageOf } from '../../../platform/pagination/cursor.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { type ActiveSession, generateToken, hashSessionToken } from '../../identity/index.js';
import { Notifier } from '../../notifications/index.js';

const MINUTE = 60_000;
const running = { id: true, workspaceId: true, adminUserId: true } as const;
type Running = Prisma.SupportSessionGetPayload<{ select: typeof running }>;

/**
 * Support access (PRD SA-05, 08-authentication §10, ADR-0071): a Super Admin looks into one
 * workspace for 30 minutes, with a reason the customer reads. It is a session of its own next to
 * the admin's sign-in, so it never changes who they are, and it is read from the database on every
 * request, so ending it works at once. Start, write mode and end are in both audit logs.
 */
@Injectable()
export class SupportAccess {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly notifier: Notifier,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv & { SESSION_PEPPER?: string },
    @InjectPinoLogger(SupportAccess.name) private readonly logger: PinoLogger,
  ) {}

  /** Starts access and ends the one this admin still had. The token goes into the cookie only. */
  async start(
    session: Pick<ActiveSession, 'id' | 'userId'>,
    input: { workspaceId: string; reason: string },
    meta: RequestMeta,
  ): Promise<{ token: string; support: ActiveSupport; slug: string }> {
    const { userId } = session;
    const { workspaceId, reason } = input;
    const token = generateToken();
    const now = new Date();
    const { row, slug, owners } = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`support:${userId}`}, 0))`;
      const ws = await tx.workspace.findFirst({
        where: { id: workspaceId, deletedAt: null, status: { not: 'CLOSED' } },
        select: { slug: true, members: { select: { userId: true, roleKey: true } } },
      });
      if (!ws) throw new DomainError('NOT_FOUND', 'Workspace not found.');
      if (ws.members.some((m) => m.userId === userId))
        throw new DomainError('CONFLICT', 'You are a member of this workspace. Open it directly.');
      const before = await tx.supportSession.findMany({
        where: { adminUserId: userId, endedAt: null },
        select: running,
      });
      for (const old of before) await this.close(tx, old, 'REPLACED', meta);
      const created = await tx.supportSession.create({
        data: {
          workspaceId,
          adminUserId: userId,
          adminSessionId: session.id,
          tokenHash: this.hash(token),
          reason,
          startedAt: now,
          expiresAt: new Date(now.getTime() + SUPPORT_RULES.sessionMinutes * MINUTE),
        },
        select: { id: true, workspaceId: true, expiresAt: true, writeUntil: true },
      });
      await this.audit.recordPlatform(
        {
          action: 'support.started',
          actorUserId: userId,
          targetType: 'support_session',
          targetId: created.id,
          reason,
          reasonForCustomer: true,
        },
        workspaceId,
        meta,
        tx,
      );
      return {
        row: created,
        slug: ws.slug,
        owners: ws.members.filter((m) => m.roleKey === 'OWNER').map((m) => m.userId),
      };
    });
    this.logger.info({ workspaceId, supportSessionId: row.id }, 'support.started');
    await this.notifier.notify({
      workspaceId,
      type: 'support.access_started',
      userIds: owners,
      refs: { supportSessionId: row.id },
      occurrence: row.id,
      requestId: meta.requestId,
    });
    return { token, support: toActive(row), slug };
  }

  /** The running session behind the cookie, if it belongs to this sign-in. */
  async resolve(
    token: string | undefined,
    session: Pick<ActiveSession, 'id' | 'userId'>,
  ): Promise<ActiveSupport | null> {
    if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    const row = await this.prisma.supportSession.findUnique({
      where: { tokenHash: this.hash(token) },
      select: {
        id: true,
        workspaceId: true,
        adminUserId: true,
        adminSessionId: true,
        expiresAt: true,
        writeUntil: true,
        endedAt: true,
      },
    });
    if (
      !row ||
      row.endedAt ||
      row.expiresAt <= new Date() ||
      row.adminUserId !== session.userId ||
      row.adminSessionId !== session.id
    )
      return null;
    return toActive(row);
  }

  /** Ten minutes of changes, confirmed by typing the workspace name; never past the session. */
  async enableWrite(
    support: ActiveSupport,
    workspaceName: string,
    adminUserId: string,
    meta: RequestMeta,
  ): Promise<ActiveSupport> {
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const ws = await tx.workspace.findUnique({
        where: { id: support.workspaceId },
        select: { name: true },
      });
      if (!ws || ws.name.trim() !== workspaceName.trim())
        throw new DomainError('VALIDATION_FAILED', 'That is not the name of this workspace.', {
          errors: [
            {
              pointer: '/workspaceName',
              code: 'name_mismatch',
              message: 'That is not the name of this workspace.',
            },
          ],
        });
      const writeUntil = new Date(
        Math.min(
          now.getTime() + SUPPORT_RULES.writeMinutes * MINUTE,
          new Date(support.expiresAt).getTime(),
        ),
      );
      const { count } = await tx.supportSession.updateMany({
        where: { id: support.id, workspaceId: support.workspaceId, endedAt: null },
        data: { writeUntil },
      });
      if (count === 0) throw new DomainError('CONFLICT', 'This support session has ended.');
      await this.audit.recordPlatform(
        {
          action: 'support.write_enabled',
          actorUserId: adminUserId,
          targetType: 'support_session',
          targetId: support.id,
        },
        support.workspaceId,
        meta,
        tx,
      );
      return { ...support, writeUntil: writeUntil.toISOString() };
    });
  }

  /** Ends one session; ending it twice changes nothing. */
  async end(id: string, reason: SupportEndReason, meta: RequestMeta): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const row = await tx.supportSession.findUnique({ where: { id }, select: running });
      if (!row) throw new DomainError('NOT_FOUND', 'Support session not found.');
      await this.close(tx, row, reason, meta);
    });
  }

  /** Ends what this sign-in has running: by hand, or because it signs out. */
  async endForSignIn(
    adminSessionId: string,
    meta: RequestMeta,
    reason: SupportEndReason = 'SIGNED_OUT',
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const rows = await tx.supportSession.findMany({
        where: { adminSessionId, endedAt: null },
        select: running,
      });
      for (const row of rows) await this.close(tx, row, reason, meta);
    });
  }

  /** The two-step check gave the sign-in a new session id (rotation): access moves with it. */
  async follow(fromSessionId: string, toSessionId: string): Promise<void> {
    await this.prisma.supportSession.updateMany({
      where: { adminSessionId: fromSessionId, endedAt: null },
      data: { adminSessionId: toSessionId },
    });
  }

  /** Every support session, newest first. */
  async list(query: SupportSessionQuery): Promise<SupportSessionPage> {
    const secret = this.secret();
    const position = decodeCursor(query.cursor, secret);
    const rows = await this.prisma.supportSession.findMany({
      where: {
        ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}),
        ...(position ? afterDesc('startedAt', position) : {}),
      },
      orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
      take: query.limit + 1,
      select: {
        id: true,
        workspaceId: true,
        reason: true,
        startedAt: true,
        expiresAt: true,
        writeUntil: true,
        endedAt: true,
        endReason: true,
        workspace: { select: { name: true } },
        admin: { select: { name: true, email: true } },
      },
    });
    const page = pageOf(rows, query.limit, (r) => r.startedAt, secret);
    const now = new Date();
    return {
      data: page.rows.map((r) => {
        // Expired but not swept yet: it already stopped working.
        const endedAt = r.endedAt ?? (r.expiresAt <= now ? r.expiresAt : null);
        return {
          id: r.id,
          workspaceId: r.workspaceId,
          workspaceName: r.workspace.name,
          adminName: r.admin.name ?? r.admin.email,
          reason: r.reason,
          startedAt: r.startedAt.toISOString(),
          expiresAt: r.expiresAt.toISOString(),
          writeUntil: r.writeUntil?.toISOString() ?? null,
          endedAt: endedAt?.toISOString() ?? null,
          endReason: endedAt ? ((r.endReason as SupportEndReason | null) ?? 'EXPIRED') : null,
        };
      }),
      nextCursor: page.nextCursor,
    };
  }

  /** Writes the end of sessions whose time ran out. */
  async endExpired(now: Date): Promise<number> {
    const rows = await this.prisma.supportSession.findMany({
      where: { endedAt: null, expiresAt: { lte: now } },
      select: { ...running, expiresAt: true },
      take: 100,
    });
    for (const row of rows)
      await this.prisma.$transaction((tx) => this.close(tx, row, 'EXPIRED', {}, row.expiresAt));
    return rows.length;
  }

  // ---------------------------------------------------------------- internals

  private async close(
    tx: Prisma.TransactionClient,
    row: Running,
    reason: SupportEndReason,
    meta: RequestMeta,
    endedAt: Date = new Date(),
  ): Promise<void> {
    const { count } = await tx.supportSession.updateMany({
      where: { id: row.id, endedAt: null },
      data: { endedAt, endReason: reason },
    });
    if (count === 0) return;
    await this.audit.recordPlatform(
      {
        action: 'support.ended',
        actorUserId: row.adminUserId,
        targetType: 'support_session',
        targetId: row.id,
        metadata: { how: reason },
      },
      row.workspaceId,
      meta,
      tx,
    );
    this.logger.info(
      { workspaceId: row.workspaceId, supportSessionId: row.id, reason },
      'support.ended',
    );
  }

  /** SHA-256(token || pepper), like sign-in sessions. */
  private hash(token: string) {
    return hashSessionToken(token, this.secret());
  }

  /** Only the API has it; the worker only ends sessions. */
  private secret(): string {
    if (!this.env.SESSION_PEPPER) throw new Error('Support access needs SESSION_PEPPER');
    return this.env.SESSION_PEPPER;
  }
}

const toActive = (r: {
  id: string;
  workspaceId: string;
  expiresAt: Date;
  writeUntil: Date | null;
}): ActiveSupport => ({
  id: r.id,
  workspaceId: r.workspaceId,
  expiresAt: r.expiresAt.toISOString(),
  writeUntil: r.writeUntil && r.writeUntil > new Date() ? r.writeUntil.toISOString() : null,
});

/** `support-sessions-expired`: the end of a session that ran out is audited too (SA-05). */
@Injectable()
export class SupportSessionsExpiredReconciler implements Reconciler {
  readonly key = 'support-sessions-expired';
  readonly description = 'Record the end of support sessions whose time ran out';

  constructor(private readonly support: SupportAccess) {}

  async run(): Promise<ReconcileResult> {
    const acted = await this.support.endExpired(new Date());
    return { examined: acted, acted };
  }
}
