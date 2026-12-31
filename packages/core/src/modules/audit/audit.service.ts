import { Injectable } from '@nestjs/common';
import type { AuditAction } from '@lga/contracts';
import { PrismaService } from '../../database/prisma.service.js';
import type { ActorType, Prisma } from '../../generated/prisma/client.js';

/** Who did it and from where. Carried from the HTTP layer into services. */
export interface RequestMeta {
  ip?: string | undefined;
  userAgent?: string | undefined;
  requestId?: string | undefined;
  /** Set while a Super Admin works inside a customer's workspace (SA-05, ADR-0071). */
  supportSessionId?: string | undefined;
}

export interface AuditEntry {
  /** Listed with its sentence in `AUDIT_ACTIONS` (@lga/contracts). */
  action: AuditAction;
  workspaceId?: string | null;
  actorType?: ActorType;
  actorUserId?: string | null;
  targetType?: string;
  targetId?: string;
  /** Ids, counts and enum values only: never emails, names, tokens or message content. */
  metadata?: Record<string, string | number | boolean | null>;
}

/** Structural, so the base client, a transaction and a tenant-scoped transaction all fit. */
interface AuditClient {
  auditLog: { create(args: { data: Prisma.AuditLogUncheckedCreateInput }): Promise<unknown> };
}

/**
 * Append-only audit trail (SECURITY.md §12). The app DB role can only INSERT and SELECT here.
 * Pass the transaction client to record inside the same transaction as the change.
 */
@Injectable()
export class AuditService {
  constructor(private readonly prisma: PrismaService) {}

  async record(
    entry: AuditEntry,
    meta: RequestMeta = {},
    client: AuditClient = this.prisma,
  ): Promise<void> {
    await client.auditLog.create({
      data: {
        workspaceId: entry.workspaceId ?? null,
        actorType: meta.supportSessionId
          ? 'SUPPORT'
          : (entry.actorType ?? (entry.actorUserId ? 'USER' : 'SYSTEM')),
        actorUserId: entry.actorUserId ?? null,
        action: entry.action,
        targetType: entry.targetType ?? null,
        targetId: entry.targetId ?? null,
        metadata: {
          ...entry.metadata,
          ...(meta.supportSessionId ? { supportSessionId: meta.supportSessionId } : {}),
        },
        ip: meta.ip ?? null,
        userAgent: meta.userAgent?.slice(0, 512) ?? null,
        requestId: meta.requestId ?? null,
      },
    });
  }

  /**
   * What a Super Admin did to a workspace: once in the platform log (it outlives the workspace)
   * and once in the workspace's own log, where it shows as Support (SA-05, CMP-06, ADR-0071).
   */
  async recordPlatform(
    entry: Omit<AuditEntry, 'workspaceId' | 'actorType'> & {
      /** What the Super Admin wrote. It always goes into the platform log. */
      reason?: string;
      /** True when the form says that the customer reads the reason. */
      reasonForCustomer?: boolean;
    },
    workspaceId: string | null,
    meta: RequestMeta = {},
    client: AuditClient = this.prisma,
  ): Promise<void> {
    const { reason, reasonForCustomer, ...rest } = entry;
    const why: Record<string, string> = reason ? { reason } : {};
    const { supportSessionId: _, ...own } = meta;
    await this.record(
      {
        ...rest,
        metadata: { ...rest.metadata, ...why, ...(workspaceId ? { workspaceId } : {}) },
      },
      own,
      client,
    );
    if (workspaceId)
      await this.record(
        {
          ...rest,
          workspaceId,
          actorType: rest.actorUserId ? 'SUPPORT' : 'SYSTEM',
          metadata: { ...rest.metadata, ...(reasonForCustomer ? why : {}) },
        },
        // The staff member's address and browser stay in the platform log.
        { requestId: own.requestId },
        client,
      );
  }
}
