import { Injectable } from '@nestjs/common';
import {
  type AuditAction,
  PhysicalAddressSchema,
  type RoleKeyValue,
  type UpdateWorkspaceRequest,
  type WorkspaceDetail,
} from '@lga/contracts';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { staleVersion } from '../../../platform/http/etag.js';
import { resolvePermissions } from '../../../platform/tenancy/permissions.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import {
  parseWorkspaceSettings,
  type WorkspaceSettings,
} from '../../../tenancy/workspace-settings.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { launchReadiness } from '../domain/launch-readiness.js';
import { toWorkspaceSummary } from './workspace.service.js';

export const workspaceDetailSelect = {
  id: true,
  name: true,
  slug: true,
  status: true,
  planKey: true,
  trialEndsAt: true,
  defaultTimezone: true,
  createdAt: true,
  legalName: true,
  physicalAddress: true,
  privacyNoticeUrl: true,
  settings: true,
  rowVersion: true,
  deletionRequestedAt: true,
  purgeAfter: true,
} as const satisfies Prisma.WorkspaceSelect;

type DetailRow = Prisma.WorkspaceGetPayload<{ select: typeof workspaceDetailSelect }>;

/** The workspace as its members see it, with effective permissions for `roleKey`. */
export function toWorkspaceDetail(
  row: DetailRow,
  roleKey: string,
  /** Support has its own list instead of a role's (ADR-0071). */
  permissions?: ReadonlySet<string>,
): WorkspaceDetail {
  const settings = parseWorkspaceSettings(row.settings);
  const address = PhysicalAddressSchema.safeParse(row.physicalAddress);
  return {
    ...toWorkspaceSummary(row),
    legalName: row.legalName,
    physicalAddress: address.success ? address.data : null,
    privacyNoticeUrl: row.privacyNoticeUrl,
    defaultSendWindow: settings.defaultSendWindow,
    launchRequiresApproval: settings.launchRequiresApproval,
    autoVerify: settings.autoVerify,
    autoResearch: settings.autoResearch,
    bookingUrl: settings.bookingUrl,
    launchReadiness: launchReadiness(row),
    rowVersion: row.rowVersion,
    deletionRequestedAt: row.deletionRequestedAt?.toISOString() ?? null,
    purgeAfter: row.purgeAfter?.toISOString() ?? null,
    roleKey: roleKey as RoleKeyValue,
    permissions: [...(permissions ?? resolvePermissions(roleKey, settings))].sort(),
  };
}

/**
 * Workspace settings (PRD WS-06). `workspaces` is a global model, so it is read and written by
 * id through the base client; TenantGuard has already verified the caller's membership.
 * Writes are optimistic: the row version from `If-Match` must still be current (03-api §7).
 */
/** Settings sections the compliance module may write one entry of (ADR-0051). */
export const COMPLIANCE_SETTINGS_SECTIONS = [
  'countryPolicyOverrides',
  'complianceAttestations',
] as const;
const SUPPORT_LOCKED_SETTINGS = new Set(['launchRequiresApproval', 'autoVerify', 'autoResearch']);
export type ComplianceSettingsSection = (typeof COMPLIANCE_SETTINGS_SECTIONS)[number];

