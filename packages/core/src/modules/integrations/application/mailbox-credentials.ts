import { Injectable } from '@nestjs/common';
import {
  MAILBOX_PROVIDER_KEYS,
  type MailboxPresetKey,
  type MailboxProviderKey,
  type MailServer,
} from '@lga/contracts';
import { PrismaService } from '../../../database/prisma.service.js';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { CredentialVault } from './credential-vault.js';

// Mailbox credentials (PRD MBX-01 to MBX-03, ADR-0053, ADR-0054): SMTP/IMAP passwords and OAuth
// tokens. They live in `provider_connections` (category MAILBOX), which this module owns; the
// mailboxes module stores and reads them only through this service. Secrets are sealed by the
// vault, so key rotation covers them.

export const SMTP_IMAP_PROVIDER = 'smtp_imap';

/** OAuth tokens of a mailbox (Microsoft Graph, Gmail). Plaintext stays in memory. */
export interface OpenedOAuthCredentials {
  provider: MailboxProviderKey;
  accessToken: string;
  refreshToken: string | null;
  /** When the access token expires (`provider_connections.token_expires_at`). */
  expiresAt: Date | null;
  scopes: string[];
  externalAccountId: string | null;
  status: 'ACTIVE' | 'ERROR' | 'EXPIRED' | 'REVOKED';
}

export interface OAuthCredentialInput {
  accessToken: string;
  refreshToken: string;
  expiresAt: Date;
  scopes: string[];
  externalAccountId: string;
  externalAccountEmail: string;
}

/** A mailbox connection whose access token expires soon (system context, all workspaces). */
export interface DueTokenRefresh {
  connectionId: string;
  workspaceId: string;
  tokenExpiresAt: Date;
}

const isOAuthProvider = (p: string): p is MailboxProviderKey =>
  (MAILBOX_PROVIDER_KEYS as readonly string[]).includes(p);

const sealedTokens = (accessToken: string, refreshToken: string) =>
  JSON.stringify({ v: 1, accessToken, refreshToken });

/** Non-secret connection settings, kept in `provider_connections.config`. */
export interface MailboxServerConfig {
  preset: MailboxPresetKey;
  smtp: MailServer;
  imap: MailServer;
  username: string;
}

export interface OpenedMailboxCredentials {
  config: MailboxServerConfig;
  password: string;
}

type Client = Pick<TenantTx, 'providerConnection'>;

const sealedJson = (password: string) => JSON.stringify({ v: 1, password });

function parseConfig(value: unknown): MailboxServerConfig | null {
  if (!value || typeof value !== 'object') return null;
  const v = value as Partial<MailboxServerConfig>;
  if (!v.smtp || !v.imap || typeof v.username !== 'string' || !v.preset) return null;
  return { preset: v.preset, smtp: v.smtp, imap: v.imap, username: v.username };
}

/**
 * Create, open, replace and revoke SMTP/IMAP credentials. Callers pass their (tenant) client or
 * transaction, so the credential row commits with the mailbox row.
 */
@Injectable()
export class MailboxCredentials {
  constructor(
    private readonly vault: CredentialVault,
    private readonly prisma: PrismaService,
  ) {}

  async create(
    db: Client,
    input: {
      id: string;
      workspaceId: string;
      ownerUserId: string;
      config: MailboxServerConfig;
      password: string;
    },
  ): Promise<void> {
    const sealed = this.vault.seal(input.workspaceId, input.id, sealedJson(input.password));
    await db.providerConnection.create({
      data: {
        id: input.id,
        workspaceId: input.workspaceId,
        provider: SMTP_IMAP_PROVIDER,
        category: 'MAILBOX',
        ownerUserId: input.ownerUserId,
        status: 'ACTIVE',
        credentialsEncrypted: sealed.bytes,
        keyVersion: sealed.keyVersion,
        // No hint: unlike an API key, the end of a password is part of the secret (MBX-02 AC3).
        secretHint: null,
        lastTestedAt: new Date(),
        config: input.config as unknown as Prisma.InputJsonValue,
      },
    });
  }

  /** The stored settings and password, for a connection test. Plaintext stays in memory. */
  async open(
    db: Client,
    workspaceId: string,
    connectionId: string,
  ): Promise<OpenedMailboxCredentials | null> {
    const row = await db.providerConnection.findFirst({
      where: { id: connectionId, workspaceId, category: 'MAILBOX', revokedAt: null },
      select: { credentialsEncrypted: true, config: true },
    });
    const config = parseConfig(row?.config);
    if (!row?.credentialsEncrypted || !config) return null;
    const secret = JSON.parse(
      this.vault.open(workspaceId, connectionId, row.credentialsEncrypted),
    ) as {
      password?: unknown;
    };
    if (typeof secret.password !== 'string') return null;
    return { config, password: secret.password };
  }

