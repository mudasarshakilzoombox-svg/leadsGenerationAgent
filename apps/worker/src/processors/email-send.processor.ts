import { Injectable } from '@nestjs/common';
import { JOB_NAMES, type JobEnvelope } from '@lga/contracts';
import { OutboundSender } from '@lga/core';
import { type Job, UnrecoverableError } from 'bullmq';
import { z } from 'zod';

const ArgsSchema = z.object({ stepId: z.uuid() });

/**
 * `email.send` on `email-send` (SND-02, SND-03, ADR-0023, ADR-0060): one claim → SendPolicy →
 * provider send → finish through the OutboundSender. Safe to replay: the claim is exactly-once
 * in PostgreSQL. A failed attempt retries only what failed before the provider call; a lost job
 * is rescheduled by `email-send-orphans`.
 * `email.reply` is the same for one reply written in the inbox (INB-04, ADR-0066).
 */
@Injectable()
export class EmailSendProcessor {
  constructor(private readonly sender: OutboundSender) {}

  async handle(job: Job, envelope: JobEnvelope): Promise<unknown> {
    if (job.name === JOB_NAMES.emailReply) {
      if (envelope.entity.type !== 'conversation_reply' || !envelope.workspaceId) {
        throw new UnrecoverableError('email.reply needs a workspace and a conversation_reply');
      }
      const outcome = await this.sender.sendReply({
        workspaceId: envelope.workspaceId,
        replyId: envelope.entity.id,
      });
      return { outcome };
    }
    if (job.name !== JOB_NAMES.emailSend) {
      throw new UnrecoverableError(`Unknown job "${job.name}" on the email-send queue`);
    }
    const args = ArgsSchema.safeParse(envelope.args);
    if (envelope.entity.type !== 'campaign_recipient' || !envelope.workspaceId || !args.success) {
      throw new UnrecoverableError(
        'email.send needs a workspace, a campaign_recipient and a stepId',
      );
    }
    const outcome = await this.sender.send({
      workspaceId: envelope.workspaceId,
      recipientId: envelope.entity.id,
      stepId: args.data.stepId,
    });
    return { outcome };
  }
}
