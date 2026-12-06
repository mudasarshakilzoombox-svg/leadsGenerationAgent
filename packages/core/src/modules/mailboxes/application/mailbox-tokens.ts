import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Inject, Injectable } from '@nestjs/common';
import type { MailboxErrorCode } from '@lga/contracts';
import type { Redis } from 'ioredis';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { PrismaService } from '../../../database/prisma.service.js';
import { valkeyKey } from '../../../queue/jobs.js';
import { REDIS } from '../../../redis/redis.module.js';
import { createTenantClient, type TenantTx } from '../../../tenancy/tenant-client.js';
import {
  type MailboxAccount,
  MailboxCredentials,
  type OpenedOAuthCredentials,
  ProviderError,
} from '../../integrations/index.js';
import {
  isOAuthMailProvider,
  needsRefresh,
  type OAuthMailProvider,
  oauthErrorCode,
  TOKEN_REFRESH_AHEAD_MS,
} from '../domain/index.js';
import { OAuthMailboxClient } from '../infrastructure/oauth-mailbox.client.js';
import { MailboxStatusWriter } from './mailbox-status.js';

type Client = Pick<TenantTx, 'providerConnection'>;

export interface OAuthMailboxRef {
  id: string;
  workspaceId: string;
  provider: string;
  providerConnectionId: string | null;
}

export type TokenResult =
  { ok: true; accessToken: string; refreshed: boolean } | { ok: false; code: MailboxErrorCode };

export type OAuthCheck =
  | { ok: true; account: MailboxAccount }
  | { ok: false; server: 'oauth' | 'api'; code: MailboxErrorCode };

export type TokenRefreshOutcome = 'refreshed' | 'skipped' | 'expired';

const LOCK_TTL_MS = 30_000;
const LOCK_WAIT_MS = 250;
const LOCK_WAIT_ROUNDS = 24;
const RELEASE =
  "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

const statusRowSelect = {
  id: true,
  workspaceId: true,
  ownerUserId: true,
  providerConnectionId: true,
  provider: true,
  status: true,
  statusReason: true,
  health: true,
} as const;

/**
 * OAuth tokens of Microsoft and Gmail mailboxes (MBX-01, ADR-0054). One refresh at a time per
 * connection (a Valkey lock), and the write is guarded on the expiry it read, so the api and the
 * worker never overwrite each other's newer token. A refused refresh token (`invalid_grant`)
 * marks the connection EXPIRED; the caller moves the mailbox to "Reconnect needed".
 */
@Injectable()
export class MailboxTokens {
  /** Replaceable in tests. */
  sleep: (ms: number) => Promise<void> = (ms) => delay(ms);

  constructor(
    private readonly prisma: PrismaService,
    private readonly credentials: MailboxCredentials,
    private readonly client: OAuthMailboxClient,
    private readonly status: MailboxStatusWriter,
    @Inject(REDIS) private readonly redis: Redis,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
    @InjectPinoLogger(MailboxTokens.name) private readonly logger: PinoLogger,
  ) {}

