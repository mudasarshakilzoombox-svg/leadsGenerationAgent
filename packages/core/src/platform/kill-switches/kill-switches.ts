import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../../config/config.module.js';
import { type BaseServerEnv, outreachSendingEnabled } from '../../config/env.js';
import { PrismaService } from '../../database/prisma.service.js';
import type { KillSwitchScope } from '../../generated/prisma/client.js';

/** How long a read of the active switches is reused (PRD SA-03 "instantly": within seconds). */
export const KILL_SWITCH_CACHE_MS = 5_000;

/** The task that keeps running for a suspended workspace (15-ai-security-controls AIC-PRE-03). */
const ALWAYS_ALLOWED_AI_TASKS = new Set(['reply.classify']);

export interface ActiveKillSwitch {
  id: string;
  scope: KillSwitchScope;
  workspaceId: string | null;
  target: string | null;
}

export interface SendingSwitches {
  /** OUTREACH_SENDING off, or the platform-wide sending switch. */
  global: boolean;
  workspace: boolean;
  mailbox: boolean;
}

/**
 * Read side of the Super Admin kill switches (PRD SA-03, ADR-0062). PostgreSQL is the source of
 * truth (`kill_switches`, written by the admin module with an audit row); reads are cached for a
 * few seconds, and the send claim reads fresh. Platform layer so AiActionPipeline, the provider
 * caller, the scheduler and the send engine can all consult it without a module cycle.
 */
@Injectable()
export class KillSwitches {
  private cache: { at: number; rows: ActiveKillSwitch[] } | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Inject(APP_CONFIG)
    private readonly env: Pick<BaseServerEnv, 'OUTREACH_SENDING' | 'INTEGRATIONS_MODE'>,
  ) {}

  /** Every active switch. `fresh` skips the cache (the send claim, tests). */
  async active(options: { fresh?: boolean; now?: number } = {}): Promise<ActiveKillSwitch[]> {
    const now = options.now ?? Date.now();
    if (!options.fresh && this.cache && now - this.cache.at < KILL_SWITCH_CACHE_MS) {
      return this.cache.rows;
    }
    // Platform table read through the system client: switches are not workspace data.
    const rows = await this.prisma.killSwitch.findMany({
      where: { clearedAt: null },
      select: { id: true, scope: true, workspaceId: true, target: true },
    });
    this.cache = { at: now, rows };
    return rows;
  }

  /** Drops the cache (after a write in this process, and in tests). */
  invalidate(): void {
    this.cache = null;
  }

  /** SP-02 inputs for one send (or one scheduling decision). */
  async sending(
    workspaceId: string,
    mailboxId: string | null,
    options: { fresh?: boolean } = {},
  ): Promise<SendingSwitches> {
    const rows = await this.active(options);
    return {
      global: !outreachSendingEnabled(this.env) || rows.some((r) => r.scope === 'SENDING_GLOBAL'),
      workspace: rows.some((r) => r.scope === 'SENDING_WORKSPACE' && r.workspaceId === workspaceId),
      mailbox:
        mailboxId !== null &&
        rows.some(
          (r) =>
            r.scope === 'SENDING_MAILBOX' &&
            r.workspaceId === workspaceId &&
            r.target === mailboxId,
        ),
    };
  }

  /** Whether all outreach sending is stopped (the env switch or the platform-wide switch). */
  async sendingStopped(): Promise<boolean> {
    if (!outreachSendingEnabled(this.env)) return true;
    return (await this.active()).some((r) => r.scope === 'SENDING_GLOBAL');
  }

  /** Workspaces and mailboxes whose sending switch is on (the scheduler skips them). */
  async sendingBlocked(): Promise<{ workspaces: Set<string>; mailboxes: Set<string> }> {
    const rows = await this.active();
    return {
      workspaces: new Set(
        rows.flatMap((r) =>
          r.scope === 'SENDING_WORKSPACE' && r.workspaceId ? [r.workspaceId] : [],
        ),
      ),
      mailboxes: new Set(
        rows.flatMap((r) => (r.scope === 'SENDING_MAILBOX' && r.target ? [r.target] : [])),
      ),
    };
  }

  /**
   * AIC-PRE-03: why an AI call may not run, or null. Platform, workspace and task switches, and a
   * suspended workspace (everything but reply classification, which is always free and essential).
   */
  async aiBlocked(workspaceId: string | null, task: string): Promise<string | null> {
    const rows = await this.active();
    if (rows.some((r) => r.scope === 'AI_GLOBAL')) return 'ai.disabled (platform switch)';
    if (rows.some((r) => r.scope === 'AI_TASK' && r.target === task)) {
      return 'ai.disabled (task switch)';
    }
    if (!workspaceId) return null;
    if (rows.some((r) => r.scope === 'AI_WORKSPACE' && r.workspaceId === workspaceId)) {
      return 'ai.disabled (workspace switch)';
    }
    if (ALWAYS_ALLOWED_AI_TASKS.has(task)) return null;
    const ws = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { sendingStanding: true },
    });
    return ws?.sendingStanding === 'SUSPENDED' ? 'workspace suspended' : null;
  }

  /** A PROVIDER switch: calls to it fail like an open circuit until it is cleared. */
  async providerDisabled(provider: string): Promise<boolean> {
    return (await this.active()).some((r) => r.scope === 'PROVIDER' && r.target === provider);
  }
}
