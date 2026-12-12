import { Inject, Injectable } from '@nestjs/common';
import {
  type InboxChanges,
  type InboxCursor,
  type MailboxAccount,
  type OutboundMime,
  type SentMime,
  type OAuthClient,
  type OAuthTokenSet,
  ProviderCaller,
  type ProviderCallContext,
  isProviderAvailable,
  providerDefinition,
} from '../../integrations/index.js';
import { type OAuthMailProvider, PROVIDER_KEY_OF } from '../domain/index.js';
import {
  MAILBOX_OAUTH_SETTINGS,
  type MailboxOAuthSettings,
  mailboxRedirectUri,
} from './mailbox-oauth-settings.js';

export interface OAuthCallContext {
  workspaceId: string;
  /** The mailbox's provider connection, for metering and connection health. */
  connectionId?: string | null;
  actorUserId?: string | null;
  /** What the call is about (`inbox_connection`, or the connecting user). */
  entityType?: string;
  entityId?: string;
  interactive?: boolean;
}

/**
 * Microsoft Graph and Gmail calls for mailboxes (ADR-0054), always through the provider wrapper
 * (AGENTS.md rule 8): rate limit, retries, circuit breaker, `provider_calls` metering. Fake mode
 * swaps the HTTP transport for fixtures, so the real adapter code runs in dev and CI.
 */
@Injectable()
export class OAuthMailboxClient {
  constructor(
    private readonly caller: ProviderCaller,
    @Inject(MAILBOX_OAUTH_SETTINGS) private readonly settings: MailboxOAuthSettings,
  ) {}

  /** Set up on this server: an app (client id and secret) and an adapter usable in this mode. */
  enabled(provider: OAuthMailProvider): boolean {
    const def = providerDefinition(PROVIDER_KEY_OF[provider]);
    return !!this.settings.apps[provider] && !!def && isProviderAvailable(def, this.settings.mode);
  }

  client(provider: OAuthMailProvider): OAuthClient {
    const app = this.settings.apps[provider];
    if (!app) throw new Error(`No ${provider} mailbox OAuth app is configured`);
    return { ...app, redirectUri: mailboxRedirectUri(this.settings.appOrigin, provider) };
  }

  async exchangeCode(
    ctx: OAuthCallContext,
    provider: OAuthMailProvider,
    grant: { code: string; codeVerifier: string },
  ): Promise<OAuthTokenSet> {
    const client = this.client(provider);
    const res = await this.caller.call(this.context(ctx, provider, grant.code), {
      name: 'oauth.code',
      run: (adapter, http) => adapter.mailboxOAuth!.exchangeCode(http, client, grant),
    });
    return res.value;
  }

  async refresh(
    ctx: OAuthCallContext,
    provider: OAuthMailProvider,
    refreshToken: string,
  ): Promise<OAuthTokenSet> {
    const client = this.client(provider);
    const res = await this.caller.call(this.context(ctx, provider, refreshToken), {
      name: 'oauth.refresh',
      run: (adapter, http) => adapter.mailboxOAuth!.refresh(http, client, refreshToken),
    });
    return res.value;
  }

  /** The connection test (MBX-01 AC1): who the token belongs to, and the inbox is readable. */
  async verify(
    ctx: OAuthCallContext,
    provider: OAuthMailProvider,
    accessToken: string,
  ): Promise<MailboxAccount> {
    const res = await this.caller.call(this.context(ctx, provider, accessToken), {
      name: 'mailbox.test',
      run: async (adapter, http) => {
        const account = await adapter.mailboxApi!.account(http);
        await adapter.mailboxApi!.checkInbox(http);
        return account;
      },
    });
    return res.value;
  }

  /**
   * Sends one raw message (ADR-0060). Exactly one attempt: the wrapper never repeats a send, and
   * the caller decides what a failure means (a timeout may have been delivered).
   */
  async sendMime(
    ctx: OAuthCallContext,
    provider: OAuthMailProvider,
    accessToken: string,
    message: OutboundMime,
  ): Promise<SentMime> {
    const res = await this.caller.call(this.context(ctx, provider, accessToken), {
      name: 'mailbox.send',
      maxAttempts: 1,
      run: (adapter, http) => adapter.mailboxApi!.sendMime!(http, message),
    });
    return res.value;
  }

  /** Whether the sent mail holds this Message-ID (crash recovery, ADR-0023). */
  async findSent(
    ctx: OAuthCallContext,
    provider: OAuthMailProvider,
    accessToken: string,
    rfcMessageId: string,
  ): Promise<boolean> {
    const res = await this.caller.call(this.context(ctx, provider, accessToken), {
      name: 'mailbox.find-sent',
      run: (adapter, http) => adapter.mailboxApi!.findSent!(http, rfcMessageId),
    });
    return res.value;
  }

  /** New inbox messages since the cursor (inbox sync, ADR-0063). Retried by the wrapper. */
  async inboxChanges(
    ctx: OAuthCallContext,
    provider: OAuthMailProvider,
    accessToken: string,
    cursor: InboxCursor | null,
    opts: { limit: number; resyncSince: Date; now: Date },
  ): Promise<InboxChanges> {
    const res = await this.caller.call(this.context(ctx, provider, accessToken), {
      name: 'mailbox.sync',
      run: (adapter, http) => adapter.mailboxApi!.inboxChanges!(http, cursor, opts),
    });
    return res.value;
  }

  /** One message's raw MIME (headers only when too large). */
  async rawMessage(
    ctx: OAuthCallContext,
    provider: OAuthMailProvider,
    accessToken: string,
    id: string,
  ): Promise<{ raw: Buffer; truncated: boolean }> {
    const res = await this.caller.call(this.context(ctx, provider, accessToken), {
      name: 'mailbox.read',
      run: (adapter, http) => adapter.mailboxApi!.rawMessage!(http, id),
    });
    return res.value;
  }

  /** Best effort: revokes a token at providers that support it (Google). Never throws. */
  async revoke(ctx: OAuthCallContext, provider: OAuthMailProvider, token: string): Promise<void> {
    // Microsoft has no per-app revocation for delegated tokens: the user removes the app in
    // their account (the disconnect dialog says so).
    if (provider !== 'GOOGLE') return;
    await this.caller
      .call(this.context(ctx, provider, token), {
        name: 'oauth.revoke',
        run: async (adapter, http) => {
          if (adapter.mailboxOAuth?.revoke) await adapter.mailboxOAuth.revoke(http, token);
        },
      })
      .catch(() => undefined);
  }

  private context(
    ctx: OAuthCallContext,
    provider: OAuthMailProvider,
    credential: string,
  ): ProviderCallContext {
    return {
      workspaceId: ctx.workspaceId,
      provider: PROVIDER_KEY_OF[provider],
      connectionId: ctx.connectionId ?? undefined,
      credential,
      actorUserId: ctx.actorUserId ?? null,
      entityType: ctx.entityType ?? 'inbox_connection',
      entityId: ctx.entityId ?? null,
      interactive: ctx.interactive ?? false,
    };
  }
}
