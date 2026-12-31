import { Inject, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { valkeyKey } from '../../../queue/jobs.js';
import { REDIS } from '../../../redis/redis.module.js';
import { NotificationDispatcher } from '../../notifications/index.js';
import { STANDING_FLAG, standingFlag, standingFlagText } from '../domain/index.js';
import { StandingAdmin } from './standing-admin.js';

const DAY_MS = 86_400_000;
/** A Super Admin's own change is respected this long before the check judges the workspace. */
const MANUAL_GRACE_MS = STANDING_FLAG.windowDays * DAY_MS;

interface Stats {
  workspace_id: string;
  sends: bigint;
  hard_bounces: bigint;
  contacted: bigint;
  unsubscribes: bigint;
}

/**
 * `workspace-standing-flag` (SA-02, SECURITY.md §8, ADR-0062): once a day, workspaces in GOOD
 * standing with at least 50 sends in 7 days and a hard-bounce rate above 5% or an unsubscribe
 * rate above 1% move to WARNING. The Owner and every Super Admin are emailed. It never changes
 * RESTRICTED or SUSPENDED, never restores a standing, and leaves a workspace alone for 7 days
 * after a Super Admin changed its standing.
 */
@Injectable()
export class WorkspaceStandingFlagReconciler implements Reconciler {
  readonly key = 'workspace-standing-flag';
  readonly description = 'Flag workspaces with high bounce or unsubscribe rates (daily)';

  constructor(
    private readonly prisma: PrismaService,
    private readonly standing: StandingAdmin,
    private readonly notifications: NotificationDispatcher,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
  ) {}

  async run(): Promise<ReconcileResult> {
    // The sweep runs every 5 minutes; this check runs once a day.
    const gate = valkeyKey(this.env, 'gate', 'workspace-standing-flag');
    if ((await this.redis.set(gate, '1', 'PX', DAY_MS, 'NX')) !== 'OK') {
      return { examined: 0, acted: 0 };
    }
    return this.flag(new Date());
  }

  /** The check itself (tests call it directly). */
  async flag(now: Date): Promise<ReconcileResult> {
    const since = new Date(now.getTime() - STANDING_FLAG.windowDays * DAY_MS);
    const rows = await this.prisma.$queryRaw<Stats[]>`
      WITH sends AS (
        SELECT m.workspace_id,
               count(*) AS sends,
               count(*) FILTER (WHERE m.bounce_type = 'HARD') AS hard_bounces,
               count(DISTINCT m.contact_id) AS contacted
        FROM messages m
        JOIN workspaces w ON w.id = m.workspace_id
        WHERE m.direction = 'OUTBOUND'
          -- Campaign email only: answers written in the inbox are not outreach (ADR-0066).
          AND m.reply_id IS NULL
          AND m.created_at >= ${since}
          AND (m.status = 'SENT' OR m.bounce_type = 'HARD')
          AND w.sending_standing = 'GOOD'
          AND w.deleted_at IS NULL
        GROUP BY m.workspace_id
        HAVING count(*) >= ${STANDING_FLAG.minSends}
      )
      SELECT s.workspace_id, s.sends, s.hard_bounces, s.contacted,
             (SELECT count(*) FROM unsubscribes u
               WHERE u.workspace_id = s.workspace_id AND u.occurred_at >= ${since}) AS unsubscribes
      FROM sends s`;
    let acted = 0;
    for (const r of rows) {
      const input = {
        sends: Number(r.sends),
        hardBounces: Number(r.hard_bounces),
        unsubscribes: Number(r.unsubscribes),
        contacted: Number(r.contacted),
      };
      const reason = standingFlag(input);
      if (!reason) continue;
      const manual = await this.prisma.auditLog.findFirst({
        where: {
          workspaceId: r.workspace_id,
          action: 'workspace.standing_changed',
          actorType: { in: ['USER', 'SUPPORT'] },
          createdAt: { gte: new Date(now.getTime() - MANUAL_GRACE_MS) },
        },
        select: { id: true },
      });
      if (manual) continue;
      const result = await this.standing.set(
        {
          workspaceId: r.workspace_id,
          standing: 'WARNING',
          reason: standingFlagText(reason, input),
          actorUserId: null,
        },
        {},
        { onlyFrom: 'GOOD' },
      );
      if (!result.changed) continue;
      acted += 1;
      const admins = await this.prisma.user.findMany({
        where: { platformRole: 'SUPER_ADMIN', deletedAt: null },
        select: { id: true },
      });
      for (const a of admins) {
        await this.notifications.email(
          'admin.workspace_flagged',
          { type: 'user', id: a.id },
          { workspaceId: r.workspace_id },
        );
      }
    }
    return { examined: rows.length, acted };
  }
}
