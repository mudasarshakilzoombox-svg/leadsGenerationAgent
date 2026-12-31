import { Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service.js';
import { DomainError } from '../errors/domain-error.js';
import type { WorkspaceStatus } from '../generated/prisma/client.js';
import { resolvePermissions, type WorkspacePermission } from '../platform/tenancy/permissions.js';
import { createTenantClient, type TenantClient } from './tenant-client.js';
import { parseWorkspaceSettings, type WorkspaceSettings } from './workspace-settings.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface WorkspaceAccess {
  workspaceId: string;
  userId: string;
  membershipId: string;
  roleKey: string;
  workspace: { id: string; name: string; status: WorkspaceStatus; planKey: string };
  settings: WorkspaceSettings;
  permissions: ReadonlySet<WorkspacePermission>;
  can(permission: WorkspacePermission): boolean;
  /** Set when Support looks at the workspace, not a member (SA-05, ADR-0071). */
  support?: { sessionId: string };
  /** Prisma client confined to this workspace. */
  db: TenantClient;
}

/**
 * The only way to obtain tenant data access for a user (backs the API's TenantGuard).
 * Non-members, unknown ids and closed or deleted workspaces all produce the same 404,
 * so a caller cannot probe which workspaces exist (SECURITY.md §3.3).
 */
@Injectable()
export class WorkspaceAccessService {
  constructor(private readonly prisma: PrismaService) {}

  async forUser(userId: string, workspaceId: string): Promise<WorkspaceAccess> {
    if (!UUID.test(userId) || !UUID.test(workspaceId)) throw workspaceNotFound();

    const member = await this.prisma.workspaceMember.findUnique({
      where: { workspaceId_userId: { workspaceId, userId } },
      select: {
        id: true,
        roleKey: true,
        user: { select: { deletedAt: true } },
        workspace: {
          select: {
            id: true,
            name: true,
            status: true,
            planKey: true,
            settings: true,
            deletedAt: true,
          },
        },
      },
    });
    if (
      !member ||
      member.user.deletedAt ||
      member.workspace.deletedAt ||
      member.workspace.status === 'CLOSED'
    ) {
      throw workspaceNotFound();
    }

    const settings = parseWorkspaceSettings(member.workspace.settings);
    const permissions = resolvePermissions(member.roleKey, settings);
    const { id, name, status, planKey } = member.workspace;
    return {
      workspaceId,
      userId,
      membershipId: member.id,
      roleKey: member.roleKey,
      workspace: { id, name, status, planKey },
      settings,
      permissions,
      can: (permission) => permissions.has(permission),
      db: createTenantClient(this.prisma, workspaceId),
    };
  }

  /**
   * Access for a running support session (SA-05, ADR-0071). The caller has checked the session, the
   * role, the two-step check and the IP address. No membership exists, so seats and member lists do
   * not change; `membershipId` holds the support session.
   */
  async forSupport(input: {
    adminUserId: string;
    workspaceId: string;
    sessionId: string;
    write: boolean;
  }): Promise<WorkspaceAccess> {
    const row = await this.prisma.workspace.findFirst({
      where: { id: input.workspaceId, deletedAt: null, status: { not: 'CLOSED' } },
      select: { id: true, name: true, status: true, planKey: true, settings: true },
    });
    if (!row) throw workspaceNotFound();
    const { settings, ...workspace } = row;
    const permissions = new Set([
      ...SUPPORT_VIEW_PERMISSIONS,
      ...(input.write ? SUPPORT_WRITE_PERMISSIONS : []),
    ]);
    return {
      workspaceId: input.workspaceId,
      userId: input.adminUserId,
      membershipId: input.sessionId,
      roleKey: 'READ_ONLY',
      workspace,
      settings: parseWorkspaceSettings(settings),
      permissions,
      can: (permission) => permissions.has(permission),
      db: createTenantClient(this.prisma, input.workspaceId),
      support: { sessionId: input.sessionId },
    };
  }
}

/** What Support sees: a Read-only member's view plus the audit log. No exports, no data requests. */
export const SUPPORT_VIEW_PERMISSIONS: readonly WorkspacePermission[] = [
  'analytics.view',
  'audit.view',
];
/** Added in write mode, and only on routes marked `@SupportWritable()`. */
export const SUPPORT_WRITE_PERMISSIONS: readonly WorkspacePermission[] = [
  'workspace.settings',
  'business.edit',
  'icp.edit',
  'contacts.edit',
  'campaigns.edit',
];

function workspaceNotFound(): DomainError {
  return new DomainError('NOT_FOUND', 'Workspace not found.');
}
