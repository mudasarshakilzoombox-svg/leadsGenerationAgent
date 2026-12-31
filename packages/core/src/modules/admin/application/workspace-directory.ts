import { Inject, Injectable } from '@nestjs/common';
import {
  type AdminWorkspace,
  type AdminWorkspaceDetail,
  type AdminWorkspacePage,
  type AdminWorkspaceQuery,
  CUSTOM_LIMIT_KEYS,
  type CustomLimitKey,
  type SendingStanding,
} from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { decodeCursor, encodeCursor } from '../../../platform/pagination/cursor.js';
import { CreditsService, EntitlementService } from '../../billing/index.js';
import { toCredits } from '../../billing/domain/index.js';
import { KillSwitchAdmin } from './kill-switch-admin.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;

interface Row {
  id: string;
  name: string;
  slug: string;
  plan_key: string;
  status: string;
  standing: SendingStanding;
  standing_reason: string | null;
  created_at: Date;
  trial_ends_at: Date | null;
  sends: number;
  hard_bounces: number;
  contacted: number;
  unsubscribes: number;
  last_activity: Date | null;
  members: number;
  contacts: number;
  credits: bigint;
}

const ORDER = {
  newest: Prisma.sql`created_at DESC, id DESC`,
  name: Prisma.sql`lower(name), id`,
  sends: Prisma.sql`sends DESC, id DESC`,
  bounces: Prisma.sql`hard_bounces::float8 / nullif(sends, 0) DESC NULLS LAST, id DESC`,
  activity: Prisma.sql`last_activity DESC NULLS LAST, id DESC`,
} satisfies Record<AdminWorkspaceQuery['sort'], Prisma.Sql>;

/**
 * Every workspace with the numbers an operator needs (PRD SA-01, SA-02 AC2, ADR-0071): names and
 * counts only, never a contact or a message. Sends, bounces and unsubscribes are counted exactly
 * like the daily standing check (`workspace-standing-flag`), so a flag can be explained.
 */
@Injectable()
export class WorkspaceDirectory {
  constructor(
    private readonly prisma: PrismaService,
    private readonly credits: CreditsService,
    private readonly entitlements: EntitlementService,
    private readonly switches: KillSwitchAdmin,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv & { SESSION_PEPPER?: string },
  ) {}

  async list(query: AdminWorkspaceQuery): Promise<AdminWorkspacePage> {
    // The sorts are computed values that move, so the signed cursor holds a position in the list.
    const secret = this.env.SESSION_PEPPER ?? '';
    const at = decodeCursor(query.cursor, secret);
    const offset = at?.id === query.sort ? Number(at.k) || 0 : 0;
    const rows = await this.rows(query, offset, query.limit + 1);
    return {
      data: rows.slice(0, query.limit).map(toWorkspace),
      nextCursor:
        rows.length > query.limit
          ? encodeCursor({ k: String(offset + query.limit), id: query.sort }, secret)
          : null,
    };
  }

  async get(workspaceId: string): Promise<AdminWorkspaceDetail> {
    const [row] = await this.rows({ q: workspaceId, sort: 'newest' }, 0, 1);
    if (!row || row.id !== workspaceId) throw new DomainError('NOT_FOUND', 'Workspace not found.');
    const [balance, limits, customLimits, switches] = await Promise.all([
      this.credits.balance(workspaceId),
      this.entitlements.fresh(workspaceId),
      this.entitlements.customLimits(workspaceId),
      this.switches.list(),
    ]);
    return {
      ...toWorkspace(row),
      creditsReserved: toCredits(balance.reservedMillicredits),
      limits: Object.fromEntries(CUSTOM_LIMIT_KEYS.map((k) => [k, limits[k]])) as Record<
        CustomLimitKey,
        number | null
      >,
      customLimits,
      killSwitches: switches.filter((s) => s.workspaceId === workspaceId),
    };
  }

