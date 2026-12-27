import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  MAILBOX_LIMITS,
  MAILBOX_OAUTH_PROVIDER_LABELS,
  MAILBOX_OAUTH_PROVIDERS,
  type MailboxOAuthProvider,
  type MailboxOAuthProviders,
  type MailboxOAuthResult,
} from '@lga/contracts';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { ApiEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { uuidv7 } from '../../../database/uuidv7.js';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import { SignedTokens } from '../../../security/signed-token.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import {
  type WorkspaceAccess,
  WorkspaceAccessService,
} from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { limitLockKey, PlanLimitPolicy } from '../../billing/index.js';
import {
  type MailboxAccount,
  MailboxCredentials,
  mailboxAuthorizeUrl,
  type OAuthTokenSet,
  ProviderError,
} from '../../integrations/index.js';
import {
  addressDomain,
  missingScopes,
  newRampUp,
  normalizeMailboxAddress,
  OAUTH_PROVIDER_OF,
  type OAuthMailProvider,
  onGmailAllowlist,
  PROVIDER_KEY_OF,
  redirectErrorResult,
} from '../domain/index.js';
import { MailboxJobs } from '../infrastructure/mailbox-jobs.js';
import {
  MAILBOX_OAUTH_SETTINGS,
  type MailboxOAuthSettings,
  mailboxRedirectUri,
} from '../infrastructure/mailbox-oauth-settings.js';
import { OAuthMailboxClient } from '../infrastructure/oauth-mailbox.client.js';
import { MailboxStatusWriter } from './mailbox-status.js';

// Microsoft 365 / Outlook.com (Graph) and Gmail mailboxes through OAuth (PRD MBX-01, MBX-03;
// 07 §3.2, §3.3; ADR-0054). Authorization code + PKCE S256 + state, in a signed, HttpOnly,
// 10-minute cookie bound to the user and the session. Mailbox consent is separate from sign-in
// (08-authentication §4.3): other scopes, another cookie, another callback.

const STATE_PURPOSE = 'mailbox-oauth';
export const MAILBOX_OAUTH_STATE_TTL_SECONDS = 10 * 60;
const CONNECT_RULE = { scope: 'mailboxes:connect', limit: 10, windowSeconds: 60 };
const LIMIT_HINT = 'Disconnect a mailbox or upgrade your plan to connect another.';

/** The signed state cookie (short keys keep it under the signed-token size limit). */
interface StatePayload {
  /** Provider path name. */
  p: MailboxOAuthProvider;
  /** OAuth `state`. */
  s: string;
  /** PKCE code verifier. */
  v: string;
  /** Workspace. */
  w: string;
  /** User who started it. */
  u: string;
  /** Session binding: an HMAC of the session id. */
  h: string;
  /** Mailbox being reconnected, or null for a new one. */
  m: string | null;
}

export interface MailboxOAuthSession {
  id: string;
  userId: string;
  email: string;
  emailVerified: boolean;
}

export interface MailboxOAuthOutcome {
  /** Workspace slug for the redirect back, when the state was valid. */
  slug: string | null;
  result: MailboxOAuthResult;
  mailboxId: string | null;
}

/** A refusal before the provider is reached, as a result code for the redirect back. */
export function oauthRefusal(result: MailboxOAuthResult, detail: string): DomainError {
  return new DomainError('UNPROCESSABLE', detail, { extensions: { reason: result } });
}

/** The `?mailbox=` result carried by an error from `start`, or null for other errors. */
export function oauthRefusalResult(error: unknown): MailboxOAuthResult | null {
  if (!(error instanceof DomainError)) return null;
  const reason = error.extensions?.reason;
  if (typeof reason === 'string') return reason as MailboxOAuthResult;
  if (error.code === 'RATE_LIMITED') return 'RATE_LIMITED';
  if (error.code === 'PERMISSION_DENIED' || error.code === 'WORKSPACE_RESTRICTED') {
    return 'NOT_ALLOWED';
  }
  if (error.code === 'NOT_FOUND') return 'NOT_AVAILABLE';
  return null;
}

