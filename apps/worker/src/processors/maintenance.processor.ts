import { Injectable } from '@nestjs/common';
import { JOB_NAMES, type JobEnvelope } from '@lga/contracts';
import {
  MailboxHealthService,
  MailboxTokens,
  ReconcilerRunner,
  type SweepReport,
  WorkspacePurgeService,
} from '@lga/core';
import { UnrecoverableError } from 'bullmq';

/** Reconcilers run every 5 minutes (06-background-jobs §9, §10). */
export const RECONCILE_INTERVAL_MS = 5 * 60 * 1000;

/**
 * `maintenance` queue (concurrency 1): `reconcile.sweep` runs every reconciler once;
 * `workspace.purge` deletes one workspace whose restore window has ended (PRD WS-07);
 * `domain.dns-check` and `mailbox.health-check` keep sending domains and mailboxes checked
 * (MBX-04, MBX-06, ADR-0053); `mailbox.token-refresh` renews OAuth tokens before they expire
 * (MBX-01, ADR-0054). All are idempotent, so retries from BullMQ or Bull Board are safe.
 */
@Injectable()
export class MaintenanceProcessor {
  constructor(
    private readonly reconcilers: ReconcilerRunner,
    private readonly purge: WorkspacePurgeService,
    private readonly mailboxes: MailboxHealthService,
    private readonly tokens: MailboxTokens,
  ) {}

  async handle(name: string, envelope: JobEnvelope): Promise<unknown> {
    switch (name) {
      case JOB_NAMES.reconcileSweep: {
        const reports: SweepReport[] = await this.reconcilers.sweep();
        return { reports };
      }
      case JOB_NAMES.workspacePurge: {
        if (envelope.entity.type !== 'workspace') {
          throw new UnrecoverableError('workspace.purge needs a workspace entity');
        }
        const outcome = await this.purge.purge(envelope.entity.id);
        // Counts only: never row contents.
        return { status: outcome.status };
      }
      case JOB_NAMES.domainDnsCheck: {
        if (envelope.entity.type !== 'sending_domain' || !envelope.workspaceId) {
          throw new UnrecoverableError('domain.dns-check needs a workspace and a sending_domain');
        }
        return {
          outcome: await this.mailboxes.checkDomain(envelope.workspaceId, envelope.entity.id),
        };
      }
      case JOB_NAMES.mailboxHealthCheck: {
        if (envelope.entity.type !== 'inbox_connection' || !envelope.workspaceId) {
          throw new UnrecoverableError('mailbox.health-check needs a workspace and a mailbox');
        }
        return { outcome: await this.mailboxes.check(envelope.workspaceId, envelope.entity.id) };
      }
      case JOB_NAMES.mailboxTokenRefresh: {
        if (envelope.entity.type !== 'inbox_connection' || !envelope.workspaceId) {
          throw new UnrecoverableError('mailbox.token-refresh needs a workspace and a mailbox');
        }
        return {
          outcome: await this.tokens.refreshJob(envelope.workspaceId, envelope.entity.id),
        };
      }
      default:
        throw new UnrecoverableError(`Unknown job "${name}" on the maintenance queue`);
    }
  }
}
