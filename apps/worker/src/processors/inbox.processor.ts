import { Injectable } from '@nestjs/common';
import { JOB_NAMES, type JobEnvelope } from '@lga/contracts';
import { InboxSync, ReplyClassifier } from '@lga/core';
import { type Job, UnrecoverableError } from 'bullmq';

/**
 * The `inbox` queue (SND-04, ADR-0063):
 * - `inbox.sync-dispatch` every minute picks the mailboxes due for a sync and enqueues them;
 * - `inbox.sync` reads one mailbox from its cursor and processes each new message in its own
 *   transaction (replies stop leads, out-of-office pauses them, DSNs bounce, mailto
 *   unsubscribes). Safe to replay: messages dedupe on `(workspace, mailbox, rfc_message_id)`;
 * - `reply.classify` says what one stored message means and applies its actions (INB-02, ADR-0065).
 *   Safe to replay: one classification per message.
 */
@Injectable()
export class InboxProcessor {
  constructor(
    private readonly sync: InboxSync,
    private readonly classifier: ReplyClassifier,
  ) {}

  async handle(job: Job, envelope: JobEnvelope): Promise<unknown> {
    switch (job.name) {
      case JOB_NAMES.inboxSyncDispatch:
        return { enqueued: await this.sync.dispatch() };
      case JOB_NAMES.inboxSync:
        if (envelope.entity.type !== 'inbox_connection' || !envelope.workspaceId) {
          throw new UnrecoverableError('inbox.sync needs a workspace and an inbox_connection');
        }
        return this.sync.syncMailbox(envelope.workspaceId, envelope.entity.id);
      case JOB_NAMES.replyClassify:
        if (envelope.entity.type !== 'message' || !envelope.workspaceId) {
          throw new UnrecoverableError('reply.classify needs a workspace and a message');
        }
        return this.classifier.classify(
          { workspaceId: envelope.workspaceId, messageId: envelope.entity.id },
          job.attemptsMade + 1 >= (job.opts.attempts ?? 1),
        );
      default:
        throw new UnrecoverableError(`Unknown job "${job.name}" on the inbox queue`);
    }
  }
}