class Outcome extends Error {
  constructor(readonly result: MailboxOAuthResult) {
    super(result);
  }
}

@Injectable()
export class MailboxOAuthService {
  private readonly signer: SignedTokens;
  private readonly bindingKey: Buffer;

  constructor(
    private readonly prisma: PrismaService,
    private readonly workspaces: WorkspaceAccessService,
    private readonly client: OAuthMailboxClient,
    private readonly credentials: MailboxCredentials,
    private readonly limits: PlanLimitPolicy,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
    private readonly jobs: MailboxJobs,
    private readonly status: MailboxStatusWriter,
    @Inject(MAILBOX_OAUTH_SETTINGS) private readonly settings: MailboxOAuthSettings,
    @Inject(APP_CONFIG) env: ApiEnv,
    @InjectPinoLogger(MailboxOAuthService.name) private readonly logger: PinoLogger,
  ) {
    // Purpose-bound keys derived from SESSION_PEPPER, distinct from the sign-in cookie's.
    const key = createHmac('sha256', env.SESSION_PEPPER).update('lga-mailbox-oauth-v1').digest();
    this.signer = new SignedTokens(new Map([[1, key]]), 1);
    this.bindingKey = createHmac('sha256', env.SESSION_PEPPER)
      .update('lga-mailbox-oauth-session-v1')
      .digest();
  }

  /** Which sign-in buttons to show, and whether this user may use them (MBX-03 AC1). */
  providers(email: string): MailboxOAuthProviders {
    return {
      items: MAILBOX_OAUTH_PROVIDERS.map((p) => {
        const provider = OAUTH_PROVIDER_OF[p];
        const google = provider === 'GOOGLE';
        return {
          provider: p,
          label: MAILBOX_OAUTH_PROVIDER_LABELS[p],
          enabled: this.client.enabled(provider),
          allowed: !google || onGmailAllowlist(this.settings.gmailTestUsers, email),
          notice: google
            ? 'While Google sign-in is in testing, it must be reconnected every 7 days.'
            : null,
        };
      }),
    };
  }

  /** Begins consent: the provider URL and the signed state cookie value. */
  async start(
    access: WorkspaceAccess,
    path: MailboxOAuthProvider,
    opts: { mailboxId?: string | undefined },
    session: MailboxOAuthSession,
  ): Promise<{ url: string; stateCookie: string }> {
    const provider = OAUTH_PROVIDER_OF[path];
    if (!this.client.enabled(provider)) {
      throw oauthRefusal('NOT_AVAILABLE', 'This sign-in method is not available.');
    }
    this.assertMayConnect(access, session);
    if (provider === 'GOOGLE' && !onGmailAllowlist(this.settings.gmailTestUsers, session.email)) {
      throw oauthRefusal('GMAIL_NOT_ALLOWED', 'Gmail sign-in is limited to test users.');
    }
    await this.limiter.consume(
      CONNECT_RULE,
      access.userId,
      'Several connection attempts in the last minute. Wait a moment and try again.',
    );
    let loginHint: string | null = null;
    if (opts.mailboxId) {
      const row = await this.managedMailbox(access, opts.mailboxId, provider);
      loginHint = row.emailAddress;
    }
    const codeVerifier = randomBytes(32).toString('base64url');
    const state = randomBytes(16).toString('base64url');
    const payload: StatePayload = {
      p: path,
      s: state,
      v: codeVerifier,
      w: access.workspaceId,
      u: access.userId,
      h: this.binding(session.id),
      m: opts.mailboxId ?? null,
    };
    const stateCookie = this.signer.issue(
      STATE_PURPOSE,
      { ...payload },
      {
        ttlSeconds: MAILBOX_OAUTH_STATE_TTL_SECONDS,
      },
    );
    const app = this.client.client(provider);
    const params = {
      clientId: app.clientId,
      redirectUri: mailboxRedirectUri(this.settings.appOrigin, provider),
      state,
      codeChallenge: createHash('sha256').update(codeVerifier).digest('base64url'),
      loginHint,
    };
    const url =
      this.settings.mode === 'fake'
        ? this.fakeConsentUrl(path, params.state, params.loginHint)
        : mailboxAuthorizeUrl(PROVIDER_KEY_OF[provider], params);
    return { url: url.href, stateCookie };
  }

