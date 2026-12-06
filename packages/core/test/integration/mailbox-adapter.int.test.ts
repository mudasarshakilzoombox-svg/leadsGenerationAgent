import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type MailHostPolicy,
  publicMailHostPolicy,
  type SmtpImapSettings,
  SmtpImapProvider,
} from '../../src/modules/mailboxes/index.js';

// SmtpImapProvider against real servers (ADR-0053, 07 §11): an in-process smtp-server for SMTP
// (implicit TLS and STARTTLS, auth accepted or refused) and GreenMail for IMAP
// (`pnpm infra:up`; the CI verify job runs it as a service). Test-only credentials.

const GREENMAIL = {
  host: process.env.GREENMAIL_HOST ?? '127.0.0.1',
  imap: Number(process.env.GREENMAIL_IMAP_PORT ?? 3143),
  imaps: Number(process.env.GREENMAIL_IMAPS_PORT ?? 3993),
  smtps: Number(process.env.GREENMAIL_SMTPS_PORT ?? 3465),
  user: 'mbx-test',
  pass: 'greenmail-pass',
};

/** Test servers live on loopback, which the production policy refuses (that is tested too). */
const loopback: MailHostPolicy = (host) =>
  Promise.resolve({ address: GREENMAIL.host, servername: host });

/** The local servers use self-signed certificates; only these tests accept them. */
const trustingProvider = new SmtpImapProvider({
  hostPolicy: loopback,
  timeoutMs: 10_000,
  unsafeTestTls: { rejectUnauthorized: false },
});
/** The production TLS settings: certificates are verified. */
const strictProvider = new SmtpImapProvider({ hostPolicy: loopback, timeoutMs: 10_000 });

const APP_PASSWORD_USER = 'needs-app-password';
const SMTP_ONLY_USER = 'smtp-only';
const servers: SMTPServer[] = [];
let smtpsPort = 0;
let starttlsPort = 0;

function startSmtp(secure: boolean): Promise<number> {
  const server = new SMTPServer({
    secure,
    authOptional: false,
    disabledCommands: [],
    logger: false,
    onAuth(auth, _session, callback) {
      if (auth.username === APP_PASSWORD_USER) {
        const err = Object.assign(new Error('Application-specific password required'), {
          responseCode: 534,
        });
        return callback(err);
      }
      if (
        auth.username === SMTP_ONLY_USER ||
        (auth.username === GREENMAIL.user && auth.password === GREENMAIL.pass)
      ) {
        return callback(null, { user: auth.username });
      }
      return callback(Object.assign(new Error('Invalid credentials'), { responseCode: 535 }));
    },
  });
  // A refused login emits an 'error' on some versions; the client sees the reply either way.
  server.on('error', () => undefined);
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.server.address() as AddressInfo).port));
  });
}

function settings(patch: Partial<SmtpImapSettings> = {}): SmtpImapSettings {
  return {
    smtp: { host: 'smtp.mail-test.example', port: smtpsPort, security: 'TLS' },
    imap: { host: 'imap.mail-test.example', port: GREENMAIL.imaps, security: 'TLS' },
    username: GREENMAIL.user,
    password: GREENMAIL.pass,
    ...patch,
  };
}

const ctx = (s: SmtpImapSettings) => ({ workspaceId: 'w', mailboxId: null, settings: s });

beforeAll(async () => {
  smtpsPort = await startSmtp(true);
  starttlsPort = await startSmtp(false);
});

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
});

