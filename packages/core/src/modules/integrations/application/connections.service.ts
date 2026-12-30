import { Inject, Injectable } from '@nestjs/common';
import {
  type ConnectionTestOutcome,
  type ConnectionTestResult,
  type CreateConnectionRequest,
  CreateConnectionRequestSchema,
  type ProviderConnection,
  type RotateCredentialsRequest,
  RotateCredentialsRequestSchema,
} from '@lga/contracts';
import { APP_CONFIG } from '../../../config/config.module.js';
import type { BaseServerEnv } from '../../../config/env.js';
import { uuidv7 } from '../../../database/uuidv7.js';
import { DomainError } from '../../../errors/domain-error.js';
import { Prisma } from '../../../generated/prisma/client.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import type { WorkspaceAccess } from '../../../tenancy/workspace-access.service.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import type { ProviderFailureKind } from '../domain/index.js';
import type { CredentialCheck } from '../infrastructure/adapter.js';
import { ProviderError } from '../infrastructure/provider-error.js';
import {
  isProviderAvailable,
  type ByokProviderDefinition,
  type ProviderDefinition,
  byokProviderDefinition,
} from '../infrastructure/provider-registry.js';
import { type ConnectionRow, connectionSelect, toProviderConnection } from './connection-mapper.js';
import { CredentialVault } from './credential-vault.js';
import { DataProviderAccess } from './data-provider-access.js';
import { ProviderCaller, type ProviderOperation } from './provider-caller.js';

const notFound = () => new DomainError('NOT_FOUND', 'Connection not found.');

/** Test calls per connection per minute (each one is a real provider call on the customer's key). */
const TEST_RULE = { scope: 'integrations:test', limit: 10, windowSeconds: 60 };

/** A cheap, side-effect-free call that proves a key works. */
const TEST_OPERATION: ProviderOperation<CredentialCheck> = {
  name: 'account.test',
  run: (adapter, http) => adapter.testCredentials(http),
};

/**
 * BYOK connection lifecycle (PRD DISC-01, ADR-0044): add, test, rotate, revoke. Keys are
 * write-only: they are tested before they are stored, sealed by the vault, and never returned
 * (only the last 4 characters). Every create, rotate, test and revoke is audited with ids only.
 */
@Injectable()
export class ConnectionsService {
  constructor(
    private readonly caller: ProviderCaller,
    private readonly vault: CredentialVault,
    private readonly audit: AuditService,
    private readonly limiter: RateLimiter,
    private readonly dataAccess: DataProviderAccess,
    @Inject(APP_CONFIG) private readonly env: BaseServerEnv,
  ) {}

  /** PRD DISC-01 AC1: the key is tested on save and stored encrypted. */
  async create(
    access: WorkspaceAccess,
    input: CreateConnectionRequest,
    meta: RequestMeta,
  ): Promise<ProviderConnection> {
    const { provider, apiKey } = CreateConnectionRequestSchema.parse(input);
    const def = this.available(provider);
    const existing = await access.db.providerConnection.findFirst({
      where: { workspaceId: access.workspaceId, provider: def.key, revokedAt: null },
      select: { id: true },
    });
    if (existing) throw duplicate(def);

    const id = uuidv7();
    await this.checkNewKey(access, def, apiKey, id);
    const sealed = this.vault.seal(access.workspaceId, id, apiKey);
    try {
      return await access.db.$transaction(async (tx) => {
        const row = await tx.providerConnection.create({
          data: {
            id,
            workspaceId: access.workspaceId,
            provider: def.key,
            category: def.category,
            status: 'ACTIVE',
            credentialsEncrypted: sealed.bytes,
            keyVersion: sealed.keyVersion,
            secretHint: sealed.hint,
            lastTestedAt: new Date(),
            config: { mode: this.env.INTEGRATIONS_MODE },
          },
          select: connectionSelect,
        });
        await this.audit.record(
          {
            action: 'integration.connected',
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            targetType: 'provider_connection',
            targetId: id,
            metadata: { provider: def.key, category: def.category },
          },
          meta,
          tx,
        );
        return toProviderConnection(
          row,
          await this.dataAccess.defaultConnectionId(tx, access.workspaceId),
        );
      });
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
        throw duplicate(def);
      throw error;
    }
  }