  /**
   * The provider redirected back. Never throws for user-facing failures: the outcome carries a
   * result code for `/{slug}/integrations?mailbox=<result>`.
   */
  async callback(
    path: MailboxOAuthProvider,
    query: URLSearchParams,
    stateCookie: string | undefined,
    session: MailboxOAuthSession,
    meta: RequestMeta,
  ): Promise<MailboxOAuthOutcome> {
    const state = stateCookie
      ? (this.signer.verify(STATE_PURPOSE, stateCookie) as StatePayload | null)
      : null;
    if (
      !state ||
      state.p !== path ||
      query.get('state') !== state.s ||
      state.u !== session.userId ||
      state.h !== this.binding(session.id)
    ) {
      return { slug: null, result: 'STATE_INVALID', mailboxId: null };
    }
    let access: WorkspaceAccess;
    try {
      access = await this.workspaces.forUser(session.userId, state.w);
    } catch {
      return { slug: null, result: 'NOT_ALLOWED', mailboxId: null };
    }
    const slug = await this.slugFor(access.workspaceId);
    const provider = OAUTH_PROVIDER_OF[path];
    try {
      if (!this.client.enabled(provider)) throw new Outcome('NOT_AVAILABLE');
      this.assertMayConnect(access, session, true);
      const error = query.get('error');
      if (error) throw new Outcome(redirectErrorResult(error, query.get('error_description')));
      const code = query.get('code');
      if (!code) throw new Outcome('OAUTH_FAILED');

      const ctx = {
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        entityType: 'user',
        entityId: access.userId,
        interactive: true,
      };
      const tokens = await this.call(() =>
        this.client.exchangeCode(ctx, provider, { code, codeVerifier: state.v }),
      );
      if (!tokens.refreshToken) throw new Outcome('OAUTH_FAILED');
      const refreshToken = tokens.refreshToken;
      // From here on, a refusal revokes what was granted (where the provider supports it).
      const refuse = async (result: MailboxOAuthResult): Promise<never> => {
        await this.client.revoke(ctx, provider, refreshToken);
        throw new Outcome(result);
      };
      if (missingScopes(provider, tokens.scopes).length > 0) await refuse('SCOPE_MISSING');
      let account: MailboxAccount;
      try {
        account = await this.client.verify(ctx, provider, tokens.accessToken);
      } catch (error) {
        if (error instanceof ProviderError) return await refuse('TEST_FAILED');
        throw error;
      }
      if (provider === 'GOOGLE' && !onGmailAllowlist(this.settings.gmailTestUsers, account.email)) {
        await refuse('GMAIL_NOT_ALLOWED');
      }
      const mailboxId = state.m
        ? await this.reconnect(access, state.m, provider, tokens, account, meta)
        : await this.connect(access, provider, tokens, account, meta);
      return { slug, result: state.m ? 'reconnected' : 'connected', mailboxId };
    } catch (error) {
      if (error instanceof Outcome) {
        this.logger.info(
          { workspaceId: access.workspaceId, provider, result: error.result },
          'mailbox.oauth_refused',
        );
        return { slug, result: error.result, mailboxId: null };
      }
      this.logger.error(
        { workspaceId: access.workspaceId, provider, err: error },
        'mailbox.oauth_failed',
      );
      return { slug, result: 'OAUTH_FAILED', mailboxId: null };
    }
  }

  // ------------------------------------------------------------------------------------------