@Injectable()
export class WorkspaceSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  async get(access: WorkspaceAccess): Promise<WorkspaceDetail> {
    const row = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: access.workspaceId },
      select: workspaceDetailSelect,
    });
    return toWorkspaceDetail(row, access.roleKey, access.support ? access.permissions : undefined);
  }

  /** The parsed settings as stored now (after a write in this request). */
  async currentSettings(access: WorkspaceAccess): Promise<WorkspaceSettings> {
    const row = await this.prisma.workspace.findUniqueOrThrow({
      where: { id: access.workspaceId },
      select: { settings: true },
    });
    return parseWorkspaceSettings(row.settings);
  }

  async update(
    access: WorkspaceAccess,
    expectedVersion: number,
    input: UpdateWorkspaceRequest,
    meta: RequestMeta,
  ): Promise<WorkspaceDetail> {
    const changed = Object.keys(input).filter(
      (k) => input[k as keyof UpdateWorkspaceRequest] !== undefined,
    );
    // Who may launch, and what spends credits by itself, stay the customer's decision (ADR-0071).
    if (access.support && changed.some((k) => SUPPORT_LOCKED_SETTINGS.has(k)))
      throw new DomainError(
        'PERMISSION_DENIED',
        'Support cannot change launch approval, automatic verification or automatic research.',
      );
    return this.prisma.$transaction(async (tx) => {
      const current = await tx.workspace.findUnique({
        where: { id: access.workspaceId },
        select: { rowVersion: true, settings: true },
      });
      if (!current) throw new DomainError('NOT_FOUND', 'Workspace not found.');
      if (current.rowVersion !== expectedVersion) throw staleVersion();

      const rawSettings =
        current.settings && typeof current.settings === 'object' && !Array.isArray(current.settings)
          ? current.settings
          : {};
      const settings: Prisma.JsonObject = { ...rawSettings };
      if (input.launchRequiresApproval !== undefined) {
        settings.launchRequiresApproval = input.launchRequiresApproval;
      }
      if (input.defaultSendWindow !== undefined) {
        settings.defaultSendWindow = input.defaultSendWindow;
      }
      if (input.autoVerify !== undefined) settings.autoVerify = input.autoVerify;
      if (input.autoResearch !== undefined) settings.autoResearch = input.autoResearch;
      if (input.bookingUrl !== undefined) settings.bookingUrl = input.bookingUrl;

      const { count } = await tx.workspace.updateMany({
        where: { id: access.workspaceId, rowVersion: expectedVersion, deletedAt: null },
        data: {
          ...(input.legalName !== undefined ? { legalName: input.legalName } : {}),
          ...(input.physicalAddress !== undefined
            ? { physicalAddress: input.physicalAddress ?? Prisma.DbNull }
            : {}),
          ...(input.privacyNoticeUrl !== undefined
            ? { privacyNoticeUrl: input.privacyNoticeUrl }
            : {}),
          ...(input.defaultTimezone !== undefined
            ? { defaultTimezone: input.defaultTimezone }
            : {}),
          settings,
          rowVersion: { increment: 1 },
        },
      });
      if (count === 0) throw staleVersion();

      await this.audit.record(
        {
          action: 'workspace.settings_updated',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'workspace',
          targetId: access.workspaceId,
          // Field names only: addresses and links stay out of the audit trail.
          metadata: {
            fields: changed.sort().join(','),
            ...(input.launchRequiresApproval !== undefined
              ? { launchRequiresApproval: input.launchRequiresApproval }
              : {}),
            ...(input.autoVerify !== undefined ? { autoVerify: input.autoVerify } : {}),
            ...(input.autoResearch !== undefined ? { autoResearch: input.autoResearch } : {}),
          },
        },
        meta,
        tx,
      );
      const row = await tx.workspace.findUniqueOrThrow({
        where: { id: access.workspaceId },
        select: workspaceDetailSelect,
      });
      return toWorkspaceDetail(
        row,
        access.roleKey,
        access.support ? access.permissions : undefined,
      );
    });
  }

  /**
   * PRD CMP-02 AC2 (ADR-0051): sets or clears one entry of a compliance section of the settings
   * (`countryPolicyOverrides.<CC>` or `complianceAttestations.<KEY>`), with its audit row, in one
   * atomic JSONB update. The row version moves, so a concurrent settings PATCH gets 412 instead
   * of overwriting it. The compliance module validates the key and value and checks
   * `compliance.manage`. Returns false when clearing an entry that is not there (no audit row).
   */
  async setComplianceEntry(
    access: WorkspaceAccess,
    entry: {
      section: ComplianceSettingsSection;
      key: string;
      value: Prisma.InputJsonObject | null;
      audit: { action: AuditAction; metadata: Record<string, string | number | boolean> };
    },
    meta: RequestMeta,
  ): Promise<boolean> {
    if (!COMPLIANCE_SETTINGS_SECTIONS.includes(entry.section)) {
      throw new Error(`Not a compliance settings section: ${entry.section}`);
    }
    const path = [entry.section, entry.key];
    return this.prisma.$transaction(async (tx) => {
      const count =
        entry.value === null
          ? await tx.$executeRaw`
              UPDATE workspaces
                 SET settings = settings #- ${path}::text[],
                     row_version = row_version + 1, updated_at = now()
               WHERE id = ${access.workspaceId}::uuid AND deleted_at IS NULL
                 AND settings #> ${path}::text[] IS NOT NULL`
          : await tx.$executeRaw`
              UPDATE workspaces
                 SET settings = jsonb_set(
                       CASE WHEN jsonb_typeof(settings -> ${entry.section}) = 'object' THEN settings
                            ELSE jsonb_set(settings, ARRAY[${entry.section}]::text[], '{}'::jsonb) END,
                       ${path}::text[], ${JSON.stringify(entry.value)}::jsonb),
                     row_version = row_version + 1, updated_at = now()
               WHERE id = ${access.workspaceId}::uuid AND deleted_at IS NULL`;
      if (count === 0) {
        if (entry.value === null) return false;
        throw new DomainError('NOT_FOUND', 'Workspace not found.');
      }
      await this.audit.record(
        {
          action: entry.audit.action,
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'workspace',
          targetId: access.workspaceId,
          metadata: entry.audit.metadata,
        },
        meta,
        tx,
      );
      return true;
    });
  }

  /**
   * PRD WS-08 AC2: the Owner hides (or shows again) the setup checklist for everyone. One atomic
   * JSONB update; the row version moves, so a concurrent settings PATCH gets 412 instead of
   * overwriting it. The caller checks `onboarding.dismiss`.
   */
  async setOnboardingDismissed(
    access: WorkspaceAccess,
    dismissed: boolean,
    meta: RequestMeta,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const count = dismissed
        ? await tx.$executeRaw`
            UPDATE workspaces
               SET settings = jsonb_set(settings, '{onboardingDismissedAt}', to_jsonb(${new Date().toISOString()}::text)),
                   row_version = row_version + 1, updated_at = now()
             WHERE id = ${access.workspaceId}::uuid AND deleted_at IS NULL
               AND NOT (settings ? 'onboardingDismissedAt' AND settings->'onboardingDismissedAt' <> 'null'::jsonb)`
        : await tx.$executeRaw`
            UPDATE workspaces
               SET settings = settings - 'onboardingDismissedAt',
                   row_version = row_version + 1, updated_at = now()
             WHERE id = ${access.workspaceId}::uuid AND deleted_at IS NULL
               AND settings ? 'onboardingDismissedAt'`;
      // Already in the requested state: nothing to audit.
      if (count === 0) return;
      await this.audit.record(
        {
          action: dismissed ? 'workspace.onboarding_dismissed' : 'workspace.onboarding_restored',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'workspace',
          targetId: access.workspaceId,
        },
        meta,
        tx,
      );
    });
  }
}