  /** Runs the provider's credential test with the stored key and records the result. */
  async test(
    access: WorkspaceAccess,
    connectionId: string,
    meta: RequestMeta,
  ): Promise<ConnectionTestResult> {
    const current = await this.active(access, connectionId);
    const def = this.definitionOf(current.provider);
    await this.limiter.consume(
      TEST_RULE,
      connectionId,
      'This connection was tested several times in the last minute. Try again shortly.',
    );
    let check: CredentialCheck | null = null;
    let failure: ProviderError | null = null;
    try {
      check = (
        await this.caller.call(
          {
            workspaceId: access.workspaceId,
            provider: def.key,
            connectionId,
            actorUserId: access.userId,
            entityType: 'provider_connection',
            entityId: connectionId,
            interactive: true,
          },
          TEST_OPERATION,
        )
      ).value;
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      failure = error;
    }
    const outcome = testOutcome(failure?.kind ?? null);
    const now = new Date();
    const row = await access.db.$transaction(async (tx) => {
      await tx.providerConnection.updateMany({
        where: { id: connectionId, workspaceId: access.workspaceId, revokedAt: null },
        data:
          outcome === 'OK'
            ? {
                status: 'ACTIVE',
                lastTestedAt: now,
                lastErrorCode: null,
                lastErrorMessage: null,
                lastErrorAt: null,
              }
            : { lastTestedAt: now },
      });
      await this.audit.record(
        {
          action: 'integration.tested',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'provider_connection',
          targetId: connectionId,
          metadata: { provider: def.key, outcome },
        },
        meta,
        tx,
      );
      return tx.providerConnection.findFirstOrThrow({
        where: { id: connectionId, workspaceId: access.workspaceId },
        select: connectionSelect,
      });
    });
    return {
      ok: outcome === 'OK',
      outcome,
      message: testMessage(def, outcome, check, failure),
      connection: toProviderConnection(
        row,
        await this.dataAccess.defaultConnectionId(access.db, access.workspaceId),
      ),
    };
  }

  /** Replaces the key: the new one is tested first; on failure the old key stays. */
  async rotate(
    access: WorkspaceAccess,
    connectionId: string,
    input: RotateCredentialsRequest,
    meta: RequestMeta,
  ): Promise<ProviderConnection> {
    const { apiKey } = RotateCredentialsRequestSchema.parse(input);
    const current = await this.active(access, connectionId);
    const def = this.definitionOf(current.provider);
    await this.checkNewKey(access, def, apiKey, connectionId);
    const sealed = this.vault.seal(access.workspaceId, connectionId, apiKey);
    return access.db.$transaction(async (tx) => {
      const updated = await tx.providerConnection.updateMany({
        where: { id: connectionId, workspaceId: access.workspaceId, revokedAt: null },
        data: {
          credentialsEncrypted: sealed.bytes,
          keyVersion: sealed.keyVersion,
          secretHint: sealed.hint,
          status: 'ACTIVE',
          lastTestedAt: new Date(),
          lastErrorCode: null,
          lastErrorMessage: null,
          lastErrorAt: null,
        },
      });
      if (updated.count === 0) throw notFound();
      await this.audit.record(
        {
          action: 'integration.rotated',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'provider_connection',
          targetId: connectionId,
          metadata: { provider: def.key, keyVersion: sealed.keyVersion },
        },
        meta,
        tx,
      );
      const row = await tx.providerConnection.findFirstOrThrow({
        where: { id: connectionId, workspaceId: access.workspaceId },
        select: connectionSelect,
      });
      return toProviderConnection(
        row,
        await this.dataAccess.defaultConnectionId(tx, access.workspaceId),
      );
    });
  }

  /**
   * Makes a data-provider key the workspace's default (ADR-0056): discovery, Find email and
   * Enrich company use it from now on. One transaction clears the previous mark, so at most one
   * live data key is marked (partial unique index `provider_connections_one_default_data`).
   * Marking the current default again is a no-op.
   */
  async setDefault(
    access: WorkspaceAccess,
    connectionId: string,
    meta: RequestMeta,
  ): Promise<ProviderConnection> {
    const current = await this.active(access, connectionId);
    if (current.category !== 'DATA') {
      throw new DomainError('UNPROCESSABLE', 'Only a data provider key can be the default.', {
        extensions: { reason: 'NOT_A_DATA_PROVIDER' },
      });
    }
    const def = this.definitionOf(current.provider);
    return access.db.$transaction(async (tx) => {
      if (!current.isDefault) {
        await tx.providerConnection.updateMany({
          where: { workspaceId: access.workspaceId, category: 'DATA', isDefault: true },
          data: { isDefault: false },
        });
        const updated = await tx.providerConnection.updateMany({
          where: { id: connectionId, workspaceId: access.workspaceId, revokedAt: null },
          data: { isDefault: true },
        });
        if (updated.count === 0) throw notFound();
        await this.audit.record(
          {
            action: 'integration.default_set',
            workspaceId: access.workspaceId,
            actorUserId: access.userId,
            targetType: 'provider_connection',
            targetId: connectionId,
            metadata: { provider: def.key },
          },
          meta,
          tx,
        );
      }
      const row = await tx.providerConnection.findFirstOrThrow({
        where: { id: connectionId, workspaceId: access.workspaceId },
        select: connectionSelect,
      });
      return toProviderConnection(
        row,
        await this.dataAccess.defaultConnectionId(tx, access.workspaceId),
      );
    });
  }