  private async connect(
    access: WorkspaceAccess,
    provider: OAuthMailProvider,
    tokens: OAuthTokenSet,
    account: MailboxAccount,
    meta: RequestMeta,
  ): Promise<string> {
    const address = normalizeMailboxAddress(account.email);
    const existing = await access.db.inboxConnection.findFirst({
      where: { emailNormalized: address, deletedAt: null },
      select: { id: true },
    });
    if (existing) throw new Outcome('DUPLICATE');
    const limit = await this.limits.limitFor(access.workspaceId, 'mailboxes');
    if ((await this.used(access.db)) >= limit) throw new Outcome('QUOTA_EXCEEDED');

    const mailboxId = uuidv7();
    const connectionId = uuidv7();
    const now = new Date();
    const domain = addressDomain(address);
    let sendingDomainId: string;
    try {
      sendingDomainId = await access.db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${limitLockKey(access.workspaceId, 'mailboxes')}, 0))`;
        this.limits.assertWithin('mailboxes', await this.used(tx), limit, LIMIT_HINT);
        await this.credentials.createOAuth(tx, {
          id: connectionId,
          workspaceId: access.workspaceId,
          ownerUserId: access.userId,
          provider: PROVIDER_KEY_OF[provider],
          ...this.tokenInput(tokens, account),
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
            provider,
            emailAddress: address,
            emailNormalized: address,
            status: 'CONNECTED',
            dailyLimit: MAILBOX_LIMITS.defaultDaily,
            minIntervalSeconds: MAILBOX_LIMITS.defaultIntervalSeconds,
            rampUp: newRampUp(now) as unknown as Prisma.InputJsonValue,
            // Both APIs save a copy of sent mail themselves (07 §3.2, §3.3).
            smtpSavesSent: null,
            // Sync starts now, so old mail is never imported (07 §3.2, §3.3).
            syncCursor:
              provider === 'GOOGLE'
                ? { historyId: account.historyId }
                : { since: now.toISOString() },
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
              provider,
              sendingDomainId: sendingDomain.id,
              scopes: tokens.scopes.join(' '),
            },
          },
          meta,
          tx,
        );
        return sendingDomain.id;
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
        throw new Outcome('DUPLICATE');
      }
      if (error instanceof DomainError && error.code === 'QUOTA_EXCEEDED') {
        throw new Outcome('QUOTA_EXCEEDED');
      }
      throw error;
    }
    // MBX-04 AC2: the domain is checked on connect.
    await this.jobs.enqueueDnsCheck(
      {
        workspaceId: access.workspaceId,
        actorUserId: access.userId,
        requestId: meta.requestId ?? 'api',
      },
      sendingDomainId,
    );
    return mailboxId;
  }

  /** Reconnect: the same account consents again; its tokens replace the old ones. */
  private async reconnect(
    access: WorkspaceAccess,
    mailboxId: string,
    provider: OAuthMailProvider,
    tokens: OAuthTokenSet,
    account: MailboxAccount,
    meta: RequestMeta,
  ): Promise<string> {
    let row;
    try {
      row = await this.managedMailbox(access, mailboxId, provider);
    } catch (error) {
      throw new Outcome(oauthRefusalResult(error) ?? 'NOT_ALLOWED');
    }
    const connection = row.providerConnectionId
      ? await this.credentials.openOAuth(access.db, access.workspaceId, row.providerConnectionId)
      : null;
    const sameAccount =
      normalizeMailboxAddress(account.email) === row.emailNormalized &&
      (!connection?.externalAccountId || connection.externalAccountId === account.id);
    if (!sameAccount || !row.providerConnectionId) throw new Outcome('ACCOUNT_MISMATCH');
    const connectionId = row.providerConnectionId;

    const limit = await this.limits.limitFor(access.workspaceId, 'mailboxes');
    try {
      await access.db.$transaction(async (tx) => {
        if (row.status === 'DISCONNECTED') {
          // A disconnected mailbox does not count against the plan; reconnecting it does.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${limitLockKey(access.workspaceId, 'mailboxes')}, 0))`;
          this.limits.assertWithin('mailboxes', await this.used(tx), limit, LIMIT_HINT);
        }
        await this.credentials.replaceOAuth(
          tx,
          access.workspaceId,
          connectionId,
          this.tokenInput(tokens, account),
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
            metadata: { provider, scopes: tokens.scopes.join(' ') },
          },
          meta,
          tx,
        );
      });
    } catch (error) {
      if (error instanceof DomainError && error.code === 'QUOTA_EXCEEDED') {
        throw new Outcome('QUOTA_EXCEEDED');
      }
      throw error;
    }
    return row.id;
  }

  private tokenInput(tokens: OAuthTokenSet, account: MailboxAccount) {
    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken!,
      expiresAt: new Date(Date.now() + tokens.expiresInSeconds * 1000),
      scopes: tokens.scopes,
      externalAccountId: account.id,
      externalAccountEmail: normalizeMailboxAddress(account.email),
    };
  }

  /** Provider failures during the exchange are the user's "try again", never a 500. */
  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof ProviderError) {
        throw new Outcome(error.kind === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'OAUTH_FAILED');
      }
      throw error;
    }
  }

  /** `mailboxes.connect_own`, a writable workspace and (to start) a verified email. */
  private assertMayConnect(
    access: WorkspaceAccess,
    session: MailboxOAuthSession,
    asOutcome = false,
  ): void {
    const refuse = (result: MailboxOAuthResult, detail: string) =>
      asOutcome ? new Outcome(result) : oauthRefusal(result, detail);
    if (!access.can('mailboxes.connect_own')) {
      throw refuse('NOT_ALLOWED', 'Your role does not allow connecting mailboxes.');
    }
    if (access.workspace.status === 'READ_ONLY' || access.workspace.status === 'PENDING_DELETION') {
      throw refuse('NOT_ALLOWED', 'This workspace is read-only right now.');
    }
    if (!session.emailVerified) {
      throw refuse('NOT_ALLOWED', 'Verify your email address first.');
    }
  }

  /** A mailbox of this provider the user may manage (own, or any with `manage_all`). */
  private async managedMailbox(
    access: WorkspaceAccess,
    mailboxId: string,
    provider: OAuthMailProvider,
  ) {
    const row = await access.db.inboxConnection.findFirst({
      where: { id: mailboxId, workspaceId: access.workspaceId, deletedAt: null, provider },
      select: {
        id: true,
        workspaceId: true,
        ownerUserId: true,
        providerConnectionId: true,
        emailAddress: true,
        emailNormalized: true,
        status: true,
        statusReason: true,
        health: true,
      },
    });
    if (!row) throw oauthRefusal('MAILBOX_NOT_FOUND', 'Mailbox not found.');
    const may =
      access.can('mailboxes.manage_all') ||
      (access.can('mailboxes.connect_own') && row.ownerUserId === access.userId);
    if (!may) throw oauthRefusal('NOT_ALLOWED', 'Only the mailbox owner or an Admin can do this.');
    return row;
  }

  private used(db: Pick<TenantTx, 'inboxConnection'>): Promise<number> {
    return db.inboxConnection.count({
      where: { deletedAt: null, status: { not: 'DISCONNECTED' } },
    });
  }

  /** The workspace slug, for the redirect back into the app. */
  async slugFor(workspaceId: string): Promise<string | null> {
    const ws = await this.prisma.workspace.findFirst({
      where: { id: workspaceId, deletedAt: null },
      select: { slug: true },
    });
    return ws?.slug ?? null;
  }

  private binding(sessionId: string): string {
    return createHmac('sha256', this.bindingKey).update(sessionId).digest('base64url').slice(0, 22);
  }

  /** INTEGRATIONS_MODE=fake: our own stand-in consent page (the API serves it). */
  private fakeConsentUrl(path: MailboxOAuthProvider, state: string, loginHint: string | null): URL {
    const url = new URL(`/api/v1/mailboxes/oauth/fake/${path}`, this.settings.appOrigin);
    url.searchParams.set('state', state);
    if (loginHint) url.searchParams.set('login_hint', loginHint);
    return url;
  }
}
