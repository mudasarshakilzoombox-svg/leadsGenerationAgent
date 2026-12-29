import { Inject, Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { UnsubscribeTokens } from '../../../security/signed-token.js';
import type { UnsubscribeMethod } from '../../../generated/prisma/client.js';
import { createTenantClient, type TenantTx } from '../../../tenancy/tenant-client.js';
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

const SOURCE_TYPE = {
  ONE_CLICK: 'unsubscribe_one_click',
  LINK: 'unsubscribe_link',
  MAILTO: 'unsubscribe_mailto',
  REPLY_CLASSIFIED: 'unsubscribe_reply',
  MANUAL: 'unsubscribe_manual',
} as const;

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
    const outcome = await db.$transaction((tx) =>
      this.applyInTx(
        tx,
        {
          workspaceId,
          contactId,
          campaignId: target.campaignId,
          method: channel,
          tokenKeyId,
          messageId: null,
        },
        meta,
      ),
    );
    this.logger.info({ workspaceId, contactId, outcome, method: channel }, 'contact.unsubscribe');
    return { senderName: await this.senderName(workspaceId, target.campaignId) };
  }

  /**
   * The unsubscribe itself, inside the caller's transaction: the link and one-click paths above,
   * and a reply to our List-Unsubscribe mailto found by inbox sync (07 §7, ADR-0063), so the
   * stored message and the unsubscribe commit together.
   */
  async applyInTx(
    tx: TenantTx,
    input: {
      workspaceId: string;
      contactId: string;
      /** The campaign the email belonged to, when known (it may have been deleted). */
      campaignId: string | null;
      method: UnsubscribeMethod;
      tokenKeyId: string | null;
      /** The message that carried the request (the mailto reply), if any. */
      messageId: string | null;
      /** The classification that found the request (AIC-AUD-03, ADR-0065). */
      aiRunId?: string | null;
      /** The person who marked the reply as an unsubscribe. */
      actorUserId?: string | null;
    },
    meta: RequestMeta = {},
  ): Promise<'applied' | 'already' | 'contact_gone'> {
    const { workspaceId, contactId } = input;
    // One unsubscribe at a time per contact: the row lock serialises double clicks.
    const locked = await tx.$queryRaw<Array<{ email_normalized: string | null }>>`
      SELECT email_normalized FROM contacts
      WHERE id = ${contactId}::uuid AND workspace_id = ${workspaceId}::uuid
      FOR UPDATE`;
    const email = locked[0]?.email_normalized ?? null;
    if (locked.length === 0 || !email) return 'contact_gone';

    const campaign = input.campaignId
      ? await tx.campaign.findFirst({
          where: { id: input.campaignId, workspaceId },
          select: { id: true },
        })
      : null;
    const campaignId = campaign?.id ?? null;
    const already = await tx.unsubscribe.findFirst({
      where: { workspaceId, contactId, campaignId },
      select: { id: true },
    });
    if (already) return 'already';

    const emailHash = suppressionEmailHash(email, this.env.EMAIL_HASH_PEPPER);
    const suppression = await this.suppression.protect(
      tx,
      workspaceId,
      { emailHash, email },
      {
        reason: 'UNSUBSCRIBED',
        sourceType: SOURCE_TYPE[input.method],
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
    const messageId = message?.id ?? input.messageId ?? null;
    const occurredAt = new Date();
    // ownership-exempt: compliance owns unsubscribes (DATABASE_DESIGN §3)
    await tx.unsubscribe.create({
      data: {
        workspaceId,
        suppressionId: suppression.id,
        contactId,
        campaignId,
        messageId,
        method: input.method,
        emailHash,
        tokenKeyId: input.tokenKeyId,
        occurredAt,
      },
    });
    const subject = {
      workspaceId,
      contactId,
      campaignId,
      messageId,
      method: input.method,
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
        actorType: input.actorUserId ? 'USER' : 'SYSTEM',
        actorUserId: input.actorUserId ?? null,
        targetType: 'contact',
        targetId: contactId,
        metadata: {
          method: input.method,
          campaignId,
          ...(input.aiRunId ? { aiRunId: input.aiRunId } : {}),
          ...counts,
        },
      },
      meta,
      tx,
    );
    return 'applied';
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