  /**
   * A usable access token. Refreshes when it expires within `aheadMs` (default: 2 minutes), or
   * when `stale` is the token the provider just refused.
   */
  async accessToken(
    db: Client,
    mailbox: OAuthMailboxRef,
    opts: {
      interactive: boolean;
      actorUserId: string | null;
      aheadMs?: number;
      stale?: string;
    },
  ): Promise<TokenResult> {
    if (!isOAuthMailProvider(mailbox.provider) || !mailbox.providerConnectionId) {
      return { ok: false, code: 'AUTH_FAILED' };
    }
    const provider = mailbox.provider;
    const connectionId = mailbox.providerConnectionId;
    const now = Date.now();
    const due = (o: OpenedOAuthCredentials) =>
      opts.stale !== undefined
        ? o.accessToken === opts.stale
        : opts.aheadMs !== undefined
          ? !o.expiresAt || o.expiresAt.getTime() - now <= opts.aheadMs
          : needsRefresh(o.expiresAt, new Date(now));

    let opened = await this.credentials.openOAuth(db, mailbox.workspaceId, connectionId);
    if (!opened || opened.status === 'EXPIRED') return { ok: false, code: 'AUTH_FAILED' };
    if (!due(opened)) return { ok: true, accessToken: opened.accessToken, refreshed: false };

    const lock = valkeyKey(this.env, 'lock', 'mbx-token', connectionId);
    const holder = randomUUID();
    let acquired = false;
    for (let round = 0; round < LOCK_WAIT_ROUNDS; round++) {
      acquired = (await this.redis.set(lock, holder, 'PX', LOCK_TTL_MS, 'NX')) === 'OK';
      if (acquired) break;
      // Someone else is refreshing: their token is as good as ours.
      await this.sleep(LOCK_WAIT_MS);
      opened = await this.credentials.openOAuth(db, mailbox.workspaceId, connectionId);
      if (!opened || opened.status === 'EXPIRED') return { ok: false, code: 'AUTH_FAILED' };
      if (!due(opened)) return { ok: true, accessToken: opened.accessToken, refreshed: false };
    }
    if (!acquired) return { ok: false, code: 'TIMEOUT' };

    try {
      const current = await this.credentials.openOAuth(db, mailbox.workspaceId, connectionId);
      if (!current || current.status === 'EXPIRED') return { ok: false, code: 'AUTH_FAILED' };
      if (!due(current)) return { ok: true, accessToken: current.accessToken, refreshed: false };
      if (!current.refreshToken) {
        await this.credentials.markExpired(
          db,
          mailbox.workspaceId,
          connectionId,
          'NO_REFRESH_TOKEN',
        );
        return { ok: false, code: 'AUTH_FAILED' };
      }
      const tokens = await this.client.refresh(
        {
          workspaceId: mailbox.workspaceId,
          connectionId,
          actorUserId: opts.actorUserId,
          entityId: mailbox.id,
          interactive: opts.interactive,
        },
        provider,
        current.refreshToken,
      );
      const won = await this.credentials.storeRefreshed(
        db,
        mailbox.workspaceId,
        connectionId,
        {
          accessToken: tokens.accessToken,
          // Google keeps the refresh token; Microsoft rotates it.
          refreshToken: tokens.refreshToken ?? current.refreshToken,
          expiresAt: new Date(Date.now() + tokens.expiresInSeconds * 1000),
          scopes: tokens.scopes,
        },
        current.expiresAt,
      );
      if (!won) {
        const latest = await this.credentials.openOAuth(db, mailbox.workspaceId, connectionId);
        if (!latest) return { ok: false, code: 'AUTH_FAILED' };
        return { ok: true, accessToken: latest.accessToken, refreshed: false };
      }
      this.logger.info(
        { workspaceId: mailbox.workspaceId, mailboxId: mailbox.id, connectionId },
        'mailbox.token_refreshed',
      );
      return { ok: true, accessToken: tokens.accessToken, refreshed: true };
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      if (error.kind === 'AUTH') {
        await this.credentials.markExpired(
          db,
          mailbox.workspaceId,
          connectionId,
          'PROVIDER_INVALID_GRANT',
        );
        this.logger.warn(
          { workspaceId: mailbox.workspaceId, mailboxId: mailbox.id, connectionId },
          'mailbox.token_refresh_refused',
        );
        return { ok: false, code: 'AUTH_FAILED' };
      }
      if (error.kind === 'BAD_REQUEST') {
        // `invalid_client`: our app secret is wrong or expired. Never the customer's fault.
        this.logger.error(
          { workspaceId: mailbox.workspaceId, provider, connectionId },
          'mailbox.oauth_client_rejected',
        );
      }
      return { ok: false, code: oauthErrorCode(error.kind) };
    } finally {
      await this.redis.eval(RELEASE, 1, lock, holder).catch(() => undefined);
    }
  }

  /**
   * The connection test for an OAuth mailbox (MBX-01 AC1, MBX-06): a fresh token, then the
   * account and the inbox. A refused access token gets one forced refresh before it counts.
   */
  async check(
    db: Client,
    mailbox: OAuthMailboxRef,
    opts: { interactive: boolean; actorUserId: string | null },
  ): Promise<OAuthCheck> {
    const provider = mailbox.provider as OAuthMailProvider;
    let token = await this.accessToken(db, mailbox, opts);
    for (let attempt = 0; ; attempt++) {
      if (!token.ok) return { ok: false, server: 'oauth', code: token.code };
      try {
        const account = await this.client.verify(
          {
            workspaceId: mailbox.workspaceId,
            connectionId: mailbox.providerConnectionId,
            actorUserId: opts.actorUserId,
            entityId: mailbox.id,
            interactive: opts.interactive,
          },
          provider,
          token.accessToken,
        );
        return { ok: true, account };
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        if (error.kind === 'AUTH' && attempt === 0 && !token.refreshed) {
          token = await this.accessToken(db, mailbox, { ...opts, stale: token.accessToken });
          continue;
        }
        return { ok: false, server: 'api', code: oauthErrorCode(error.kind) };
      }
    }
  }

  /**
   * `mailbox.token-refresh` (worker): refresh ahead of expiry. A refused refresh token turns the
   * mailbox "Reconnect needed" and emails the mailbox owner and the workspace Owner (MBX-01
   * AC2). Transient failures throw, so the job retries with backoff.
   */
  async refreshJob(workspaceId: string, mailboxId: string): Promise<TokenRefreshOutcome> {
    const row = await this.prisma.inboxConnection.findFirst({
      where: { id: mailboxId, workspaceId, deletedAt: null },
      select: statusRowSelect,
    });
    if (!row || !isOAuthMailProvider(row.provider) || !row.providerConnectionId) return 'skipped';
    if (row.status === 'DISCONNECTED') return 'skipped';
    const db = createTenantClient(this.prisma, workspaceId);
    const result = await this.accessToken(db, row, {
      interactive: false,
      actorUserId: null,
      aheadMs: TOKEN_REFRESH_AHEAD_MS,
    });
    if (result.ok) return result.refreshed ? 'refreshed' : 'skipped';
    if (result.code !== 'AUTH_FAILED') {
      throw new Error(`Mailbox token refresh failed: ${result.code}`);
    }
    const notify = await db.$transaction(async (tx) => {
      const applied = await this.status.apply(
        tx,
        row,
        { type: 'AUTH_FAILED' },
        {
          actorUserId: null,
          health: { checkedAt: new Date().toISOString(), lastErrorCode: 'AUTH_FAILED' },
        },
      );
      return applied.notify;
    });
    await this.status.notify(workspaceId, mailboxId, notify);
    return 'expired';
  }
}
