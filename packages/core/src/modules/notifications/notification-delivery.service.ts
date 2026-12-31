import { Inject, Injectable } from '@nestjs/common';
import {
  CAMPAIGN_PAUSE_REASON_LABELS,
  CAMPAIGN_PAUSE_REASON_TEXT,
  LEAD_REFILL_STOP_LABELS,
  LeadRefillSettingSchema,
  LEAD_RUN_FAILURE_LABELS,
  type LeadRunFailureCode,
  type EmailTemplate,
  INBOX_STATUS_LABELS,
  type SendingStanding,
  type JobEnvelope,
  MAILBOX_STATUS_REASON_TEXT,
  type MailboxStatusReason,
  NotifyEmailArgsSchema,
  REPLY_CATEGORY_LABELS,
  NotificationRefsSchema,
} from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../config/config.module.js';
import type { BaseServerEnv } from '../../config/env.js';
import { PrismaService } from '../../database/prisma.service.js';
import { AUTH_TOKEN_TTL, generateToken, hashToken, maskEmail } from '../identity/domain/index.js';
import { usageLine } from './domain/index.js';
import { SYSTEM_MAILER, type SystemMailer } from './system-mailer.js';
import { renderEmail, type TemplateData } from './templates.js';

/** What each standing means for the workspace (SA-02, ADR-0062). */
const STANDING_TEXT: Record<SendingStanding, { label: string; effect: string }> = {
  GOOD: { label: 'Good', effect: 'Sending works normally again.' },
  WARNING: {
    label: 'Warning',
    effect:
      'Sending continues. Check your lead lists for bad addresses and make sure every email is relevant to the person who gets it.',
  },
  RESTRICTED: {
    label: 'Restricted',
    effect:
      'Running campaigns keep sending at half the usual daily limit per mailbox. You cannot launch or resume campaigns until the standing improves.',
  },
  SUSPENDED: {
    label: 'Suspended',
    effect:
      'All sending is stopped and active campaigns are paused. Replies, unsubscribes and bounces are still processed.',
  },
};

const ROLE_LABELS: Record<string, string> = {
  ADMIN: 'an Admin',
  MEMBER: 'a Member',
  READ_ONLY: 'a read-only member',
};

export type DeliveryOutcome = 'sent' | 'skipped';

/**
 * Renders and sends one `notify.email` job (runs in the worker; tests call it directly).
 * Tokens are minted here, at send time, so raw tokens never sit in the database or the queue
 * (ADR-0034). Minting a new token invalidates the previous one, so only the newest link works.
 */
@Injectable()
export class NotificationDeliveryService {
  constructor(
    private readonly prisma: PrismaService,
    @Inject(SYSTEM_MAILER) private readonly mailer: SystemMailer,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
    @InjectPinoLogger(NotificationDeliveryService.name) private readonly logger: PinoLogger,
  ) {}

  private link(path: string, token?: string): string {
    const url = new URL(path, this.env.APP_ORIGIN);
    if (token) url.searchParams.set('token', token);
    return url.toString();
  }

  async deliver(envelope: JobEnvelope): Promise<DeliveryOutcome> {
    const { template, mailboxId, campaignId, leadRunId, taskId, supportSessionId } =
      NotifyEmailArgsSchema.parse(envelope.args);
    const outcome =
      envelope.entity.type === 'invitation'
        ? await this.deliverInvitation(template, envelope.entity.id)
        : envelope.entity.type === 'verification_token'
          ? await this.deliverVerificationToken(template, envelope.entity.id)
          : template === 'mailbox.attention'
            ? await this.deliverMailboxAttention(envelope.entity.id, mailboxId)
            : template === 'reply.needs_response'
              ? await this.deliverReplyNotice(envelope.entity.id, taskId)
              : template === 'support.access_started'
                ? await this.deliverSupportNotice(envelope.entity.id, supportSessionId)
                : template.startsWith('usage.') || template === 'credits.low'
                  ? await this.deliverUsageNotice(
                      template,
                      envelope.entity.id,
                      envelope.workspaceId,
                    )
                  : template.startsWith('billing.')
                    ? await this.deliverBillingNotice(
                        template,
                        envelope.entity.id,
                        envelope.workspaceId,
                      )
                    : template === 'workspace.standing_changed' ||
                        template === 'admin.workspace_flagged'
                      ? await this.deliverStandingNotice(
                          template,
                          envelope.entity.id,
                          envelope.workspaceId,
                        )
                      : template.startsWith('campaign.')
                        ? await this.deliverCampaignNotice(
                            template,
                            envelope.entity.id,
                            campaignId,
                            leadRunId,
                          )
                        : await this.deliverToUser(template, envelope.entity.id);
    this.logger.info(
      { template, entityType: envelope.entity.type, entityId: envelope.entity.id, outcome },
      'System email processed',
    );
    return outcome;
  }

