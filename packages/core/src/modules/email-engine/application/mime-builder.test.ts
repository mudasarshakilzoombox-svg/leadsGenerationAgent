import { describe, expect, it } from 'vitest';
import {
  composeText,
  MimeBuilder,
  MimeHeaderError,
  type MimeInput,
  sanitizeDisplayName,
} from './mime-builder.js';

const footer = {
  senderName: 'Acme Ltd',
  addressLines: ['1 High Street', 'London EC1A 1AA', 'GB'],
  privacyNoticeUrl: 'https://acme.example/privacy',
  unsubscribeUrl: 'https://links.example/u/tok123',
};

const base: MimeInput = {
  rfcMessageId: '<019b.abc@acme.example>',
  from: { name: 'Ana Pérez', address: 'ana@acme.example' },
  to: 'lee@prospect.example',
  subject: 'Quick question about Ünïcode',
  bodyText: 'Hi Lee,\n\nA short note.\nSecond line.',
  signatureText: 'Ana\nAcme',
  footer,
  inReplyTo: null,
  references: [],
  lgaRef: 'opaqueRef',
  date: new Date('2026-12-10T10:00:00Z'),
};

async function build(over: Partial<MimeInput> = {}) {
  return (await new MimeBuilder().build({ ...base, ...over })).toString('utf8');
}

/** Unfolded header block. */
function headers(raw: string): string {
  return raw.split('\r\n\r\n')[0]!.replace(/\r\n[ \t]+/g, ' ');
}

describe('MimeBuilder (07 §4.2)', () => {
  it('sets the compliance and threading headers', async () => {
    const h = headers(await build());
    expect(h).toContain('Message-ID: <019b.abc@acme.example>');
    expect(h).toContain(
      'List-Unsubscribe: <https://links.example/u/tok123>, <mailto:ana@acme.example?subject=unsubscribe>',
    );
    expect(h).toContain('List-Unsubscribe-Post: List-Unsubscribe=One-Click');
    // Header names are case-insensitive; nodemailer normalises them to X-Lga-Ref.
    expect(h).toMatch(/^X-LGA-Ref: opaqueRef$/im);
    expect(h).toContain('To: lee@prospect.example');
    expect(h).toMatch(/Content-Type: multipart\/alternative/);
    expect(h).not.toContain('In-Reply-To');
  });

  it('encodes non-ASCII subjects and names (RFC 2047)', async () => {
    const h = headers(await build());
    expect(h).toMatch(/Subject: =\?UTF-8\?/);
    expect(h).toMatch(/From: =\?UTF-8\?.+\?= <ana@acme\.example>/);
  });

  it('adds In-Reply-To and References for a follow-up', async () => {
    const h = headers(
      await build({
        subject: 'Re: Hello',
        inReplyTo: '<first@acme.example>',
        references: ['<first@acme.example>', 'not-an-id'],
      }),
    );
    expect(h).toContain('In-Reply-To: <first@acme.example>');
    expect(h).toContain('References: <first@acme.example>');
    expect(h).not.toContain('not-an-id');
  });

  it('rejects header injection', async () => {
    await expect(build({ subject: 'Hi\r\nBcc: x@evil.example' })).rejects.toBeInstanceOf(
      MimeHeaderError,
    );
    await expect(build({ to: 'a@b.example\r\nBcc: x@evil.example' })).rejects.toBeInstanceOf(
      MimeHeaderError,
    );
    await expect(build({ to: 'a@b.example, c@d.example' })).rejects.toBeInstanceOf(MimeHeaderError);
    const h = headers(
      await build({ from: { name: 'Ana"\r\nBcc: <x@evil.example>', address: 'ana@acme.example' } }),
    );
    expect(h).not.toMatch(/^Bcc:/m);
  });

  it('puts the footer in both parts, after the signature', async () => {
    const raw = await build({ subject: 'Plain' });
    expect(raw).toContain('Why am I receiving this?');
    const text = composeText(base);
    expect(text.indexOf('Ana\nAcme')).toBeLessThan(text.indexOf('Acme Ltd'));
    expect(text).toContain('Unsubscribe: https://links.example/u/tok123');
    expect(text).toContain('1 High Street');
    expect(raw).toMatch(/text\/html/);
  });

  it('escapes HTML in the body', async () => {
    const raw = await build({ bodyText: '<script>alert(1)</script> & more' });
    const html = raw.slice(raw.indexOf('Content-Type: text/html'));
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });

  it('sanitises display names', () => {
    expect(sanitizeDisplayName('  "Ana" <ana@x>\r\n ')).toBe('Ana ana@x');
    expect(sanitizeDisplayName('x'.repeat(100))).toHaveLength(64);
    expect(sanitizeDisplayName('  ')).toBeNull();
    expect(sanitizeDisplayName(null)).toBeNull();
  });

  it('sends a one-to-one reply without footer or List-Unsubscribe, still threaded (INB-04)', async () => {
    const raw = await build({
      footer: null,
      inReplyTo: '<them-2@prospect.example>',
      references: ['<019b.first@acme.example>', '<them-2@prospect.example>'],
    });
    const h = headers(raw);
    expect(h).not.toMatch(/List-Unsubscribe/i);
    expect(h).toContain('In-Reply-To: <them-2@prospect.example>');
    expect(h).toContain('References: <019b.first@acme.example> <them-2@prospect.example>');
    expect(raw).not.toMatch(/unsubscribe|High Street/i);
    expect(composeText({ bodyText: 'Hi', signatureText: 'Ana', footer: null })).not.toContain('--');
  });
});