describe('SmtpImapProvider (MBX-02)', () => {
  it('logs in to SMTP over TLS and IMAP over TLS and reads INBOX UIDNEXT', async () => {
    const result = await trustingProvider.verifyConnection(ctx(settings()));
    expect(result).toMatchObject({ ok: true });
    if (!result.ok) return;
    expect(result.imap.uidNext).toBeGreaterThan(0);
    expect(result.imap.uidValidity).not.toBe('');
  });

  it('logs in with SMTP STARTTLS', async () => {
    const result = await trustingProvider.verifyConnection(
      ctx(
        settings({
          smtp: { host: 'smtp.mail-test.example', port: starttlsPort, security: 'STARTTLS' },
        }),
      ),
    );
    expect(result.ok).toBe(true);
  });

  it('maps a wrong password to AUTH_FAILED on the server that refused it', async () => {
    const result = await trustingProvider.verifyConnection(
      ctx(settings({ password: 'wrong-password' })),
    );
    expect(result).toEqual({ ok: false, server: 'smtp', code: 'AUTH_FAILED' });

    // SMTP accepts this user; GreenMail does not know it, so only IMAP refuses.
    const imapOnly = await trustingProvider.verifyConnection(
      ctx(settings({ username: SMTP_ONLY_USER, password: 'wrong-password' })),
    );
    expect(imapOnly).toEqual({ ok: false, server: 'imap', code: 'AUTH_FAILED' });
  });

  it('maps the Gmail-style 534 reply to APP_PASSWORD_REQUIRED', async () => {
    const result = await trustingProvider.verifyConnection(
      ctx(settings({ username: APP_PASSWORD_USER })),
    );
    expect(result).toMatchObject({ ok: false, server: 'smtp', code: 'APP_PASSWORD_REQUIRED' });
  });

  it('rejects self-signed certificates with the production TLS settings', async () => {
    const result = await strictProvider.verifyConnection(ctx(settings()));
    expect(result).toMatchObject({ ok: false, code: 'TLS_ERROR' });
  });

  it('never falls back to plaintext: TLS on a plaintext port fails', async () => {
    const result = await trustingProvider.verifyConnection(
      ctx(
        settings({
          imap: { host: 'imap.mail-test.example', port: GREENMAIL.imap, security: 'TLS' },
        }),
      ),
    );
    expect(result).toMatchObject({ ok: false, server: 'imap' });
    if (!result.ok) expect(['TLS_ERROR', 'TIMEOUT', 'HOST_UNREACHABLE']).toContain(result.code);
  });

  it('maps a closed port to HOST_UNREACHABLE', async () => {
    const result = await trustingProvider.verifyConnection(
      ctx(settings({ smtp: { host: 'smtp.mail-test.example', port: 1, security: 'TLS' } })),
    );
    expect(result).toEqual({ ok: false, server: 'smtp', code: 'HOST_UNREACHABLE' });
  });

  it('refuses private and loopback hosts with the production host policy (TM-06)', async () => {
    const provider = new SmtpImapProvider({
      hostPolicy: publicMailHostPolicy(() =>
        Promise.resolve([{ address: '127.0.0.1', family: 4 }]),
      ),
      timeoutMs: 5_000,
    });
    const result = await provider.verifyConnection(ctx(settings()));
    expect(result).toEqual({ ok: false, server: 'smtp', code: 'HOST_NOT_ALLOWED' });

    const internal = new SmtpImapProvider({
      hostPolicy: publicMailHostPolicy(() => Promise.resolve([{ address: '10.0.0.5', family: 4 }])),
      timeoutMs: 5_000,
    });
    expect(await internal.verifyConnection(ctx(settings()))).toMatchObject({
      ok: false,
      code: 'HOST_NOT_ALLOWED',
    });
    const unresolvable = new SmtpImapProvider({
      hostPolicy: publicMailHostPolicy(() => Promise.reject(new Error('ENOTFOUND'))),
      timeoutMs: 5_000,
    });
    expect(await unresolvable.verifyConnection(ctx(settings()))).toMatchObject({
      ok: false,
      code: 'HOST_UNREACHABLE',
    });
  });

  it('stops at the deadline', async () => {
    // A server that accepts TCP but never greets.
    const { createServer } = await import('node:net');
    const silent = createServer(() => undefined);
    await new Promise<void>((r) => silent.listen(0, '127.0.0.1', () => r()));
    const port = (silent.address() as AddressInfo).port;
    const provider = new SmtpImapProvider({
      hostPolicy: loopback,
      timeoutMs: 1_500,
      unsafeTestTls: { rejectUnauthorized: false },
    });
    const started = Date.now();
    const result = await provider.verifyConnection(
      ctx(settings({ smtp: { host: 'smtp.mail-test.example', port, security: 'STARTTLS' } })),
    );
    expect(result).toMatchObject({ ok: false, server: 'smtp', code: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(5_000);
    silent.close();
  });
});