  private async deliverToUser(template: EmailTemplate, userId: string): Promise<DeliveryOutcome> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, email: true, name: true, emailVerifiedAt: true, deletedAt: true },
    });
    if (!user || user.deletedAt) return 'skipped';

    const data: TemplateData = { name: user.name };
    const now = Date.now();
    switch (template) {
      case 'auth.verify_email': {
        if (user.emailVerifiedAt) return 'skipped';
        const token = generateToken();
        await this.prisma.$transaction([
          // ownership-exempt: ADR-0034 token minted at send time
          this.prisma.verificationToken.deleteMany({
            where: { userId, purpose: 'EMAIL_VERIFY', usedAt: null },
          }),
          // ownership-exempt: ADR-0034 token minted at send time
          this.prisma.verificationToken.create({
            data: {
              userId,
              purpose: 'EMAIL_VERIFY',
              tokenHash: hashToken(token),
              expiresAt: new Date(now + AUTH_TOKEN_TTL.emailVerifySeconds * 1000),
            },
          }),
        ]);
        data.link = this.link('/verify-email', token);
        break;
      }
      case 'auth.password_reset': {
        const token = generateToken();
        await this.prisma.$transaction([
          // ownership-exempt: ADR-0034 token minted at send time
          this.prisma.passwordReset.deleteMany({ where: { userId, usedAt: null } }),
          // ownership-exempt: ADR-0034 token minted at send time
          this.prisma.passwordReset.create({
            data: {
              userId,
              tokenHash: hashToken(token),
              expiresAt: new Date(now + AUTH_TOKEN_TTL.passwordResetSeconds * 1000),
            },
          }),
        ]);
        data.link = this.link('/reset-password', token);
        break;
      }
      case 'auth.signup_existing':
      case 'auth.password_changed':
      case 'auth.new_device':
      case 'auth.account_locked':
      case 'auth.mfa_enabled':
      case 'auth.mfa_reset':
      case 'auth.mfa_recovery_used':
        data.link = this.link('/forgot-password');
        break;
      case 'workspace.invitation':
      case 'mailbox.attention':
      case 'campaign.launch_requested':
      case 'campaign.launch_decided':
      case 'campaign.drafts_out_of_credits':
      case 'campaign.auto_paused':
      case 'campaign.lead_run_done':
      case 'campaign.lead_run_failed':
      case 'campaign.lead_refill_stopped':
      case 'reply.needs_response':
      case 'reply.digest':
      case 'workspace.standing_changed':
      case 'billing.trial_ended':
      case 'billing.plan_ended':
      case 'billing.payment_failed':
      case 'billing.sending_paused':
      case 'credits.low':
      case 'usage.emails_low':
      case 'usage.emails_reached':
      case 'usage.contacts_high':
      case 'admin.workspace_flagged':
      case 'auth.email_change_verify':
      case 'auth.email_changed':
      case 'auth.identity_link':
        return 'skipped';
    }
    await this.send(template, user.email, data);
    return 'sent';
  }

  /**
   * Email change, its revert notice and identity-link confirmation (08-authentication §4.3, §4.5).
   * The API stores the request with an unusable placeholder hash; the real token is minted here,
   * at send time, and only its hash is stored (ADR-0034).
   */
  private async deliverVerificationToken(
    template: EmailTemplate,
    id: string,
  ): Promise<DeliveryOutcome> {
    const plan = {
      'auth.email_change_verify': { purpose: 'EMAIL_CHANGE', path: '/email/confirm' },
      'auth.email_changed': { purpose: 'EMAIL_CHANGE_REVERT', path: '/email/revert' },
      'auth.identity_link': { purpose: 'IDENTITY_LINK', path: '/login/link/confirm' },
    } as const;
    if (!(template in plan)) return 'skipped';
    const { purpose, path } = plan[template as keyof typeof plan];
    const row = await this.prisma.verificationToken.findUnique({
      where: { id },
      select: {
        id: true,
        purpose: true,
        newEmail: true,
        payload: true,
        usedAt: true,
        expiresAt: true,
        user: { select: { email: true, name: true, deletedAt: true } },
      },
    });
    if (
      !row ||
      row.purpose !== purpose ||
      row.usedAt ||
      row.expiresAt <= new Date() ||
      row.user.deletedAt
    ) {
      return 'skipped';
    }
    const token = generateToken();
    // ownership-exempt: ADR-0034 token minted at send time
    const updated = await this.prisma.verificationToken.updateMany({
      where: { id: row.id, usedAt: null },
      data: { tokenHash: hashToken(token) },
    });
    if (updated.count !== 1) return 'skipped';

    const data: TemplateData = { name: row.user.name, link: this.link(path, token) };
    let to = row.user.email;
    if (purpose === 'EMAIL_CHANGE') {
      // Verification goes to the NEW address.
      if (!row.newEmail) return 'skipped';
      to = row.newEmail;
    } else if (purpose === 'EMAIL_CHANGE_REVERT') {
      // The notice goes to the OLD address (stored in new_email), naming the new one masked.
      if (!row.newEmail) return 'skipped';
      to = row.newEmail;
      data.maskedEmail = maskEmail(row.user.email);
    } else {
      const provider = (row.payload as { provider?: string } | null)?.provider;
      data.providerLabel = provider === 'microsoft' ? 'Microsoft' : 'Google';
    }
    await this.send(template, to, data);
    return 'sent';
  }

  /**
   * A mailbox needs attention (MBX-01 AC2, MBX-06): sent to its owner and the workspace Owner.
   * Skipped when the mailbox is connected again by the time the job runs, or the recipient is no
   * longer a member of the workspace.
   */
  private async deliverMailboxAttention(
    userId: string,
    mailboxId: string | undefined,
  ): Promise<DeliveryOutcome> {
    if (!mailboxId) return 'skipped';
    const mailbox = await this.prisma.inboxConnection.findUnique({
      where: { id: mailboxId },
      select: {
        workspaceId: true,
        emailAddress: true,
        status: true,
        statusReason: true,
        deletedAt: true,
        workspace: { select: { name: true, slug: true, deletedAt: true } },
      },
    });
    if (!mailbox || mailbox.deletedAt || mailbox.status === 'CONNECTED') return 'skipped';
    if (mailbox.workspace.deletedAt) return 'skipped';
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        name: true,
        deletedAt: true,
        memberships: { where: { workspaceId: mailbox.workspaceId }, select: { id: true } },
      },
    });
    if (!user || user.deletedAt || user.memberships.length === 0) return 'skipped';
    const reason = mailbox.statusReason as MailboxStatusReason | null;
    await this.send('mailbox.attention', user.email, {
      name: user.name,
      workspaceName: mailbox.workspace.name,
      mailboxAddress: mailbox.emailAddress,
      statusLabel: INBOX_STATUS_LABELS[mailbox.status],
      reasonText: (reason && MAILBOX_STATUS_REASON_TEXT[reason]) ?? null,
      link: this.link(`/${mailbox.workspace.slug}/integrations`),
    });
    return 'sent';
  }

  /**
   * A reply that needs an answer (INB-03, ADR-0065). Skipped when the task was closed meanwhile or
   * the recipient left the workspace. Names the category only: never the sender or their text.
   */
  private async deliverReplyNotice(
    userId: string,
    taskId: string | undefined,
  ): Promise<DeliveryOutcome> {
    if (!taskId) return 'skipped';
    const task = await this.prisma.task.findUnique({
      where: { id: taskId },
      select: {
        status: true,
        workspaceId: true,
        conversationId: true,
        workspace: { select: { name: true, slug: true, deletedAt: true } },
        message: {
          select: {
            classification: { select: { category: true, overriddenCategory: true } },
          },
        },
      },
    });
    if (!task || task.status !== 'OPEN' || task.workspace.deletedAt) return 'skipped';
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        name: true,
        deletedAt: true,
        memberships: { where: { workspaceId: task.workspaceId }, select: { id: true } },
      },
    });
    if (!user || user.deletedAt || user.memberships.length === 0) return 'skipped';
    const c = task.message.classification;
    const category = c?.overriddenCategory ?? c?.category;
    await this.send('reply.needs_response', user.email, {
      name: user.name,
      workspaceName: task.workspace.name,
      ...(category ? { statusLabel: REPLY_CATEGORY_LABELS[category] } : {}),
      link: this.link(`/${task.workspace.slug}/inbox?c=${task.conversationId}`),
    });
    return 'sent';
  }

  /** Support opened the workspace (SA-05, ADR-0071). Names the reason, never the staff member. */
  private async deliverSupportNotice(
    userId: string,
    supportSessionId: string | undefined,
  ): Promise<DeliveryOutcome> {
    if (!supportSessionId) return 'skipped';
    const support = await this.prisma.supportSession.findUnique({
      where: { id: supportSessionId },
      select: {
        reason: true,
        workspaceId: true,
        workspace: { select: { name: true, slug: true, deletedAt: true } },
      },
    });
    if (!support || support.workspace.deletedAt) return 'skipped';
    const member = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId: support.workspaceId, userId, user: { deletedAt: null } },
      select: { user: { select: { email: true, name: true } } },
    });
    if (!member) return 'skipped';
    await this.send('support.access_started', member.user.email, {
      name: member.user.name,
      workspaceName: support.workspace.name,
      reasonText: support.reason,
      link: this.link(`/${support.workspace.slug}/settings/audit-log`),
    });
    return 'sent';
  }

  /**
   * Launch approval and out-of-credits notices (APR-04 AC1, CAM-04 AC4; ADR-0058). The state is
   * re-checked at send time: a request that was already decided, or a pause that already ended,
   * sends nothing. The recipient must still be a member of the workspace.
   */
  private async deliverCampaignNotice(
    template: EmailTemplate,
    userId: string,
    campaignId: string | undefined,
    leadRunId?: string,
  ): Promise<DeliveryOutcome> {
    if (!campaignId) return 'skipped';
    const campaign = await this.prisma.campaign.findUnique({
      where: { id: campaignId },
      select: {
        id: true,
        workspaceId: true,
        name: true,
        status: true,
        deletedAt: true,
        generationPausedReason: true,
        pausedReason: true,
        settings: true,
        workspace: { select: { name: true, slug: true, deletedAt: true } },
        approvals: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            status: true,
            comment: true,
            requestedByUserId: true,
            decidedByUserId: true,
          },
        },
      },
    });
    if (!campaign || campaign.deletedAt || campaign.workspace.deletedAt) return 'skipped';
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        name: true,
        deletedAt: true,
        memberships: { where: { workspaceId: campaign.workspaceId }, select: { id: true } },
      },
    });
    if (!user || user.deletedAt || user.memberships.length === 0) return 'skipped';
    const approval = campaign.approvals[0];
    const nameOf = async (id: string | null | undefined) =>
      id
        ? ((await this.prisma.user.findUnique({ where: { id }, select: { name: true } }))?.name ??
          null)
        : null;
    const slug = campaign.workspace.slug;
    const data: TemplateData = {
      name: user.name,
      workspaceName: campaign.workspace.name,
      campaignName: campaign.name,
    };
    switch (template) {
      case 'campaign.launch_requested':
        if (campaign.status !== 'PENDING_APPROVAL' || approval?.status !== 'PENDING')
          return 'skipped';
        data.personName = await nameOf(approval.requestedByUserId);
        data.link = this.link(`/${slug}/campaigns/approvals`);
        break;
      case 'campaign.launch_decided':
        if (approval?.status !== 'APPROVED' && approval?.status !== 'REJECTED') return 'skipped';
        data.approved = approval.status === 'APPROVED';
        data.comment = approval.comment;
        data.personName = await nameOf(approval.decidedByUserId);
        data.link = this.link(`/${slug}/campaigns/${campaign.id}`);
        break;
      case 'campaign.drafts_out_of_credits':
        if (campaign.generationPausedReason !== 'OUT_OF_CREDITS') return 'skipped';
        data.link = this.link(`/${slug}/billing`);
        break;
      case 'campaign.auto_paused': {
        const reason = campaign.pausedReason;
        if (campaign.status !== 'PAUSED' || !reason || reason === 'MANUAL') return 'skipped';
        data.statusLabel = CAMPAIGN_PAUSE_REASON_LABELS[reason];
        data.reasonText = CAMPAIGN_PAUSE_REASON_TEXT[reason];
        data.link = this.link(`/${slug}/campaigns/${campaign.id}`);
        break;
      }
      case 'campaign.lead_refill_stopped': {
        const settings = campaign.settings as Record<string, unknown> | null;
        const refill = LeadRefillSettingSchema.safeParse(settings?.leadRefill);
        if (!refill.success || !refill.data.stoppedReason) return 'skipped';
        data.reasonText = LEAD_REFILL_STOP_LABELS[refill.data.stoppedReason];
        data.link = this.link(`/${slug}/campaigns/${campaign.id}`);
        break;
      }
      case 'campaign.lead_run_done':
      case 'campaign.lead_run_failed': {
        if (!leadRunId) return 'skipped';
        const run = await this.prisma.campaignLeadRun.findFirst({
          where: { id: leadRunId, campaignId: campaign.id },
          select: {
            kind: true,
            status: true,
            found: true,
            enrolled: true,
            draftsQueued: true,
            failureCode: true,
          },
        });
        const done = template === 'campaign.lead_run_done';
        if (!run || run.status !== (done ? 'DONE' : 'FAILED')) return 'skipped';
        data.refill = run.kind === 'REFILL';
        data.summaryLines = [
          `New leads found: ${run.found}. Added to the campaign: ${run.enrolled}.`,
          ...(run.draftsQueued > 0
            ? [`First emails being written: ${run.draftsQueued}. They wait for your review.`]
            : []),
        ];
        if (!done && run.failureCode) {
          data.reasonText = LEAD_RUN_FAILURE_LABELS[run.failureCode as LeadRunFailureCode] ?? null;
        }
        data.link = this.link(
          done && run.draftsQueued > 0
            ? `/${slug}/campaigns/${campaign.id}/review`
            : `/${slug}/campaigns/${campaign.id}`,
        );
        break;
      }
      default:
        return 'skipped';
    }
    await this.send(template, user.email, data);
    return 'sent';
  }

  /**
   * Account standing notices (SA-02, ADR-0062). `workspace.standing_changed` goes to a member
   * (the Owner) with the current standing; `admin.workspace_flagged` goes to a Super Admin.
   */
  private async deliverStandingNotice(
    template: EmailTemplate,
    userId: string,
    workspaceId: string | null,
  ): Promise<DeliveryOutcome> {
    if (!workspaceId) return 'skipped';
    const workspace = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: {
        name: true,
        slug: true,
        deletedAt: true,
        sendingStanding: true,
        standingReason: true,
      },
    });
    if (!workspace || workspace.deletedAt) return 'skipped';
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        name: true,
        deletedAt: true,
        platformRole: true,
        memberships: { where: { workspaceId }, select: { id: true } },
      },
    });
    if (!user || user.deletedAt) return 'skipped';
    if (template === 'admin.workspace_flagged' && user.platformRole !== 'SUPER_ADMIN') {
      return 'skipped';
    }
    if (template === 'workspace.standing_changed' && user.memberships.length === 0) {
      return 'skipped';
    }
    const standing = STANDING_TEXT[workspace.sendingStanding];
    const data: TemplateData = {
      name: user.name,
      workspaceName: workspace.name,
      statusLabel: standing.label,
      reasonText: workspace.standingReason,
    };
    if (template === 'workspace.standing_changed') {
      data.comment = standing.effect;
      data.link = this.link(`/${workspace.slug}/campaigns`);
    }
    await this.send(template, user.email, data);
    return 'sent';
  }

  /**
   * Plan and payment notices to the Owner (BIL-01, BIL-05, BIL-06, ADR-0069). The state is read
   * again at send time: a workspace that has paid meanwhile gets nothing.
   */
  private async deliverBillingNotice(
    template: EmailTemplate,
    userId: string,
    workspaceId: string | null,
  ): Promise<DeliveryOutcome> {
    if (!workspaceId) return 'skipped';
    const membership = await this.prisma.workspaceMember.findFirst({
      where: { workspaceId, userId, roleKey: 'OWNER', user: { deletedAt: null } },
      select: {
        user: { select: { email: true, name: true } },
        workspace: {
          select: {
            name: true,
            slug: true,
            status: true,
            deletedAt: true,
            defaultTimezone: true,
            readOnlySince: true,
            readOnlyReason: true,
            subscription: { select: { gracePeriodEndsAt: true } },
          },
        },
      },
    });
    if (!membership || membership.workspace.deletedAt) return 'skipped';
    const { user, workspace: ws } = membership;
    const graceEndsAt = ws.subscription?.gracePeriodEndsAt ?? null;
    const now = new Date();
    const still =
      template === 'billing.trial_ended'
        ? ws.status === 'READ_ONLY' && ws.readOnlyReason === 'TRIAL_ENDED'
        : template === 'billing.plan_ended'
          ? ws.status === 'READ_ONLY' && ws.readOnlyReason === 'CANCELED'
          : ws.status === 'PAST_DUE' &&
            graceEndsAt !== null &&
            graceEndsAt > now === (template === 'billing.payment_failed');
    if (!still) return 'skipped';
    await this.send(template, user.email, {
      name: user.name,
      workspaceName: ws.name,
      reminder:
        ws.readOnlySince !== null && now.getTime() - ws.readOnlySince.getTime() > 7 * 86_400_000,
      ...(graceEndsAt
        ? {
            dateText: new Intl.DateTimeFormat('en-GB', {
              dateStyle: 'long',
              timeZone: ws.defaultTimezone,
            }).format(graceEndsAt),
          }
        : {}),
      link: this.link(`/${ws.slug}/billing`),
    });
    return 'sent';
  }

  /**
   * Warnings about plan limits, to the Owner (BIL-03 AC4, ADR-0070). The numbers are the ones of
   * the notification. A workspace that became read-only or was closed meanwhile gets nothing.
   */
  private async deliverUsageNotice(
    template: EmailTemplate,
    userId: string,
    workspaceId: string | null,
  ): Promise<DeliveryOutcome> {
    if (!workspaceId) return 'skipped';
    const [membership, notice] = await Promise.all([
      this.prisma.workspaceMember.findFirst({
        where: { workspaceId, userId, roleKey: 'OWNER', user: { deletedAt: null } },
        select: {
          user: { select: { email: true, name: true } },
          workspace: { select: { name: true, slug: true, status: true, deletedAt: true } },
        },
      }),
      this.prisma.notification.findFirst({
        where: { workspaceId, userId, type: template },
        orderBy: { createdAt: 'desc' },
        select: { refs: true },
      }),
    ]);
    if (!membership || membership.workspace.deletedAt) return 'skipped';
    const { user, workspace: ws } = membership;
    if (['READ_ONLY', 'PENDING_DELETION', 'CLOSED'].includes(ws.status)) return 'skipped';
    const refs = NotificationRefsSchema.safeParse(notice?.refs).data ?? {};
    await this.send(template, user.email, {
      name: user.name,
      workspaceName: ws.name,
      trial: refs.period === 'total',
      usageText:
        template === 'usage.contacts_high'
          ? usageLine(refs, 'contacts', 'stored')
          : usageLine(refs, 'emails', 'sent'),
      link: this.link(`/${ws.slug}/billing`),
    });
    return 'sent';
  }

  private async deliverInvitation(
    template: EmailTemplate,
    invitationId: string,
  ): Promise<DeliveryOutcome> {
    if (template !== 'workspace.invitation') return 'skipped';
    const invitation = await this.prisma.invitation.findUnique({
      where: { id: invitationId },
      select: {
        id: true,
        emailNormalized: true,
        roleKey: true,
        expiresAt: true,
        acceptedAt: true,
        revokedAt: true,
        invitedBy: { select: { name: true } },
        workspace: { select: { name: true, deletedAt: true, status: true } },
      },
    });
    if (
      !invitation ||
      invitation.acceptedAt ||
      invitation.revokedAt ||
      invitation.expiresAt <= new Date() ||
      invitation.workspace.deletedAt ||
      invitation.workspace.status === 'CLOSED'
    ) {
      return 'skipped';
    }
    const token = generateToken();
    // Rotating the hash invalidates any earlier link for this invitation.
    // ownership-exempt: ADR-0034 invitation token minted at send time
    await this.prisma.invitation.update({
      where: { id: invitation.id },
      data: { tokenHash: hashToken(token) },
    });
    await this.send(template, invitation.emailNormalized, {
      workspaceName: invitation.workspace.name,
      inviterName: invitation.invitedBy?.name ?? null,
      roleLabel: ROLE_LABELS[invitation.roleKey] ?? 'a member',
      link: this.link('/invitations/accept', token),
    });
    return 'sent';
  }

  private async send(template: EmailTemplate, to: string, data: TemplateData): Promise<void> {
    const rendered = renderEmail(template, data);
    await this.mailer.send({ to, template, ...rendered });
  }
}
