import { Injectable } from '@nestjs/common';
import { OnEvent } from '@nestjs/event-emitter';
import {
  CONTACT_EMAIL_SET,
  type ContactEmailSetEvent,
  DISCOVERY_FINISHED,
  type DiscoveryFinishedEvent,
  IMPORT_FINISHED,
  type ImportFinishedEvent,
  LEAD_INPUTS_CHANGED,
  type LeadInputsChangedEvent,
} from '../../../platform/events/domain-events.js';
import { ScoringJobs } from '../infrastructure/scoring-jobs.js';

const LISTENER = { async: true, promisify: true, suppressErrors: true } as const;

/**
 * When to score (ADR-0052): after discovery and import (new leads), a new email, and any other
 * change to what scores are computed from (verification results, enrichment, manual edits, leads
 * created by "add to list"). Each enqueues one `score.lead` for the workspace; the job finds the
 * pending leads itself. The `scoring-pending` reconciler is the backstop.
 */
@Injectable()
export class ScoringTriggers {
  constructor(private readonly jobs: ScoringJobs) {}

  @OnEvent(DISCOVERY_FINISHED, LISTENER)
  async onDiscovery(event: DiscoveryFinishedEvent): Promise<void> {
    await this.enqueue(event.workspaceId, event.actorUserId, 'discovery');
  }

  @OnEvent(IMPORT_FINISHED, LISTENER)
  async onImport(event: ImportFinishedEvent): Promise<void> {
    await this.enqueue(event.workspaceId, event.actorUserId, 'import');
  }

  @OnEvent(CONTACT_EMAIL_SET, LISTENER)
  async onEmail(event: ContactEmailSetEvent): Promise<void> {
    await this.enqueue(event.workspaceId, event.actorUserId, 'email');
  }

  @OnEvent(LEAD_INPUTS_CHANGED, LISTENER)
  async onInputs(event: LeadInputsChangedEvent): Promise<void> {
    await this.enqueue(event.workspaceId, event.actorUserId, 'inputs');
  }

  private async enqueue(workspaceId: string, actorUserId: string | null, requestId: string) {
    await this.jobs.enqueue({ workspaceId, actorUserId, requestId: `score-${requestId}` });
  }
}
