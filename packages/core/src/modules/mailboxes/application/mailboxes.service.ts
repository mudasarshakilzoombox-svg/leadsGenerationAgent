import { Inject, Injectable } from '@nestjs/common';
import {
  type ConnectSmtpImapRequest,
  ConnectSmtpImapRequestSchema,
  MAILBOX_LIMITS,
  MAILBOX_PRESETS,
  type Mailbox,
  type MailboxList,
  type MailboxTestFailure,
  type MailboxTestResult,
  type ReplaceMailboxCredentialsRequest,
  ReplaceMailboxCredentialsRequestSchema,
  type UpdateMailboxSettingsRequest,
  UpdateMailboxSettingsRequestSchema,
} from '@lga/contracts';
import { uuidv7 } from '../../../database/uuidv7.js';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { limitLockKey, PlanLimitPolicy } from '../../billing/index.js';
import { MailboxCredentials, type MailboxServerConfig } from '../../integrations/index.js';
import {
  addressDomain,
  checkSettings,
  isAuthError,
  isOAuthMailProvider,
  mailFailure,
  newRampUp,
  normalizeMailboxAddress,
  normalizeMailPassword,
  oauthFailure,
} from '../domain/index.js';
import { MailboxJobs } from '../infrastructure/mailbox-jobs.js';
import {
  type ConnectionHealth,
  MAILBOX_PROVIDER,
  type MailboxCheck,
  type MailboxProvider,
} from '../infrastructure/mailbox-provider.js';
import { OAuthMailboxClient } from '../infrastructure/oauth-mailbox.client.js';
import { type MailboxRow, mailboxSelect, toMailbox } from './mailbox-mapper.js';
import { MailboxStatusWriter } from './mailbox-status.js';
import { MailboxTokens } from './mailbox-tokens.js';

/** Connection tests per mailbox (or per user while connecting) per minute. */
const TEST_RULE = { scope: 'mailboxes:test', limit: 10, windowSeconds: 60 };
const CONNECT_RULE = { scope: 'mailboxes:connect', limit: 10, windowSeconds: 60 };
const LIMIT_HINT = 'Disconnect a mailbox or upgrade your plan to connect another.';

const notFound = () => new DomainError('NOT_FOUND', 'Mailbox not found.');

/** MBX-02 AC2: a 422 with the mapped error on the field the user should fix. */
function testFailed(failure: MailboxTestFailure): DomainError {
  return new DomainError('UNPROCESSABLE', failure.message, {
    errors: [
      {
        pointer: `/${failure.field.replace('.', '/')}`,
        code: failure.code.toLowerCase(),
        message: failure.message,
      },
    ],
    extensions: { reason: failure.code, failure },
  });
}

function duplicate(): DomainError {
  const message = 'This mailbox is already connected in this workspace.';
  return new DomainError('CONFLICT', message, {
    errors: [{ pointer: '/emailAddress', code: 'duplicate', message }],
    extensions: { reason: 'DUPLICATE' },
  });
}

/**
 * Mailboxes (PRD MBX-01 to MBX-06; ADR-0053, ADR-0054): SMTP/IMAP connect (tested before anything
 * is stored) and password reconnect; for every kind test, settings, pause/resume and disconnect.
 * Microsoft and Gmail connect through MailboxOAuthService. Members act on their own
 * mailboxes, Owners and Admins on all (`mailboxes.manage_all`). Lookups are always tenant-scoped.
 */
@Injectable()
export class MailboxesService {
  constructor(
    @Inject(MAILBOX_PROVIDER) private readonly provider: MailboxProvider,
    private readonly credentials: MailboxCredentials,
    private readonly limits: PlanLimitPolicy,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
    private readonly jobs: MailboxJobs,
    private readonly status: MailboxStatusWriter,
    private readonly tokens: MailboxTokens,
    private readonly oauth: OAuthMailboxClient,
  ) {}

