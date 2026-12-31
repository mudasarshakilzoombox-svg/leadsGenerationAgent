import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { APP_NAME } from '@lga/shared';
import { PrismaService } from '../../../database/prisma.service.js';
import { DomainError } from '../../../errors/domain-error.js';
import { RateLimiter } from '../../../platform/rate-limit/rate-limiter.js';
import { FieldCrypto } from '../../../security/field-crypto.js';
import { AuditService, type RequestMeta } from '../../audit/index.js';
import { NotificationDispatcher } from '../../notifications/index.js';
import {
  isMfaFresh,
  matchTotp,
  MFA_RULES,
  newRecoveryCodes,
  newTotpSecret,
  normalizeRecoveryCode,
  totpUri,
} from '../domain/totp.js';
import { PasswordHasher } from '../infrastructure/password-hasher.js';
import { type ActiveSession, SessionService } from './session.service.js';

const ATTEMPTS = {
  scope: 'auth:mfa:user',
  limit: MFA_RULES.maxAttempts,
  windowSeconds: MFA_RULES.lockSeconds,
} as const;
const FIELD = 'secret_encrypted';

export interface MfaStatus {
  enrolled: boolean;
  /** When this session last passed the check, if that still counts. */
  verifiedUntil: string | null;
  recoveryCodesLeft: number;
}
export interface MfaPassed {
  token: string;
  session: ActiveSession;
}

const wrongCode = () =>
  new DomainError('VALIDATION_FAILED', 'That code is not right. Try the newest one.', {
    errors: [
      {
        pointer: '/code',
        code: 'mfa_code_invalid',
        message: 'That code is not right. Try the newest one.',
      },
    ],
  });

/**
 * Two-step sign-in for Super Admins (SECURITY.md §3.1, 08-authentication §9, ADR-0071): an
 * authenticator app, ten single-use recovery codes, and a new session token each time the check
 * passes. Callers have already checked the role and the IP address (PlatformAdminGuard).
 */
