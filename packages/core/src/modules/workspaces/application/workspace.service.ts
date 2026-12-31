import { randomBytes } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type {
  CreateWorkspaceRequest,
  MembershipSummary,
  RoleKeyValue,
  WorkspaceSummary,
} from '@lga/contracts';
import { PrismaService } from '../../../database/prisma.service.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { PLANS } from '../../../platform/billing/plans.js';
import { KillSwitches } from '../../../platform/kill-switches/kill-switches.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import { resolvePermissions } from '../../../platform/tenancy/permissions.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { parseWorkspaceSettings } from '../../../tenancy/workspace-settings.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { CreditsService } from '../../billing/index.js';
import { slugify } from '../../identity/index.js';

const CREATE_LIMIT = { scope: 'ws:create:user', limit: 5, windowSeconds: 24 * 60 * 60 } as const;

type WorkspaceRow = {
  id: string;
  name: string;
  slug: string;
  status: string;
  planKey: string;
  trialEndsAt: Date | null;
  defaultTimezone: string;
  createdAt: Date;
};

export function toWorkspaceSummary(w: WorkspaceRow): WorkspaceSummary {
  return {
    id: w.id,
    name: w.name,
    slug: w.slug,
    status: w.status,
    planKey: w.planKey,
    trialEndsAt: w.trialEndsAt?.toISOString() ?? null,
    defaultTimezone: w.defaultTimezone,
    createdAt: w.createdAt.toISOString(),
  };
}

@Injectable()
export class WorkspaceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
    private readonly credits: CreditsService,
    @Optional() @Inject(KillSwitches) private readonly killSwitches: KillSwitches | null = null,
  ) {}

  /** WS-01: the creator becomes the Owner and a 14-day trial starts, with its 150 credits. */
  async create(
    user: { id: string; timezone: string | null },
    input: CreateWorkspaceRequest,
    meta: RequestMeta,
  ): Promise<WorkspaceSummary> {
    await this.limiter.consume(
      CREATE_LIMIT,
      user.id,
      'You have created several workspaces today. Try again tomorrow.',
    );
    const base = slugify(input.name);
    const trialDays = PLANS.trial.trialDays ?? 14;

    for (let attempt = 0; attempt < 6; attempt++) {
      const slug = attempt === 0 ? base : `${base}-${randomBytes(3).toString('hex')}`;
      try {
        return await this.prisma.$transaction(async (tx) => {
          const trialEndsAt = new Date(Date.now() + trialDays * 24 * 60 * 60 * 1000);
          const workspace = await tx.workspace.create({
            data: {
              name: input.name,
              slug,
              planKey: 'trial',
              status: 'TRIALING',
              trialEndsAt,
              defaultTimezone: input.timezone ?? user.timezone ?? 'UTC',
              settings: {
                launchRequiresApproval: true,
                ...(input.websiteUrl ? { websiteUrl: input.websiteUrl } : {}),
              },
            },
          });
          await tx.workspaceMember.create({
            data: { workspaceId: workspace.id, userId: user.id, roleKey: 'OWNER' },
          });
          await this.audit.record(
            {
              action: 'workspace.created',
              workspaceId: workspace.id,
              actorUserId: user.id,
              targetType: 'workspace',
              targetId: workspace.id,
            },
            meta,
            tx,
          );
          // PRD §8.2 / BIL-01: the trial credits, in the same transaction (ADR-0046).
          await this.credits.grantTrial(tx, workspace.id, trialEndsAt, user.id);
          return toWorkspaceSummary(workspace);
        });
      } catch (error) {
        const slugTaken =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002' &&
          JSON.stringify(error.meta ?? {}).includes('slug');
        if (!slugTaken) throw error;
      }
    }
    throw new Error('Could not allocate a unique workspace slug');
  }

  /** The one workspace Support is looking at, shown like a membership (SA-05, ADR-0071). */
  async supportMembership(access: WorkspaceAccess): Promise<MembershipSummary> {
    const row = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: access.workspaceId },
      select: membershipWorkspaceSelect,
    });
    const blocked = (await this.killSwitches?.sendingBlocked())?.workspaces ?? new Set<string>();
    return {
      membershipId: access.membershipId,
      workspace: membershipWorkspace(row, blocked),
      roleKey: 'READ_ONLY',
      permissions: [...access.permissions].sort(),
    };
  }

  /** Every workspace the user can open, with their role and effective permissions. */
  async membershipsFor(userId: string): Promise<MembershipSummary[]> {
    const rows = await this.prisma.workspaceMember.findMany({
      where: { userId, workspace: { deletedAt: null, status: { not: 'CLOSED' } } },
      select: { id: true, roleKey: true, workspace: { select: membershipWorkspaceSelect } },
      orderBy: { joinedAt: 'asc' },
    });
    const blocked = (await this.killSwitches?.sendingBlocked())?.workspaces ?? new Set<string>();
    return rows.map((m) => ({
      membershipId: m.id,
      workspace: membershipWorkspace(m.workspace, blocked),
      roleKey: m.roleKey as RoleKeyValue,
      permissions: [
        ...resolvePermissions(m.roleKey, parseWorkspaceSettings(m.workspace.settings)),
      ].sort(),
    }));
  }
}

const membershipWorkspaceSelect = {
  id: true,
  name: true,
  slug: true,
  status: true,
  planKey: true,
  settings: true,
  purgeAfter: true,
  sendingStanding: true,
  standingReason: true,
  trialEndsAt: true,
  readOnlyReason: true,
  subscription: { select: { gracePeriodEndsAt: true } },
} as const satisfies Prisma.WorkspaceSelect;

function membershipWorkspace(
  w: Prisma.WorkspaceGetPayload<{ select: typeof membershipWorkspaceSelect }>,
  blocked: ReadonlySet<string>,
): MembershipSummary['workspace'] {
  return {
    id: w.id,
    name: w.name,
    slug: w.slug,
    status: w.status,
    planKey: w.planKey,
    purgeAfter: w.purgeAfter?.toISOString() ?? null,
    sendingStanding: w.sendingStanding,
    standingReason: w.standingReason,
    sendingPaused: blocked.has(w.id),
    trialEndsAt: w.trialEndsAt?.toISOString() ?? null,
    readOnlyReason: w.readOnlyReason,
    gracePeriodEndsAt:
      w.status === 'PAST_DUE' ? (w.subscription?.gracePeriodEndsAt?.toISOString() ?? null) : null,
  };
}
