import { Injectable } from '@nestjs/common';
import type { MailboxPresetKey, MailServer } from '@lga/contracts';
import type { Prisma } from '../../../generated/prisma/client.js';
import type { TenantTx } from '../../../tenancy/tenant-client.js';
import { CredentialVault } from './credential-vault.js';

// SMTP/IMAP mailbox credentials (PRD MBX-02 AC3, ADR-0053). They live in `provider_connections`
// (category MAILBOX), which this module owns; the mailboxes module stores and reads them only
// through this service. The password is sealed by the vault, so key rotation covers it.

export const SMTP_IMAP_PROVIDER = 'smtp_imap';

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
  constructor(private readonly vault: CredentialVault) {}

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
}
