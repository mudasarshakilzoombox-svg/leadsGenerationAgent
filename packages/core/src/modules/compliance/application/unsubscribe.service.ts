import { Inject, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { UnsubscribeTokens } from '../../../security/signed-token.js';
import { createTenantClient } from '../../../tenancy/tenant-client.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { suppressionEmailHash } from '../domain/index.js';
import { OPT_OUT_PARTICIPANTS, type OptOutParticipant } from './opt-out.js';
import { SuppressionWriter } from './suppression-writer.js';

export type UnsubscribeChannel = 'ONE_CLICK' | 'LINK';

export interface UnsubscribePage {
  /** Who sent the email: the business profile's name, else the workspace's. Never an address. */
  senderName: string;
}

const KEY_ID = /^k([1-9][0-9]{0,5})\./;

/**
 * Unsubscribe from an outreach email (PRD SND-05, 07-email §5, ADR-0062). The token is the only
 * credential: an HMAC over workspace, contact and campaign that never expires (ADR-0024). Looking
 * at the page changes nothing; applying it (the footer form or the RFC 8058 one-click POST) adds
 * a protected UNSUBSCRIBED suppression, records the unsubscribe once per contact and campaign,
 * stops every live enrollment of the contact and writes an audit row, in one transaction.
 * Unsubscribing is free and never blocked (no credits, no standing, no kill switch).
 */
@Injectable()
export class UnsubscribeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: UnsubscribeTokens,
    private readonly suppression: SuppressionWriter,
    @Inject(OPT_OUT_PARTICIPANTS) private readonly participants: OptOutParticipant[],
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly env: Pick<BaseServerEnv, 'EMAIL_HASH_PEPPER'>,
    @InjectPinoLogger(UnsubscribeService.name) private readonly logger: PinoLogger,
  ) {}

  /** The confirmation page for a valid token, or null when the token is not valid. */
  async describe(token: string): Promise<UnsubscribePage | null> {
    const target = this.tokens.verify(token);
    if (!target) return null;
    return { senderName: await this.senderName(target.workspaceId, target.campaignId) };
  }

  /**
   * Applies the unsubscribe. Null for an invalid token; otherwise the page, also when the
   * person was already unsubscribed or the contact no longer exists (erased or deleted).
   */
  async apply(
    token: string,
    channel: UnsubscribeChannel,
    meta: RequestMeta,
  ): Promise<UnsubscribePage | null> {
    const target = this.tokens.verify(token);
    if (!target) return null;
    const { workspaceId, contactId } = target;
    const tokenKeyId = KEY_ID.exec(token)?.[1] ?? null;
    const db = createTenantClient(this.prisma, workspaceId);
    const outcome = await db.$transaction(async (tx) => {
      // One unsubscribe at a time per contact: the row lock serialises double clicks.
      const locked = await tx.$queryRaw<Array<{ email_normalized: string | null }>>`
        SELECT email_normalized FROM contacts
        WHERE id = ${contactId}::uuid AND workspace_id = ${workspaceId}::uuid
        FOR UPDATE`;
      const email = locked[0]?.email_normalized ?? null;
      if (locked.length === 0 || !email) return 'contact_gone' as const;

      const campaign = await tx.campaign.findFirst({
        where: { id: target.campaignId, workspaceId },
        select: { id: true },
      });
      const campaignId = campaign?.id ?? null;
      const already = await tx.unsubscribe.findFirst({
        where: { workspaceId, contactId, campaignId },
        select: { id: true },
      });
      if (already) return 'already' as const;

      const emailHash = suppressionEmailHash(email, this.env.EMAIL_HASH_PEPPER);
      const suppression = await this.suppression.protect(
        tx,
        workspaceId,
        { emailHash, email },
        {
          reason: 'UNSUBSCRIBED',
          sourceType: channel === 'ONE_CLICK' ? 'unsubscribe_one_click' : 'unsubscribe_link',
          sourceId: campaignId,
        },
      );
      const message = campaignId
        ? await tx.message.findFirst({
            where: {
              workspaceId,
              contactId,
              direction: 'OUTBOUND',
              recipient: { campaignId },
            },
            orderBy: { createdAt: 'desc' },
            select: { id: true },
          })
        : null;
      const occurredAt = new Date();
      // ownership-exempt: compliance owns unsubscribes (DATABASE_DESIGN §3)
      await tx.unsubscribe.create({
        data: {
          workspaceId,
          suppressionId: suppression.id,
          contactId,
          campaignId,
          messageId: message?.id ?? null,
          method: channel,
          emailHash,
          tokenKeyId,
          occurredAt,
        },
      });
      const subject = {
        workspaceId,
        contactId,
        campaignId,
        messageId: message?.id ?? null,
        method: channel,
        occurredAt,
      };
      const counts: Record<string, number> = {};
      for (const participant of this.participants) {
        Object.assign(counts, await participant.onOptOut(tx, subject));
      }
      await this.audit.record(
        {
          action: 'contact.unsubscribed',
          workspaceId,
          actorType: 'SYSTEM',
          actorUserId: null,
          targetType: 'contact',
          targetId: contactId,
          metadata: { method: channel, campaignId, ...counts },
        },
        meta,
        tx,
      );
      return 'applied' as const;
    });
    this.logger.info({ workspaceId, contactId, outcome, method: channel }, 'contact.unsubscribe');
    return { senderName: await this.senderName(workspaceId, target.campaignId) };
  }

  private async senderName(workspaceId: string, campaignId: string): Promise<string> {
    const db = createTenantClient(this.prisma, workspaceId);
    const campaign = await db.campaign.findFirst({
      where: { id: campaignId, workspaceId },
      select: { businessProfile: { select: { name: true } } },
    });
    if (campaign?.businessProfile.name) return campaign.businessProfile.name;
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { name: true },
    });
    return workspace?.name ?? 'the sender';
  }
}