  async list(access: WorkspaceAccess): Promise<MailboxList> {
    const rows = await access.db.inboxConnection.findMany({
      where: { deletedAt: null },
      select: mailboxSelect,
      orderBy: { createdAt: 'asc' },
    });
    const [configs, limit] = await Promise.all([
      this.configs(access, rows),
      this.limits.limitFor(access.workspaceId, 'mailboxes'),
    ]);
    const now = new Date();
    return {
      items: rows.map((r) =>
        toMailbox(
          r,
          configs.get(r.providerConnectionId ?? '') ?? null,
          this.canManage(access, r),
          now,
        ),
      ),
      usage: { used: rows.filter((r) => r.status !== 'DISCONNECTED').length, limit },
    };
  }

  async get(access: WorkspaceAccess, mailboxId: string): Promise<Mailbox> {
    const row = await this.find(access, mailboxId);
    return this.view(access, row);
  }

  /** MBX-02: test SMTP and IMAP login, then store encrypted credentials and the mailbox. */
  async connect(
    access: WorkspaceAccess,
    input: ConnectSmtpImapRequest,
    meta: RequestMeta,
  ): Promise<Mailbox> {
    const req = ConnectSmtpImapRequestSchema.parse(input);
    await this.limiter.consume(
      CONNECT_RULE,
      access.userId,
      'Several connection attempts in the last minute. Wait a moment and try again.',
    );
    const address = normalizeMailboxAddress(req.emailAddress);
    const existing = await access.db.inboxConnection.findFirst({
      where: { emailNormalized: address, deletedAt: null },
      select: { id: true },
    });
    if (existing) throw duplicate();
    const limit = await this.limits.limitFor(access.workspaceId, 'mailboxes');
    this.limits.assertWithin('mailboxes', await this.used(access.db), limit, LIMIT_HINT);

    const password = normalizeMailPassword(req.preset, req.password);
    const config: MailboxServerConfig = {
      preset: req.preset,
      smtp: req.smtp,
      imap: req.imap,
      username: req.username,
    };
    const health = await this.verify(access.workspaceId, null, config, password);
    if (!health.ok) throw testFailed(mailFailure(health.server, health.code));

    const mailboxId = uuidv7();
    const connectionId = uuidv7();
    const now = new Date();
    const domain = addressDomain(address);
    let sendingDomainId: string;
    try {
      sendingDomainId = await access.db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${limitLockKey(access.workspaceId, 'mailboxes')}, 0))`;
        this.limits.assertWithin('mailboxes', await this.used(tx), limit, LIMIT_HINT);
        await this.credentials.create(tx, {
          id: connectionId,
          workspaceId: access.workspaceId,
          ownerUserId: access.userId,
          config,
          password,
        });
        const sendingDomain = await tx.sendingDomain.upsert({
          where: { workspaceId_domain: { workspaceId: access.workspaceId, domain } },
          create: { workspaceId: access.workspaceId, domain },
          update: {},
          select: { id: true },
        });
        await tx.inboxConnection.create({
          data: {
            id: mailboxId,
            workspaceId: access.workspaceId,
            ownerUserId: access.userId,
            providerConnectionId: connectionId,
            sendingDomainId: sendingDomain.id,
            provider: 'SMTP_IMAP',
            emailAddress: address,
            emailNormalized: address,
            displayName: req.displayName?.trim() || null,
            status: 'CONNECTED',
            dailyLimit: MAILBOX_LIMITS.defaultDaily,
            minIntervalSeconds: MAILBOX_LIMITS.defaultIntervalSeconds,
            rampUp: newRampUp(now) as unknown as Prisma.InputJsonValue,
            smtpSavesSent: MAILBOX_PRESETS[req.preset].savesSent,
            // The cursor starts at UIDNEXT, so old mail is never imported (07 §3.1).
            syncCursor: {
              inbox: { uidValidity: health.imap.uidValidity, uidNext: health.imap.uidNext },
              sentFolder: health.imap.sentFolder,
            },
            health: {
              checkedAt: now.toISOString(),
              lastErrorCode: null,
              sent7d: 0,
              hardBounces7d: 0,
              pausedUntil: null,
            },
          },
        });
        await this.audit.record(
          {
            action: 'mailbox.connected',
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            targetType: 'inbox_connection',
            targetId: mailboxId,
            metadata: {
              provider: 'SMTP_IMAP',
              preset: req.preset,
              sendingDomainId: sendingDomain.id,
            },
          },
          meta,
          tx,
        );
        return sendingDomain.id;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw duplicate();
      }
      throw error;
    }
    // MBX-04 AC2: the domain is checked on connect.
    await this.jobs.enqueueDnsCheck(this.ref(access, meta), sendingDomainId);
    return this.get(access, mailboxId);
  }

  /** "Test": logs in with the stored credentials and updates the status (MBX-06). */
  async test(
    access: WorkspaceAccess,
    mailboxId: string,
    meta: RequestMeta,
  ): Promise<MailboxTestResult> {
    const row = await this.findManaged(access, mailboxId);
    await this.limiter.consume(
      TEST_RULE,
      row.id,
      'This mailbox was tested several times in the last minute. Try again shortly.',
    );
    const oauth = isOAuthMailProvider(row.provider);
    let health: MailboxCheck;
    if (oauth) {
      if (row.status === 'DISCONNECTED' || !row.providerConnectionId) {
        throw new DomainError('ILLEGAL_STATE_TRANSITION', 'Reconnect this mailbox first.');
      }
      // MBX-01 AC1: a fresh token, then the account and the inbox (ADR-0054).
      health = await this.tokens.check(access.db, row, {
        interactive: true,
        actorUserId: access.userId,
      });
    } else {
      const opened = row.providerConnectionId
        ? await this.credentials.open(access.db, access.workspaceId, row.providerConnectionId)
        : null;
      if (!opened) {
        throw new DomainError('ILLEGAL_STATE_TRANSITION', 'Reconnect this mailbox first.');
      }
      health = await this.verify(access.workspaceId, row.id, opened.config, opened.password);
    }
    const now = new Date().toISOString();
    // A provider asking us to slow down (429) changes nothing but the last error.
    const event = health.ok
      ? ({ type: 'CHECK_OK' } as const)
      : health.code === 'PROVIDER_BUSY'
        ? null
        : isAuthError(health.code)
          ? ({ type: 'AUTH_FAILED' } as const)
          : ({ type: 'CONNECTION_FAILED' } as const);
    await access.db.$transaction(async (tx) => {
      if (!oauth) {
        await this.credentials.recordTest(
          tx,
          access.workspaceId,
          row.providerConnectionId!,
          health.ok ? null : health.code,
        );
      }
      // A person is watching: no email for a change they triggered themselves.
      await this.status.apply(tx, row, event, {
        actorUserId: access.userId,
        meta,
        health: { checkedAt: now, lastErrorCode: health.ok ? null : health.code },
      });
    });
    return {
      ok: health.ok,
      failure: health.ok
        ? null
        : health.server === 'oauth' || health.server === 'api'
          ? oauthFailure(health.server, health.code)
          : mailFailure(health.server, health.code),
      mailbox: await this.get(access, row.id),
    };
  }

  /** "Reconnect": new password, tested first; the old one stays if the test fails. */
  async replaceCredentials(
    access: WorkspaceAccess,
    mailboxId: string,
    input: ReplaceMailboxCredentialsRequest,
    meta: RequestMeta,
  ): Promise<Mailbox> {
    const req = ReplaceMailboxCredentialsRequestSchema.parse(input);
    const row = await this.findManaged(access, mailboxId);
    if (row.provider !== 'SMTP_IMAP' || !row.providerConnectionId) throw notFound();
    await this.limiter.consume(
      TEST_RULE,
      row.id,
      'This mailbox was tested several times in the last minute. Try again shortly.',
    );
    const current = (
      await this.credentials.describe(access.db, access.workspaceId, [row.providerConnectionId])
    ).get(row.providerConnectionId);
    if (!current) throw notFound();
    const config: MailboxServerConfig = { ...current, username: req.username ?? current.username };
    const password = normalizeMailPassword(config.preset, req.password);
    const health = await this.verify(access.workspaceId, row.id, config, password);
    if (!health.ok) throw testFailed(mailFailure(health.server, health.code));

    const limit = await this.limits.limitFor(access.workspaceId, 'mailboxes');
    await access.db.$transaction(async (tx) => {
      if (row.status === 'DISCONNECTED') {
        // A disconnected mailbox does not count against the plan; reconnecting it does.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${limitLockKey(access.workspaceId, 'mailboxes')}, 0))`;
        this.limits.assertWithin('mailboxes', await this.used(tx), limit, LIMIT_HINT);
      }
      await this.credentials.replace(
        tx,
        access.workspaceId,
        row.providerConnectionId!,
        config,
        password,
      );
      await this.status.apply(
        tx,
        row,
        { type: 'RECONNECTED' },
        {
          actorUserId: access.userId,
          meta,
          health: { checkedAt: new Date().toISOString(), lastErrorCode: null },
        },
      );
      await this.audit.record(
        {
          action: 'mailbox.reconnected',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'inbox_connection',
          targetId: row.id,
          metadata: {
            provider: row.provider,
            usernameChanged: config.username !== current.username,
          },
        },
        meta,
        tx,
      );
    });
    return this.get(access, row.id);
  }

  /** MBX-05: limit (above 50 needs the acknowledgement), spacing, display name, signature. */
  async updateSettings(
    access: WorkspaceAccess,
    mailboxId: string,
    input: UpdateMailboxSettingsRequest,
    meta: RequestMeta,
  ): Promise<Mailbox> {
    const req = UpdateMailboxSettingsRequestSchema.parse(input);
    const row = await this.findManaged(access, mailboxId);
    const check = checkSettings(row.dailyLimit, req);
    if (!check.ok) {
      const message =
        check.code === 'LIMIT_TOO_HIGH'
          ? `The daily limit is at most ${MAILBOX_LIMITS.hardMaxDaily}.`
          : `Sending more than ${MAILBOX_LIMITS.softMaxDaily} emails a day from one mailbox hurts deliverability. Confirm the warning to continue.`;
      throw new DomainError('UNPROCESSABLE', message, {
        errors: [{ pointer: '/dailyLimit', code: check.code.toLowerCase(), message }],
        extensions: { reason: check.code },
      });
    }
    const data: Prisma.InboxConnectionUpdateManyMutationInput = {};
    if (req.dailyLimit !== undefined) data.dailyLimit = req.dailyLimit;
    if (req.minIntervalSeconds !== undefined) data.minIntervalSeconds = req.minIntervalSeconds;
    if (req.displayName !== undefined) data.displayName = req.displayName?.trim() || null;
    if (req.signatureText !== undefined) data.signatureText = req.signatureText?.trim() || null;
    await access.db.$transaction(async (tx) => {
      await tx.inboxConnection.updateMany({
        where: { id: row.id, workspaceId: access.workspaceId, deletedAt: null },
        data,
      });
      await this.audit.record(
        {
          action: 'mailbox.settings_updated',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'inbox_connection',
          targetId: row.id,
          metadata: {
            dailyLimit: req.dailyLimit ?? null,
            minIntervalSeconds: req.minIntervalSeconds ?? null,
            displayNameChanged: req.displayName !== undefined,
            signatureChanged: req.signatureText !== undefined,
          },
        },
        meta,
        tx,
      );
      if (check.highLimitAcknowledged) {
        // MBX-05 AC3: who accepted the deliverability warning, and for which limit.
        await this.audit.record(
          {
            action: 'mailbox.high_limit_acknowledged',
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            targetType: 'inbox_connection',
            targetId: row.id,
            metadata: { dailyLimit: req.dailyLimit ?? null, previous: row.dailyLimit },
          },
          meta,
          tx,
        );
      }
    });
    return this.get(access, row.id);
  }

  async pause(access: WorkspaceAccess, mailboxId: string, meta: RequestMeta): Promise<Mailbox> {
    return this.command(access, mailboxId, 'PAUSE', meta);
  }

  async resume(access: WorkspaceAccess, mailboxId: string, meta: RequestMeta): Promise<Mailbox> {
    return this.command(access, mailboxId, 'RESUME', meta);
  }

  /**
   * Disconnect: the credentials are crypto-shredded and the mailbox removed (frees a slot). For
   * Gmail the refresh token is also revoked at Google, best effort, after commit (ADR-0054).
   */
  async disconnect(access: WorkspaceAccess, mailboxId: string, meta: RequestMeta): Promise<void> {
    const row = await this.findManaged(access, mailboxId);
    const toRevoke =
      row.provider === 'GOOGLE' && row.providerConnectionId
        ? await this.credentials
            .openOAuth(access.db, access.workspaceId, row.providerConnectionId)
            .catch(() => null)
        : null;
    await access.db.$transaction(async (tx) => {
      if (row.providerConnectionId) {
        await this.credentials.revoke(tx, access.workspaceId, row.providerConnectionId);
      }
      await tx.inboxConnection.updateMany({
        where: { id: row.id, workspaceId: access.workspaceId, deletedAt: null },
        data: { deletedAt: new Date(), status: 'DISCONNECTED', statusReason: null },
      });
      await this.audit.record(
        {
          action: 'mailbox.disconnected',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'inbox_connection',
          targetId: row.id,
          metadata: { provider: row.provider, sendingDomainId: row.sendingDomainId },
        },
        meta,
        tx,
      );
    });
    const token = toRevoke?.refreshToken ?? toRevoke?.accessToken;
    if (token) {
      await this.oauth.revoke(
        { workspaceId: access.workspaceId, actorUserId: access.userId, entityId: row.id },
        'GOOGLE',
        token,
      );
    }
  }

  // ------------------------------------------------------------------------------------------

  private async command(
    access: WorkspaceAccess,
    mailboxId: string,
    type: 'PAUSE' | 'RESUME',
    meta: RequestMeta,
  ): Promise<Mailbox> {
    const row = await this.findManaged(access, mailboxId);
    if (row.status === 'DISCONNECTED') {
      throw new DomainError(
        'ILLEGAL_STATE_TRANSITION',
        'This mailbox needs to be reconnected before it can be paused or resumed.',
      );
    }
    await access.db.$transaction((tx) =>
      this.status.apply(tx, row, { type }, { actorUserId: access.userId, meta }),
    );
    return this.get(access, row.id);
  }

  private verify(
    workspaceId: string,
    mailboxId: string | null,
    config: MailboxServerConfig,
    password: string,
  ): Promise<ConnectionHealth> {
    return this.provider.verifyConnection({
      workspaceId,
      mailboxId,
      settings: { smtp: config.smtp, imap: config.imap, username: config.username, password },
    });
  }

  /** Plan usage (ADR-0053): mailboxes not deleted and not DISCONNECTED. */
  private used(db: Pick<TenantTx, 'inboxConnection'>): Promise<number> {
    return db.inboxConnection.count({
      where: { deletedAt: null, status: { not: 'DISCONNECTED' } },
    });
  }

  canManage(access: WorkspaceAccess, row: Pick<MailboxRow, 'ownerUserId'>): boolean {
    if (access.can('mailboxes.manage_all')) return true;
    return access.can('mailboxes.connect_own') && row.ownerUserId === access.userId;
  }

  private async find(access: WorkspaceAccess, mailboxId: string): Promise<MailboxRow> {
    const row = await access.db.inboxConnection.findFirst({
      where: { id: mailboxId, workspaceId: access.workspaceId, deletedAt: null },
      select: mailboxSelect,
    });
    if (!row) throw notFound();
    return row;
  }

  /** Members act on their own mailboxes only; Owners and Admins on all (SECURITY §3.2). */
  private async findManaged(access: WorkspaceAccess, mailboxId: string): Promise<MailboxRow> {
    const row = await this.find(access, mailboxId);
    if (!this.canManage(access, row)) {
      throw new DomainError('PERMISSION_DENIED', 'Only the mailbox owner or an Admin can do this.');
    }
    return row;
  }

  private async view(access: WorkspaceAccess, row: MailboxRow): Promise<Mailbox> {
    const configs = await this.configs(access, [row]);
    return toMailbox(
      row,
      configs.get(row.providerConnectionId ?? '') ?? null,
      this.canManage(access, row),
      new Date(),
    );
  }

  private configs(
    access: WorkspaceAccess,
    rows: Pick<MailboxRow, 'providerConnectionId'>[],
  ): Promise<Map<string, MailboxServerConfig | null>> {
    const ids = rows.map((r) => r.providerConnectionId).filter((id): id is string => !!id);
    return this.credentials.describe(access.db, access.workspaceId, ids);
  }

  private ref(access: WorkspaceAccess, meta: RequestMeta) {
    return {
      workspaceId: access.workspaceId,
      actorUserId: access.userId,
      requestId: meta.requestId ?? 'api',
    };
  }
}
