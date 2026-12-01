import { Injectable } from '@nestjs/common';
import { InjectPinoLogger, PinoLogger } from 'nestjs-pino';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ReconcileResult, Reconciler } from '../../../platform/jobs/reconciler.js';
import { CredentialVault } from './credential-vault.js';

/** Metering rows are kept this long (ADR-0044, DATABASE_DESIGN §7). */
export const PROVIDER_CALL_RETENTION_DAYS = 90;
const PURGE_BATCH = 1_000;
const PURGE_MAX_BATCHES = 20;
const REENCRYPT_BATCH = 200;

/**
 * Key rotation for stored provider credentials (ADR-0021): after `APP_ENCRYPTION_ACTIVE_VERSION`
 * moves on, re-seals every live credential still on an older key version, a bounded batch per
 * sweep. Optimistic on `key_version`, so a concurrent rotate by the user wins. System context
 * (reason RECONCILER); logs ids and counts only.
 */
@Injectable()
export class ProviderCredentialReencryptReconciler implements Reconciler {
  readonly key = 'provider-credential-reencrypt';
  readonly description = 'Re-encrypt provider credentials stored under an old key version';

  constructor(
    private readonly prisma: PrismaService,
    private readonly vault: CredentialVault,
    @InjectPinoLogger(ProviderCredentialReencryptReconciler.name)
    private readonly logger: PinoLogger,
  ) {}

  async run(): Promise<ReconcileResult> {
    const active = this.vault.activeKeyVersion;
    const rows = await this.prisma.providerConnection.findMany({
      where: {
        revokedAt: null,
        credentialsEncrypted: { not: null },
        OR: [{ keyVersion: null }, { keyVersion: { not: active } }],
      },
      select: { id: true, workspaceId: true, keyVersion: true, credentialsEncrypted: true },
      take: REENCRYPT_BATCH,
      orderBy: { id: 'asc' },
    });
    let acted = 0;
    for (const row of rows) {
      if (!row.credentialsEncrypted) continue;
      try {
        const sealed = this.vault.reseal(row.workspaceId, row.id, row.credentialsEncrypted);
        const updated = await this.prisma.providerConnection.updateMany({
          where: { id: row.id, workspaceId: row.workspaceId, keyVersion: row.keyVersion },
          data: { credentialsEncrypted: sealed.bytes, keyVersion: sealed.keyVersion },
        });
        acted += updated.count;
      } catch (error) {
        // A row that cannot be decrypted (missing old key) needs an operator; never log the value.
        this.logger.error(
          {
            connectionId: row.id,
            workspaceId: row.workspaceId,
            keyVersion: row.keyVersion,
            err: error,
          },
          'provider.credential_reencrypt_failed',
        );
      }
    }
    return { examined: rows.length, acted };
  }
}

/** Deletes `provider_calls` older than 90 days, in bounded batches. */
@Injectable()
export class ProviderCallsPurgeReconciler implements Reconciler {
  readonly key = 'provider-calls-purge';
  readonly description = 'Delete provider call metering rows older than 90 days';

  constructor(private readonly prisma: PrismaService) {}

  async run(): Promise<ReconcileResult> {
    const cutoff = new Date(Date.now() - PROVIDER_CALL_RETENTION_DAYS * 24 * 60 * 60 * 1000);
    let acted = 0;
    for (let i = 0; i < PURGE_MAX_BATCHES; i++) {
      const count = await this.prisma.$executeRaw`
        DELETE FROM provider_calls
        WHERE id IN (SELECT id FROM provider_calls WHERE created_at < ${cutoff} LIMIT ${PURGE_BATCH})`;
      acted += count;
      if (count < PURGE_BATCH) break;
    }
    return { examined: acted, acted };
  }
}