  /** Non-secret settings, for responses. */
  async describe(
    db: Client,
    workspaceId: string,
    connectionIds: string[],
  ): Promise<Map<string, MailboxServerConfig | null>> {
    if (connectionIds.length === 0) return new Map();
    const rows = await db.providerConnection.findMany({
      where: { id: { in: connectionIds }, workspaceId, category: 'MAILBOX' },
      select: { id: true, config: true },
    });
    return new Map(rows.map((r) => [r.id, parseConfig(r.config)]));
  }

  /** Reconnect: new password (and optionally username), tested by the caller first. */
  async replace(
    db: Client,
    workspaceId: string,
    connectionId: string,
    config: MailboxServerConfig,
    password: string,
  ): Promise<void> {
    const sealed = this.vault.seal(workspaceId, connectionId, sealedJson(password));
    await db.providerConnection.updateMany({
      where: { id: connectionId, workspaceId, category: 'MAILBOX', revokedAt: null },
      data: {
        credentialsEncrypted: sealed.bytes,
        keyVersion: sealed.keyVersion,
        config: config as unknown as Prisma.InputJsonValue,
        status: 'ACTIVE',
        lastTestedAt: new Date(),
        lastErrorAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });
  }

  /** Records a test result on the connection (codes only; never the server's reply). */
  async recordTest(
    db: Client,
    workspaceId: string,
    connectionId: string,
    errorCode: string | null,
  ): Promise<void> {
    const now = new Date();
    await db.providerConnection.updateMany({
      where: { id: connectionId, workspaceId, category: 'MAILBOX', revokedAt: null },
      data: errorCode
        ? { lastTestedAt: now, lastErrorAt: now, lastErrorCode: errorCode, status: 'ERROR' }
        : { lastTestedAt: now, lastErrorCode: null, lastErrorMessage: null, status: 'ACTIVE' },
    });
  }

  /** Crypto-shred on disconnect: the ciphertext is deleted, the hint kept for the record. */
  async revoke(db: Client, workspaceId: string, connectionId: string): Promise<void> {
    await db.providerConnection.updateMany({
      where: { id: connectionId, workspaceId, category: 'MAILBOX', revokedAt: null },
      data: {
        credentialsEncrypted: null,
        keyVersion: null,
        status: 'REVOKED',
        revokedAt: new Date(),
      },
    });
  }
  // ------------------------------------------------------------------ OAuth mailboxes (ADR-0054)

  /** Stores the tokens of a newly connected OAuth mailbox (in the mailbox's transaction). */
  async createOAuth(
    db: Client,
    input: OAuthCredentialInput & {
      id: string;
      workspaceId: string;
      ownerUserId: string;
      provider: MailboxProviderKey;
    },
  ): Promise<void> {
    const sealed = this.vault.seal(
      input.workspaceId,
      input.id,
      sealedTokens(input.accessToken, input.refreshToken),
    );
    await db.providerConnection.create({
      data: {
        id: input.id,
        workspaceId: input.workspaceId,
        provider: input.provider,
        category: 'MAILBOX',
        ownerUserId: input.ownerUserId,
        status: 'ACTIVE',
        credentialsEncrypted: sealed.bytes,
        keyVersion: sealed.keyVersion,
        secretHint: null,
        scopes: input.scopes,
        externalAccountId: input.externalAccountId,
        externalAccountEmail: input.externalAccountEmail,
        tokenExpiresAt: input.expiresAt,
        lastTestedAt: new Date(),
      },
    });
  }

  /** The tokens of an OAuth mailbox, or null (revoked, not OAuth, unreadable). */
  async openOAuth(
    db: Client,
    workspaceId: string,
    connectionId: string,
  ): Promise<OpenedOAuthCredentials | null> {
    const row = await db.providerConnection.findFirst({
      where: { id: connectionId, workspaceId, category: 'MAILBOX', revokedAt: null },
      select: {
        provider: true,
        credentialsEncrypted: true,
        tokenExpiresAt: true,
        scopes: true,
        externalAccountId: true,
        status: true,
      },
    });
    if (!row?.credentialsEncrypted || !isOAuthProvider(row.provider)) return null;
    const secret = JSON.parse(
      this.vault.open(workspaceId, connectionId, row.credentialsEncrypted),
    ) as { accessToken?: unknown; refreshToken?: unknown };
    if (typeof secret.accessToken !== 'string') return null;
    return {
      provider: row.provider,
      accessToken: secret.accessToken,
      refreshToken: typeof secret.refreshToken === 'string' ? secret.refreshToken : null,
      expiresAt: row.tokenExpiresAt,
      scopes: row.scopes,
      externalAccountId: row.externalAccountId,
      status: row.status,
    };
  }

  /**
   * Stores refreshed tokens. With `expectedExpiresAt`, only if nobody refreshed in between
   * (optimistic guard on `token_expires_at`); returns whether this write won.
   */
  async storeRefreshed(
    db: Client,
    workspaceId: string,
    connectionId: string,
    tokens: { accessToken: string; refreshToken: string; expiresAt: Date; scopes?: string[] },
    expectedExpiresAt: Date | null,
  ): Promise<boolean> {
    const sealed = this.vault.seal(
      workspaceId,
      connectionId,
      sealedTokens(tokens.accessToken, tokens.refreshToken),
    );
    const updated = await db.providerConnection.updateMany({
      where: {
        id: connectionId,
        workspaceId,
        category: 'MAILBOX',
        revokedAt: null,
        tokenExpiresAt: expectedExpiresAt,
      },
      data: {
        credentialsEncrypted: sealed.bytes,
        keyVersion: sealed.keyVersion,
        tokenExpiresAt: tokens.expiresAt,
        ...(tokens.scopes?.length ? { scopes: tokens.scopes } : {}),
      },
    });
    return updated.count === 1;
  }

  /** Reconnect of an OAuth mailbox: new tokens for the same account, healthy again. */
  async replaceOAuth(
    db: Client,
    workspaceId: string,
    connectionId: string,
    input: OAuthCredentialInput,
  ): Promise<void> {
    const sealed = this.vault.seal(
      workspaceId,
      connectionId,
      sealedTokens(input.accessToken, input.refreshToken),
    );
    await db.providerConnection.updateMany({
      where: { id: connectionId, workspaceId, category: 'MAILBOX', revokedAt: null },
      data: {
        credentialsEncrypted: sealed.bytes,
        keyVersion: sealed.keyVersion,
        scopes: input.scopes,
        externalAccountEmail: input.externalAccountEmail,
        tokenExpiresAt: input.expiresAt,
        status: 'ACTIVE',
        lastTestedAt: new Date(),
        lastErrorAt: null,
        lastErrorCode: null,
        lastErrorMessage: null,
      },
    });
  }

  /** The refresh token was refused (`invalid_grant`): the connection needs a new consent. */
  async markExpired(
    db: Client,
    workspaceId: string,
    connectionId: string,
    errorCode: string,
  ): Promise<void> {
    const now = new Date();
    await db.providerConnection.updateMany({
      where: { id: connectionId, workspaceId, category: 'MAILBOX', revokedAt: null },
      data: { status: 'EXPIRED', lastErrorAt: now, lastErrorCode: errorCode },
    });
  }

  /** Member removal (PRD WS-04): the Owner takes over the mailbox credentials. */
  async reassign(
    db: Client,
    workspaceId: string,
    connectionIds: string[],
    ownerUserId: string,
  ): Promise<void> {
    if (connectionIds.length === 0) return;
    await db.providerConnection.updateMany({
      where: { id: { in: connectionIds }, workspaceId, category: 'MAILBOX' },
      data: { ownerUserId },
    });
  }

  /**
   * OAuth mailbox connections whose access token expires before `before` (system context, all
   * workspaces; the token refresh reconciler). Only active or erroring ones: EXPIRED needs consent.
   */
  async dueForRefresh(before: Date, limit: number): Promise<DueTokenRefresh[]> {
    const rows = await this.prisma.providerConnection.findMany({
      where: {
        category: 'MAILBOX',
        provider: { in: [...MAILBOX_PROVIDER_KEYS] },
        revokedAt: null,
        status: { in: ['ACTIVE', 'ERROR'] },
        tokenExpiresAt: { lt: before },
        workspace: { deletedAt: null },
      },
      select: { id: true, workspaceId: true, tokenExpiresAt: true },
      orderBy: { tokenExpiresAt: 'asc' },
      take: limit,
    });
    return rows.map((r) => ({
      connectionId: r.id,
      workspaceId: r.workspaceId,
      tokenExpiresAt: r.tokenExpiresAt!,
    }));
  }
}