  /**
   * Revokes the connection and destroys the stored key (crypto-shred): the ciphertext is
   * deleted, only the last-4 hint stays for history. Revoking again is a no-op.
   */
  async revoke(access: WorkspaceAccess, connectionId: string, meta: RequestMeta): Promise<void> {
    await access.db.$transaction(async (tx) => {
      const row = await tx.providerConnection.findFirst({
        where: { id: connectionId, workspaceId: access.workspaceId },
        select: { id: true, provider: true, revokedAt: true },
      });
      if (!row) throw notFound();
      if (row.revokedAt) return;
      await tx.providerConnection.updateMany({
        where: { id: connectionId, workspaceId: access.workspaceId, revokedAt: null },
        data: {
          status: 'REVOKED',
          revokedAt: new Date(),
          credentialsEncrypted: null,
          keyVersion: null,
        },
      });
      await this.audit.record(
        {
          action: 'integration.revoked',
          workspaceId: access.workspaceId,
          actorUserId: access.userId,
          targetType: 'provider_connection',
          targetId: connectionId,
          metadata: { provider: row.provider },
        },
        meta,
        tx,
      );
    });
  }

  /** Tests a key that is not stored yet; maps failures to user-facing errors on `/apiKey`. */
  private async checkNewKey(
    access: WorkspaceAccess,
    def: ProviderDefinition,
    apiKey: string,
    connectionId: string,
  ): Promise<CredentialCheck> {
    try {
      const result = await this.caller.call(
        {
          workspaceId: access.workspaceId,
          provider: def.key,
          credential: apiKey,
          actorUserId: access.userId,
          entityType: 'provider_connection',
          entityId: connectionId,
          interactive: true,
        },
        TEST_OPERATION,
      );
      return result.value;
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      throw keyRejected(def, error);
    }
  }

  private async active(access: WorkspaceAccess, connectionId: string): Promise<ConnectionRow> {
    const row = await access.db.providerConnection.findFirst({
      where: { id: connectionId, workspaceId: access.workspaceId, revokedAt: null },
      select: connectionSelect,
    });
    if (!row) throw notFound();
    return row;
  }

  private available(provider: string): ByokProviderDefinition {
    const def = byokProviderDefinition(provider);
    if (!def || !isProviderAvailable(def, this.env.INTEGRATIONS_MODE)) {
      throw new DomainError('UNPROCESSABLE', 'This provider cannot be connected yet.', {
        errors: [{ pointer: '/provider', code: 'unavailable', message: 'Not available yet.' }],
      });
    }
    return def;
  }

  private definitionOf(provider: string): ByokProviderDefinition {
    const def = byokProviderDefinition(provider);
    // Connections for providers without an adapter (e.g. mailboxes) are not managed here.
    if (!def) throw notFound();
    return def;
  }
}

function duplicate(def: ProviderDefinition): DomainError {
  return new DomainError(
    'CONFLICT',
    `A ${def.name} key is already connected. Replace or revoke it instead.`,
    { errors: [{ pointer: '/provider', code: 'duplicate', message: 'Already connected.' }] },
  );
}

/** Maps a failed test of a new key to the error the form shows. */
function keyRejected(def: ProviderDefinition, error: ProviderError): DomainError {
  switch (error.kind) {
    case 'AUTH':
      return new DomainError('UNPROCESSABLE', `${def.name} rejected this key.`, {
        errors: [
          {
            pointer: '/apiKey',
            code: 'rejected',
            message: error.providerMessage ?? `${def.name} rejected this key.`,
          },
        ],
        extensions: { provider: def.key },
      });
    case 'RATE_LIMITED':
      return new DomainError(
        'RATE_LIMITED',
        `${def.name} is rate-limiting this key. Try again in a minute.`,
        { extensions: { provider: def.key, retryAfterSeconds: error.retryAfterSeconds ?? 60 } },
      );
    case 'CIRCUIT_OPEN':
      return new DomainError(
        'SERVICE_UNAVAILABLE',
        `${def.name} is not responding right now. Try again in a minute.`,
        { extensions: { provider: def.key, retryAfterSeconds: error.retryAfterSeconds ?? 60 } },
      );
    default:
      return new DomainError(
        'PROVIDER_ERROR',
        `We couldn't check the key with ${def.name}. Nothing was saved; try again later.`,
        { extensions: { provider: def.key } },
      );
  }
}

function testOutcome(kind: ProviderFailureKind | null): ConnectionTestOutcome {
  switch (kind) {
    case null:
      return 'OK';
    case 'AUTH':
      return 'AUTH_FAILED';
    case 'RATE_LIMITED':
      return 'RATE_LIMITED';
    case 'UNAVAILABLE':
    case 'TIMEOUT':
    case 'CIRCUIT_OPEN':
      return 'UNAVAILABLE';
    default:
      return 'FAILED';
  }
}

function testMessage(
  def: ProviderDefinition,
  outcome: ConnectionTestOutcome,
  check: CredentialCheck | null,
  failure: ProviderError | null,
): string {
  switch (outcome) {
    case 'OK':
      return check?.plan
        ? `Connected to ${def.name} (${check.plan} plan).`
        : `Connected to ${def.name}.`;
    case 'AUTH_FAILED':
      return failure?.providerMessage ?? `${def.name} rejected this key.`;
    case 'RATE_LIMITED':
      return `${def.name} is rate-limiting this key. Try again in a minute.`;
    case 'UNAVAILABLE':
      return `We couldn't reach ${def.name}. Try again later.`;
    case 'FAILED':
      return `The test failed. Try again, or replace the key.`;
  }
}
