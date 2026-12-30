import type { LEAD_STAGES } from '@lga/contracts';
import { Injectable } from '@nestjs/common';
import { DomainError } from '../../../errors/domain-error.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';

type Stage = (typeof LEAD_STAGES)[number];

/** Stages a reply never changes: later in the funnel, or set by a person. */
const SETTLED: ReadonlySet<Stage> = new Set(['MEETING_BOOKED', 'WON', 'LOST', 'DISQUALIFIED']);

export type StageChange = {
  workspaceId: string;
  /** Null when our own rules made the change. */
  actorUserId: string | null;
} & ({ /** The reply behind it. */ messageId: string } | { meetingId: string });

/**
 * Lead stage changes caused by replies (INB-03, ADR-0065) and meetings (MTG-02, ADR-0067), inside the caller's transaction, each
 * with a STAGE_CHANGED activity holding the stage before.
 */
@Injectable()
export class LeadStageWriter {
  /** Moves the leads to a stage; returns the ones that moved with the stage they had. */
  async move(
    tx: TenantTx,
    leadIds: readonly string[],
    to: Stage,
    change: StageChange,
  ): Promise<{ id: string; from: Stage }[]> {
    const moved: { id: string; from: Stage }[] = [];
    for (const lead of await this.lock(tx, change.workspaceId, leadIds)) {
      if (lead.stage === to || SETTLED.has(lead.stage)) continue;
      await this.write(tx, lead.id, lead.stage, to, change);
      moved.push({ id: lead.id, from: lead.stage });
    }
    return moved;
  }

  /**
   * A person logged a meeting: the lead moves from any stage but Won, also from Lost. Returns the
   * stage before, or null when it did not move.
   */
  async book(tx: TenantTx, leadId: string, change: StageChange): Promise<Stage | null> {
    const [lead] = await this.lock(tx, change.workspaceId, [leadId]);
    if (!lead || lead.stage === 'MEETING_BOOKED' || lead.stage === 'WON') return null;
    if (lead.stage === 'DISQUALIFIED') {
      const message = 'This lead is disqualified. Requalify it first, or choose no lead.';
      throw new DomainError('UNPROCESSABLE', message, {
        errors: [{ pointer: '/leadId', code: 'disqualified', message }],
      });
    }
    await this.write(tx, lead.id, lead.stage, 'MEETING_BOOKED', change);
    return lead.stage;
  }

  /** Locks a lead until the transaction ends. */
  async hold(tx: TenantTx, workspaceId: string, leadId: string): Promise<void> {
    await this.lock(tx, workspaceId, [leadId]);
  }

  /** Puts leads back, only where the stage is still the one the change set. */
  async restore(
    tx: TenantTx,
    leads: readonly { id: string; from: Stage }[],
    current: Stage,
    change: StageChange,
  ): Promise<void> {
    const before = new Map(leads.map((l) => [l.id, l.from]));
    for (const lead of await this.lock(tx, change.workspaceId, [...before.keys()])) {
      if (lead.stage !== current) continue;
      await this.write(tx, lead.id, lead.stage, before.get(lead.id)!, change);
    }
  }

  private lock(tx: TenantTx, workspaceId: string, ids: readonly string[]) {
    if (ids.length === 0) return Promise.resolve([]);
    return tx.$queryRaw<Array<{ id: string; stage: Stage }>>`
      SELECT id, stage::text AS stage FROM leads
      WHERE workspace_id = ${workspaceId}::uuid AND id = ANY(${[...ids]}::uuid[])
      ORDER BY id
      FOR UPDATE`;
  }

  private async write(
    tx: TenantTx,
    leadId: string,
    from: Stage,
    to: Stage,
    c: StageChange,
  ): Promise<void> {
    await tx.lead.updateMany({
      where: { id: leadId, workspaceId: c.workspaceId },
      data: { stage: to },
    });
    await tx.leadActivity.create({
      data: {
        workspaceId: c.workspaceId,
        leadId,
        type: 'STAGE_CHANGED',
        actorType: c.actorUserId ? 'USER' : 'SYSTEM',
        actorUserId: c.actorUserId,
        metadata: {
          from,
          to,
          ...('meetingId' in c ? { meetingId: c.meetingId } : { messageId: c.messageId }),
        },
      },
    });
  }
}
