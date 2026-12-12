import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { KillSwitches } from '../../../platform/kill-switches/kill-switches.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { killSwitchShapeError, type KillSwitchScopeValue } from '../domain/index.js';

export interface KillSwitchInput {
  scope: KillSwitchScopeValue;
  workspaceId?: string | null;
  target?: string | null;
  reason: string;
}

export interface KillSwitchRow {
  id: string;
  scope: KillSwitchScopeValue;
  workspaceId: string | null;
  target: string | null;
  reason: string;
  setByUserId: string | null;
  setAt: string;
  clearedAt: string | null;
  clearedByUserId: string | null;
}

const select = {
  id: true,
  scope: true,
  workspaceId: true,
  target: true,
  reason: true,
  setByUserId: true,
  setAt: true,
  clearedAt: true,
  clearedByUserId: true,
} as const;

function toRow(r: Prisma.KillSwitchGetPayload<{ select: typeof select }>): KillSwitchRow {
  return {
    ...r,
    setAt: r.setAt.toISOString(),
    clearedAt: r.clearedAt?.toISOString() ?? null,
  };
}

/**
 * Write side of the Super Admin kill switches (PRD SA-03, ADR-0062). Used by the worker CLI on
 * the server and by the admin API (denied in staging and production until MFA, like Bull Board).
 * Every change is audited with its reason; setting a switch that is already on returns it.
 * Senders read fresh at the claim, so a sending switch holds the very next send.
 */
@Injectable()
export class KillSwitchAdmin {
  constructor(
    private readonly prisma: PrismaService,
    private readonly switches: KillSwitches,
    private readonly audit: AuditService,
  ) {}

  async list(options: { includeCleared?: boolean } = {}): Promise<KillSwitchRow[]> {
    const rows = await this.prisma.killSwitch.findMany({
      where: options.includeCleared ? {} : { clearedAt: null },
      orderBy: { setAt: 'desc' },
      take: 200,
      select,
    });
    return rows.map(toRow);
  }

  async set(
    input: KillSwitchInput,
    actorUserId: string | null,
    meta: RequestMeta,
  ): Promise<{ killSwitch: KillSwitchRow; created: boolean }> {
    const workspaceId = input.workspaceId ?? null;
    const target = input.target?.trim() || null;
    const reason = input.reason.trim();
    if (reason.length < 3 || reason.length > 500) {
      throw new DomainError('VALIDATION_FAILED', 'Give a reason (3 to 500 characters).');
    }
    const shape = killSwitchShapeError({ scope: input.scope, workspaceId, target });
    if (shape) throw new DomainError('VALIDATION_FAILED', shape);
    if (workspaceId) {
      const ws = await this.prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { id: true },
      });
      if (!ws) throw new DomainError('NOT_FOUND', 'Workspace not found.');
    }
    if (input.scope === 'SENDING_MAILBOX') {
      const mailbox = await this.prisma.inboxConnection.findFirst({
        where: { id: target!, workspaceId: workspaceId! },
        select: { id: true },
      });
      if (!mailbox) throw new DomainError('NOT_FOUND', 'Mailbox not found in that workspace.');
    }
    const existing = await this.active(input.scope, workspaceId, target);
    if (existing) return { killSwitch: toRow(existing), created: false };
    try {
      const row = await this.prisma.$transaction(async (tx) => {
        // ownership-exempt: admin owns kill_switches (this module)
        const created = await tx.killSwitch.create({
          data: { scope: input.scope, workspaceId, target, reason, setByUserId: actorUserId },
          select,
        });
        await this.audit.record(
          {
            action: 'killswitch.set',
            workspaceId,
            actorUserId,
            targetType: 'kill_switch',
            targetId: created.id,
            metadata: { scope: input.scope, target },
          },
          meta,
          tx,
        );
        return created;
      });
      this.switches.invalidate();
      return { killSwitch: toRow(row), created: true };
    } catch (error) {
      // A concurrent set of the same switch (kill_switches_active_key): return the one that won.
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        const won = await this.active(input.scope, workspaceId, target);
        if (won) return { killSwitch: toRow(won), created: false };
      }
      throw error;
    }
  }

  async clear(id: string, actorUserId: string | null, meta: RequestMeta): Promise<KillSwitchRow> {
    const row = await this.prisma.$transaction(async (tx) => {
      const current = await tx.killSwitch.findUnique({ where: { id }, select });
      if (!current) throw new DomainError('NOT_FOUND', 'Kill switch not found.');
      if (current.clearedAt) return current;
      // ownership-exempt: admin owns kill_switches (this module)
      const cleared = await tx.killSwitch.update({
        where: { id },
        data: { clearedAt: new Date(), clearedByUserId: actorUserId },
        select,
      });
      await this.audit.record(
        {
          action: 'killswitch.cleared',
          workspaceId: current.workspaceId,
          actorUserId,
          targetType: 'kill_switch',
          targetId: id,
          metadata: { scope: current.scope, target: current.target },
        },
        meta,
        tx,
      );
      return cleared;
    });
    this.switches.invalidate();
    return toRow(row);
  }

  private active(scope: KillSwitchScopeValue, workspaceId: string | null, target: string | null) {
    return this.prisma.killSwitch.findFirst({
      where: { scope, workspaceId, target, clearedAt: null },
      select,
    });
  }
}