@Injectable()
export class MfaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: FieldCrypto,
    private readonly hasher: PasswordHasher,
    private readonly sessions: SessionService,
    private readonly limiter: RateLimiter,
    private readonly audit: AuditService,
    private readonly notify: NotificationDispatcher,
  ) {}

  async status(session: ActiveSession): Promise<MfaStatus> {
    const factor = await this.confirmed(session.userId);
    const at = session.mfaVerifiedAt;
    return {
      enrolled: factor !== null,
      verifiedUntil:
        at && isMfaFresh(at, new Date())
          ? new Date(at.getTime() + MFA_RULES.freshSeconds * 1000).toISOString()
          : null,
      recoveryCodesLeft: factor ? hashesOf(factor.recoveryCodesHashed).length : 0,
    };
  }

  /**
   * Starts setup and returns the secret once. A second start replaces an unfinished one. Replacing
   * a working authenticator needs a check that still counts: a password alone must not do it.
   */
  async begin(session: ActiveSession): Promise<{ secret: string; uri: string }> {
    if ((await this.confirmed(session.userId)) && !isMfaFresh(session.mfaVerifiedAt, new Date()))
      throw new DomainError('MFA_REQUIRED', 'Enter a code from your authenticator app first.');
    const id = randomUUID();
    const secret = newTotpSecret();
    const secretEncrypted = this.crypto.encryptToBytes(secret, {
      workspaceId: null,
      rowId: id,
      field: FIELD,
    });
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mfa:${session.userId}`}, 0))`;
      await tx.mfaFactor.deleteMany({ where: { userId: session.userId, confirmedAt: null } });
      await tx.mfaFactor.create({
        data: {
          id,
          userId: session.userId,
          secretEncrypted,
          keyVersion: this.crypto.currentVersion,
        },
      });
    });
    return { secret, uri: totpUri(secret, session.user.email, APP_NAME) };
  }

  /** Finishes setup with the first code. The recovery codes are returned once, never again. */
  async confirm(
    session: ActiveSession,
    code: string,
    meta: RequestMeta,
  ): Promise<MfaPassed & { recoveryCodes: string[] }> {
    const { userId } = session;
    await this.attempt(userId);
    const pending = await this.prisma.mfaFactor.findFirst({ where: { userId, confirmedAt: null } });
    if (!pending) throw new DomainError('CONFLICT', 'Start the setup again.');
    const now = new Date();
    const step = matchTotp(this.open(pending), code, now, null);
    if (step === null) throw wrongCode();
    const { codes, hashes } = await this.recoveryCodes();
    const done = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mfa:${userId}`}, 0))`;
      await tx.mfaFactor.deleteMany({ where: { userId, confirmedAt: { not: null } } });
      const updated = await tx.mfaFactor.updateMany({
        where: { id: pending.id, confirmedAt: null },
        data: {
          confirmedAt: now,
          lastUsedAt: now,
          lastUsedStep: BigInt(step),
          recoveryCodesHashed: hashes,
        },
      });
      if (updated.count !== 1) throw new DomainError('CONFLICT', 'Start the setup again.');
      await this.audit.record(
        { action: 'admin.mfa_enabled', actorUserId: userId, targetType: 'user', targetId: userId },
        meta,
        tx,
      );
      return true;
    });
    if (done) await this.limiter.reset(ATTEMPTS.scope, userId);
    await this.notify.email(
      'auth.mfa_enabled',
      { type: 'user', id: userId },
      { requestId: meta.requestId },
    );
    return { ...(await this.sessions.rotateAfterMfa(session, meta)), recoveryCodes: codes };
  }

  /** A code from the app, or a recovery code. Also counts as "confirm it is you" (08 §7). */
  async verify(session: ActiveSession, input: string, meta: RequestMeta): Promise<MfaPassed> {
    const { userId } = session;
    await this.attempt(userId);
    const factor = await this.confirmed(userId);
    if (!factor) throw new DomainError('CONFLICT', 'Set up an authenticator app first.');
    const now = new Date();
    const last = factor.lastUsedStep === null ? null : Number(factor.lastUsedStep);
    const step = matchTotp(this.open(factor), input.replace(/\s/g, ''), now, last);
    let method: 'totp' | 'recovery_code' = 'totp';
    if (step !== null) {
      // Two requests with the same code: only one moves the step forward.
      const used = await this.prisma.mfaFactor.updateMany({
        where: {
          id: factor.id,
          OR: [{ lastUsedStep: null }, { lastUsedStep: { lt: BigInt(step) } }],
        },
        data: { lastUsedStep: BigInt(step), lastUsedAt: now },
      });
      if (used.count !== 1) throw wrongCode();
    } else {
      method = 'recovery_code';
      const code = normalizeRecoveryCode(input);
      if (!code || !(await this.useRecoveryCode(userId, code, now))) {
        await this.audit.record(
          { action: 'admin.mfa_failed', actorUserId: userId, targetType: 'user', targetId: userId },
          meta,
        );
        throw wrongCode();
      }
    }
    await this.limiter.reset(ATTEMPTS.scope, userId);
    await this.audit.record(
      {
        action: 'admin.mfa_verified',
        actorUserId: userId,
        targetType: 'user',
        targetId: userId,
        metadata: { method },
      },
      meta,
    );
    if (method === 'recovery_code')
      await this.notify.email(
        'auth.mfa_recovery_used',
        { type: 'user', id: userId },
        { requestId: meta.requestId },
      );
    return this.sessions.rotateAfterMfa(session, meta);
  }

  /** New recovery codes; the old ones stop working. The route needs a recent check. */
  async renewRecoveryCodes(session: ActiveSession, meta: RequestMeta): Promise<string[]> {
    const { userId } = session;
    const { codes, hashes } = await this.recoveryCodes();
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.mfaFactor.updateMany({
        where: { userId, confirmedAt: { not: null } },
        data: { recoveryCodesHashed: hashes },
      });
      if (updated.count !== 1)
        throw new DomainError('CONFLICT', 'Set up an authenticator app first.');
      await this.audit.record(
        {
          action: 'admin.mfa_codes_renewed',
          actorUserId: userId,
          targetType: 'user',
          targetId: userId,
        },
        meta,
        tx,
      );
    });
    return codes;
  }

  /** Lost phone and codes: an operator with SSH access (worker CLI `admin:mfa-reset`). */
  async reset(
    userId: string,
    meta: RequestMeta,
  ): Promise<{ removed: number; sessionsEnded: number }> {
    const removed = await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.mfaFactor.deleteMany({ where: { userId } });
      await this.audit.record(
        {
          action: 'admin.mfa_reset',
          actorType: 'SYSTEM',
          targetType: 'user',
          targetId: userId,
        },
        meta,
        tx,
      );
      return count;
    });
    const sessionsEnded = await this.sessions.revokeAll(userId);
    await this.limiter.reset(ATTEMPTS.scope, userId);
    await this.notify.email(
      'auth.mfa_reset',
      { type: 'user', id: userId },
      { requestId: meta.requestId },
    );
    return { removed, sessionsEnded };
  }

  // ---------------------------------------------------------------- internals

  /** Counted before the check, so parallel guesses cannot slip past the limit. */
  private async attempt(userId: string): Promise<void> {
    await this.limiter.consume(
      ATTEMPTS,
      userId,
      'Too many wrong codes. Wait 15 minutes, then try again.',
    );
  }

  private confirmed(userId: string) {
    return this.prisma.mfaFactor.findFirst({ where: { userId, confirmedAt: { not: null } } });
  }

  private open(factor: { id: string; secretEncrypted: Uint8Array }): string {
    return this.crypto.decryptFromBytes(factor.secretEncrypted, {
      workspaceId: null,
      rowId: factor.id,
      field: FIELD,
    });
  }

  private async recoveryCodes(): Promise<{ codes: string[]; hashes: string[] }> {
    const codes = newRecoveryCodes();
    const hashes: string[] = [];
    for (const code of codes) hashes.push(await this.hasher.hash(normalizeRecoveryCode(code)!));
    return { codes, hashes };
  }

  private async useRecoveryCode(userId: string, code: string, now: Date): Promise<boolean> {
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`mfa:${userId}`}, 0))`;
        const factor = await tx.mfaFactor.findFirst({
          where: { userId, confirmedAt: { not: null } },
          select: { id: true, recoveryCodesHashed: true },
        });
        const hashes = factor ? hashesOf(factor.recoveryCodesHashed) : [];
        for (const hash of hashes) {
          if (!(await this.hasher.verify(hash, code))) continue;
          await tx.mfaFactor.update({
            where: { id: factor!.id },
            data: { recoveryCodesHashed: hashes.filter((h) => h !== hash), lastUsedAt: now },
          });
          return true;
        }
        return false;
      },
      { timeout: 15_000 },
    );
  }
}

const hashesOf = (stored: unknown): string[] =>
  Array.isArray(stored) ? stored.filter((h): h is string => typeof h === 'string') : [];
