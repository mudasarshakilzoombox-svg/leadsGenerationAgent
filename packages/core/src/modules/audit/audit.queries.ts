import { Inject, Injectable } from '@nestjs/common';
import {
  AUDIT_ACTIONS,
  AUDIT_ACTION_KEYS,
  type AuditLogPage,
  type AuditLogQuery,
  auditText,
  PLATFORM_AUDIT_ACTIONS,
  type PlatformAuditPage,
  type PlatformAuditQuery,
  SIGN_IN_AUDIT_ACTIONS,
} from '@lga/contracts';
import { APP_CONFIG } from '../../config/config.module.js';
import type { ApiEnv } from '../../config/env.js';
import { PrismaService } from '../../database/prisma.service.js';
import { Prisma } from '../../generated/prisma/client.js';
import { decodeCursor, pageOf } from '../../platform/pagination/cursor.js';
import type { WorkspaceAccess } from '../../tenancy/workspace-access.service.js';
import { auditDetail } from './domain/audit-detail.js';

interface Row {
  id: string;
  created_at: Date;
  action: string;
  metadata: unknown;
  kind: 'USER' | 'SUPPORT' | 'SYSTEM';
  actor_name: string | null;
}

interface PlatformRow {
  id: string;
  created_at: Date;
  action: string;
  metadata: unknown;
  request_id: string | null;
  actor_user_id: string | null;
  actor_name: string | null;
  workspace_id: string | null;
  workspace_name: string | null;
}

const and = (parts: Prisma.Sql[]) => Prisma.join(parts, ' AND ');

