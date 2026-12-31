/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON; each assertion checks their shape. */
// Two-step sign-in of Super Admins (ADR-0071): setup with an authenticator app, a new session
// token each time, single-use codes, recovery codes, the lock after five wrong codes and the
// operator's reset.
import { MfaSetupSchema, MfaStatusSchema, RecoveryCodesSchema } from '@lga/contracts';
import { base32Decode, MfaService, totpCode, totpStep } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

const IP = '198.18.251.1';
let h: Harness;

beforeAll(async () => {
  h = await Harness.create({ ADMIN_IP_ALLOWLIST: '198.18.251.0/24' });
});
afterAll(async () => h?.close());

/** A Super Admin on an allowed address who has not passed the two-step check. */
async function fresh(label: string): Promise<TestUser> {
  const user = await h.superAdmin(label, IP);
  await h.passMfa(user, null);
  return user;
}
const code = (secret: string, step = 0) =>
  totpCode(base32Decode(secret), totpStep(new Date()) + step);

/** Sets the app up; `steps` later codes can still be used by the test. */
async function enrolled(label: string) {
  const user = await fresh(label);
  const setup = MfaSetupSchema.parse((await user.client.post('/admin/mfa/setup')).body);
  const done = await user.client.post('/admin/mfa/confirm', { code: code(setup.secret, -1) });
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return {
    user,
    secret: setup.secret,
    recovery: RecoveryCodesSchema.parse(done.body).recoveryCodes,
  };
}

describe('setup', () => {
  it('leads from no factor to a working check, and seals the secret', async () => {
    const user = await fresh('mfa-setup');
    const before = await user.client.get('/admin/kill-switches');
    expect([before.status, before.body.code]).toEqual([403, 'MFA_REQUIRED']);
    expect(MfaStatusSchema.parse((await user.client.get('/admin/mfa')).body)).toEqual({
      enrolled: false,
      verifiedUntil: null,
      recoveryCodesLeft: 0,
    });

    const started = await user.client.post('/admin/mfa/setup');
    expect(started.headers['cache-control']).toBe('no-store');
    const { secret, uri } = MfaSetupSchema.parse(started.body);
    expect(uri).toContain(`secret=${secret}`);
    const stored = await h.prisma.mfaFactor.findFirstOrThrow({ where: { userId: user.id } });
    expect(Buffer.from(stored.secretEncrypted).toString('latin1')).not.toContain(secret);

    const wrong = await user.client.post('/admin/mfa/confirm', { code: '000000' });
    expect(wrong.status).toBe(400);
    const old = user.client.cookie;
    const done = await user.client.post('/admin/mfa/confirm', { code: code(secret) });
    const { recoveryCodes } = RecoveryCodesSchema.parse(done.body);
    expect(new Set(recoveryCodes).size).toBe(10);
    expect(user.client.cookie).not.toBe(old);
    expect((await user.client.get('/admin/kill-switches')).status).toBe(200);
    expect(await h.lastEmail(user.email, 'auth.mfa_enabled')).toBeDefined();

    // The old token stopped working at once.
    const stale = h.client();
    stale.cookie = old;
    expect((await stale.get('/auth/me')).status).toBe(401);
    const row = await h.prisma.mfaFactor.findFirstOrThrow({ where: { userId: user.id } });
    for (const c of recoveryCodes) expect(JSON.stringify(row.recoveryCodesHashed)).not.toContain(c);
  });

  it('needs a recent password, and the current check to replace a working app', async () => {
    const { user } = await enrolled('mfa-replace');
    await h.prisma.session.updateMany({
      where: { userId: user.id },
      data: { reauthenticatedAt: new Date(Date.now() - 3_600_000) },
    });
    await h.flushSessionCache();
    expect((await user.client.post('/admin/mfa/setup')).body.code).toBe('REAUTH_REQUIRED');
    // A thief with the password but not the phone cannot register their own app.
    await h.passMfa(user, null);
    expect((await user.client.post('/admin/mfa/setup')).body.code).toBe('MFA_REQUIRED');
  });

  it('is a 404 for everyone else', async () => {
    const normal = await h.verifiedUser('mfa-normal');
    Object.assign(normal.client, { ip: IP });
    const elsewhere = await fresh('mfa-elsewhere');
    Object.assign(elsewhere.client, { ip: '198.18.7.7' });
    for (const u of [normal, elsewhere]) {
      expect((await u.client.get('/admin/mfa')).status).toBe(404);
      expect((await u.client.post('/admin/mfa/setup')).status).toBe(404);
    }
  });
});