  private rows(
    query: Pick<AdminWorkspaceQuery, 'q' | 'plan' | 'status' | 'standing' | 'flagged' | 'sort'>,
    offset: number,
    limit: number,
  ): Promise<Row[]> {
    const since = new Date(Date.now() - 7 * DAY_MS);
    const where = [Prisma.sql`w.deleted_at IS NULL`, Prisma.sql`w.status <> 'CLOSED'`];
    if (query.q) {
      const like = `%${query.q.replace(/[\\%_]/g, '\\$&')}%`;
      where.push(
        UUID.test(query.q)
          ? Prisma.sql`w.id = ${query.q}::uuid`
          : Prisma.sql`(w.name ILIKE ${like} OR w.slug ILIKE ${like})`,
      );
    }
    if (query.plan) where.push(Prisma.sql`w.plan_key = ${query.plan}`);
    if (query.status) where.push(Prisma.sql`w.status::text = ${query.status}`);
    if (query.standing) where.push(Prisma.sql`w.sending_standing::text = ${query.standing}`);
    if (query.flagged) where.push(Prisma.sql`w.sending_standing <> 'GOOD'`);
    return this.prisma.$queryRaw<Row[]>`
      WITH page AS (
        SELECT * FROM (
          SELECT w.id, w.name, w.slug, w.plan_key, w.status::text AS status,
            w.sending_standing::text AS standing, w.standing_reason, w.created_at, w.trial_ends_at,
            coalesce(m.sends, 0)::int AS sends, coalesce(m.hard_bounces, 0)::int AS hard_bounces,
            coalesce(m.contacted, 0)::int AS contacted, a.last_activity
          FROM workspaces w
          LEFT JOIN (
            SELECT workspace_id, count(*) AS sends,
              count(*) FILTER (WHERE bounce_type = 'HARD') AS hard_bounces,
              count(DISTINCT contact_id) AS contacted
            FROM messages
            WHERE direction = 'OUTBOUND' AND reply_id IS NULL AND created_at >= ${since}
              AND (status = 'SENT' OR bounce_type = 'HARD')
            GROUP BY workspace_id
          ) m ON m.workspace_id = w.id
          LEFT JOIN LATERAL (
            SELECT max(s.last_seen_at) AS last_activity FROM workspace_members wm
            JOIN sessions s ON s.user_id = wm.user_id WHERE wm.workspace_id = w.id
          ) a ON true
          WHERE ${Prisma.join(where, ' AND ')}
        ) x
        ORDER BY ${ORDER[query.sort]} LIMIT ${limit} OFFSET ${offset}
      )
      SELECT p.*,
        (SELECT count(*)::int FROM unsubscribes u
          WHERE u.workspace_id = p.id AND u.occurred_at >= ${since}) AS unsubscribes,
        (SELECT count(*)::int FROM workspace_members wm WHERE wm.workspace_id = p.id) AS members,
        (SELECT count(*)::int FROM contacts c
          WHERE c.workspace_id = p.id AND c.deleted_at IS NULL) AS contacts,
        greatest(
          coalesce((SELECT sum(g.remaining_millicredits) FROM credit_grants g
            WHERE g.workspace_id = p.id AND g.expires_at > now()), 0)
          - coalesce((SELECT sum(l.quantity) FROM usage_ledger l
            WHERE l.workspace_id = p.id AND l.metric = 'CREDITS' AND l.status = 'RESERVED'), 0),
          0)::bigint AS credits
      FROM page p
      ORDER BY ${ORDER[query.sort]}`;
  }
}

const toWorkspace = (r: Row): AdminWorkspace => ({
  id: r.id,
  name: r.name,
  slug: r.slug,
  planKey: r.plan_key,
  status: r.status,
  standing: r.standing,
  standingReason: r.standing_reason,
  createdAt: r.created_at.toISOString(),
  trialEndsAt: r.trial_ends_at?.toISOString() ?? null,
  members: r.members,
  contacts: r.contacts,
  sends7d: r.sends,
  hardBounces7d: r.hard_bounces,
  unsubscribes7d: r.unsubscribes,
  bounceRate: r.sends > 0 ? r.hard_bounces / r.sends : null,
  unsubscribeRate: r.contacted > 0 ? r.unsubscribes / r.contacted : null,
  creditsAvailable: toCredits(r.credits),
  lastActivityAt: r.last_activity?.toISOString() ?? null,
});