/** Reads of the audit trail: the customer's page (CMP-06) and the platform log (SA-05, §12). */
@Injectable()
export class AuditQueries {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG) private readonly env: Pick<ApiEnv, 'SESSION_PEPPER'>,
  ) {}

  /**
   * Everything recorded for one workspace, plus its members' sign-ins since they joined (those
   * rows have no workspace). Staff show as Support, never by name. Addresses, browsers and ids
   * stay on the server.
   */
  async workspace(access: WorkspaceAccess, query: AuditLogQuery): Promise<AuditLogPage> {
    const { workspaceId } = access;
    const at = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const [ws] = await this.prisma.$queryRaw<[{ tz: string }]>`
      SELECT default_timezone AS tz FROM workspaces WHERE id = ${workspaceId}::uuid`;
    const zone = ws.tz === 'UTC' || !ws.tz ? 'UTC' : ws.tz;
    const actions = query.group
      ? AUDIT_ACTION_KEYS.filter((a) => AUDIT_ACTIONS[a][0] === query.group)
      : null;
    const common: Prisma.Sql[] = [Prisma.sql`true`];
    if (at)
      common.push(
        Prisma.sql`(a.created_at, a.id) < (${new Date(at.k)}::timestamptz, ${at.id}::uuid)`,
      );
    if (actions) common.push(Prisma.sql`a.action = ANY(${actions}::text[])`);
    if (query.from)
      common.push(
        Prisma.sql`a.created_at >= (${query.from}::date::timestamp AT TIME ZONE ${zone}::text)`,
      );
    if (query.to)
      common.push(
        Prisma.sql`a.created_at < ((${query.to}::date + 1)::timestamp AT TIME ZONE ${zone}::text)`,
      );
    // Older rows recorded staff as USER: someone from the platform who is not a member.
    const support = Prisma.sql`(a.actor_type = 'SUPPORT' OR (u.platform_role = 'SUPER_ADMIN' AND m.user_id IS NULL))`;
    if (query.actor === 'support') common.push(support);
    else if (query.actor === 'system') common.push(Prisma.sql`a.actor_type = 'SYSTEM'`);
    else if (query.actor)
      common.push(Prisma.sql`a.actor_user_id = ${query.actor}::uuid AND NOT ${support}`);
    const take = query.limit + 1;
    const columns = Prisma.sql`a.id, a.created_at, a.action, a.metadata,
      CASE WHEN ${support} THEN 'SUPPORT' WHEN a.actor_type = 'SYSTEM' THEN 'SYSTEM' ELSE 'USER' END AS kind,
      CASE WHEN ${support} OR u.deleted_at IS NOT NULL THEN NULL ELSE coalesce(u.name, u.email) END AS actor_name`;
    const joins = Prisma.sql`LEFT JOIN users u ON u.id = a.actor_user_id
      LEFT JOIN workspace_members m ON m.workspace_id = ${workspaceId}::uuid AND m.user_id = a.actor_user_id`;
    const rows = await this.prisma.$queryRaw<Row[]>`
      SELECT * FROM (
        (SELECT ${columns} FROM audit_logs a ${joins}
          WHERE a.workspace_id = ${workspaceId}::uuid AND ${and(common)}
          ORDER BY a.created_at DESC, a.id DESC LIMIT ${take})
        UNION ALL
        (SELECT ${columns} FROM audit_logs a ${joins}
          WHERE a.workspace_id IS NULL AND a.action = ANY(${[...SIGN_IN_AUDIT_ACTIONS]}::text[])
            AND a.actor_user_id IN (
              SELECT user_id FROM workspace_members WHERE workspace_id = ${workspaceId}::uuid)
            AND a.created_at >= m.joined_at AND ${and(common)}
          ORDER BY a.created_at DESC, a.id DESC LIMIT ${take})
      ) x ORDER BY created_at DESC, id DESC LIMIT ${take}`;
    const page = pageOf(rows, query.limit, (r) => r.created_at, this.env.SESSION_PEPPER);
    return {
      data: page.rows.map((r) => ({
        id: r.id,
        at: r.created_at.toISOString(),
        actor: { kind: r.kind, name: r.actor_name },
        action: r.action,
        text: auditText(r.action),
        detail: auditDetail(r.metadata),
      })),
      nextCursor: page.nextCursor,
    };
  }

  /** What Super Admins did, wherever it applied. These rows outlive the workspace. */
  async platform(query: PlatformAuditQuery): Promise<PlatformAuditPage> {
    const at = decodeCursor(query.cursor, this.env.SESSION_PEPPER);
    const where: Prisma.Sql[] = [
      Prisma.sql`a.workspace_id IS NULL`,
      Prisma.sql`a.action = ANY(${query.action ? [query.action] : [...PLATFORM_AUDIT_ACTIONS]}::text[])`,
    ];
    if (at)
      where.push(
        Prisma.sql`(a.created_at, a.id) < (${new Date(at.k)}::timestamptz, ${at.id}::uuid)`,
      );
    if (query.actorUserId) where.push(Prisma.sql`a.actor_user_id = ${query.actorUserId}::uuid`);
    if (query.workspaceId)
      where.push(Prisma.sql`a.metadata ->> 'workspaceId' = ${query.workspaceId}`);
    if (query.from) where.push(Prisma.sql`a.created_at >= ${new Date(query.from)}`);
    if (query.to)
      where.push(Prisma.sql`a.created_at < ${new Date(new Date(query.to).getTime() + 86_400_000)}`);
    const [rows, admins] = await Promise.all([
      this.prisma.$queryRaw<PlatformRow[]>`
        SELECT a.id, a.created_at, a.action, a.metadata, a.request_id, a.actor_user_id,
          coalesce(u.name, u.email) AS actor_name,
          a.metadata ->> 'workspaceId' AS workspace_id, w.name AS workspace_name
        FROM audit_logs a
        LEFT JOIN users u ON u.id = a.actor_user_id
        LEFT JOIN workspaces w ON w.id::text = a.metadata ->> 'workspaceId'
        WHERE ${and(where)}
        ORDER BY a.created_at DESC, a.id DESC LIMIT ${query.limit + 1}`,
      this.prisma.user.findMany({
        where: { platformRole: 'SUPER_ADMIN', deletedAt: null },
        orderBy: { createdAt: 'asc' },
        select: { id: true, name: true, email: true },
      }),
    ]);
    const page = pageOf(rows, query.limit, (r) => r.created_at, this.env.SESSION_PEPPER);
    return {
      data: page.rows.map((r) => ({
        id: r.id,
        at: r.created_at.toISOString(),
        actor: { id: r.actor_user_id, name: r.actor_name ?? 'System' },
        action: r.action,
        text: auditText(r.action),
        workspace: r.workspace_id ? { id: r.workspace_id, name: r.workspace_name } : null,
        detail: auditDetail(r.metadata),
        requestId: r.request_id,
      })),
      nextCursor: page.nextCursor,
      admins: admins.map((a) => ({ id: a.id, name: a.name ?? a.email })),
    };
  }
}