describe('the check', () => {
  it('takes a code once, and counts as a recent confirmation', async () => {
    const { user, secret } = await enrolled('mfa-once');
    await h.prisma.session.updateMany({
      where: { userId: user.id },
      data: { mfaVerifiedAt: null, reauthenticatedAt: new Date(0) },
    });
    await h.flushSessionCache();
    const now = code(secret);
    const passed = await user.client.post('/admin/mfa/verify', { code: now });
    expect(passed.status, JSON.stringify(passed.body)).toBe(200);
    expect(MfaStatusSchema.parse(passed.body).verifiedUntil).not.toBeNull();
    expect((await user.client.post('/admin/mfa/verify', { code: now })).status).toBe(400);
    // A write that wants a recent confirmation goes through without a password.
    const write = await user.client.post('/admin/kill-switches', {
      scope: 'AI_TASK',
      target: 'not.a.task',
      reason: 'Only checks the guard',
    });
    expect(write.body.code).not.toBe('REAUTH_REQUIRED');
  });

  it('two requests with the same code: one passes', async () => {
    const { user, secret } = await enrolled('mfa-race');
    const body = { code: code(secret) };
    const cookie = user.client.cookie;
    const other = h.client();
    Object.assign(other, { ip: IP, cookie });
    const results = await Promise.all([
      user.client.post('/admin/mfa/verify', body),
      other.post('/admin/mfa/verify', body),
    ]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it('takes each recovery code once and says so by email; new codes replace the old ones', async () => {
    const { user, recovery } = await enrolled('mfa-recovery');
    const typed = recovery[0]!.toLowerCase();
    const ok = await user.client.post('/admin/mfa/verify', { code: typed });
    expect(MfaStatusSchema.parse(ok.body).recoveryCodesLeft).toBe(9);
    expect(await h.lastEmail(user.email, 'auth.mfa_recovery_used')).toBeDefined();
    expect((await user.client.post('/admin/mfa/verify', { code: typed })).status).toBe(400);

    const renewed = await user.client.post('/admin/mfa/recovery-codes');
    expect(RecoveryCodesSchema.parse(renewed.body).recoveryCodes).toHaveLength(10);
    expect((await user.client.post('/admin/mfa/verify', { code: recovery[1]! })).status).toBe(400);
  });

  it('locks for 15 minutes after five wrong codes, even for the right one', async () => {
    const { user, secret } = await enrolled('mfa-lock');
    for (let i = 0; i < 5; i++)
      expect((await user.client.post('/admin/mfa/verify', { code: '000000' })).status).toBe(400);
    const locked = await user.client.post('/admin/mfa/verify', { code: code(secret) });
    expect([locked.status, locked.body.code]).toEqual([429, 'RATE_LIMITED']);
  });
});

describe('reset by an operator (admin:mfa-reset)', () => {
  it('removes the app, signs out everywhere, tells the person and is audited', async () => {
    const { user } = await enrolled('mfa-reset');
    const result = await h.app.get(MfaService).reset(user.id, {});
    expect(result.removed).toBe(1);
    expect((await user.client.get('/auth/me')).status).toBe(401);
    expect(await h.prisma.mfaFactor.count({ where: { userId: user.id } })).toBe(0);
    expect(await h.lastEmail(user.email, 'auth.mfa_reset')).toBeDefined();
    const rows = await h.prisma.auditLog.findMany({
      where: { targetId: user.id, action: { startsWith: 'admin.mfa_' } },
    });
    expect(rows.map((r) => r.action)).toContain('admin.mfa_reset');
    expect(JSON.stringify(rows)).not.toContain(user.email);
  });
});
