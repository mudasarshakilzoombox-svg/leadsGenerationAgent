import { describe, expect, it } from 'vitest';
import { classifyInbound, parseOooReturnDate } from '../domain/index.js';
import { buildFakeInbound, FAKE_INBOUND_KINDS } from './fake-inbound.js';
import { MAX_BODY_CHARS, sanitizeInboundHtml, TRUNCATED_NOTE } from './html-sanitizer.js';
import { parseInbound } from './inbound-parser.js';

const ORIGINAL = {
  rfcMessageId: '<0193f1c2-7a1b-7c3d-8e4f-123456789abc.abcdefghijklmnop@seller.example>',
  subject: 'Quick question',
  recipientEmail: 'pat@acme.example',
  mailboxEmail: 'sam@seller.example',
};
const NOW = new Date('2026-12-14T09:00:00Z');

const kindOf = async (raw: Buffer) => {
  const p = await parseInbound(raw);
  return classifyInbound({
    from: p.from,
    subject: p.subject,
    headers: p.headers,
    deliveryReport: p.deliveryReport,
    text: p.text,
  });
};

describe('parseInbound + classifyInbound on the fake answers', () => {
  it.each([
    ['reply', 'REPLY'],
    ['ooo', 'OUT_OF_OFFICE'],
    ['auto', 'AUTO_REPLY'],
    ['dsn-hard', 'BOUNCE'],
    ['dsn-soft', 'BOUNCE'],
    ['unsubscribe', 'UNSUBSCRIBE'],
  ] as const)('%s → %s', async (kind, expected) => {
    expect(FAKE_INBOUND_KINDS).toContain(kind);
    expect(await kindOf(buildFakeInbound(kind, ORIGINAL, NOW))).toBe(expected);
  });

  it('a reply carries the thread headers', async () => {
    const p = await parseInbound(buildFakeInbound('reply', ORIGINAL, NOW));
    expect(p.inReplyTo).toBe(ORIGINAL.rfcMessageId);
    expect(p.references).toContain(ORIGINAL.rfcMessageId);
    expect(p.from).toBe('pat@acme.example');
    expect(p.synthesizedMessageId).toBe(false);
    expect(p.text).toContain('This sounds interesting');
    expect(p.html).toContain('https://images.example/logo.gif');
  });

  it('a DSN names the recipient, the status and our original Message-ID', async () => {
    const hard = await parseInbound(buildFakeInbound('dsn-hard', ORIGINAL, NOW));
    expect(hard.deliveryReport).toBe(true);
    expect(hard.dsn?.recipients).toEqual([
      { recipient: 'pat@acme.example', action: 'failed', status: '5.1.1' },
    ]);
    expect(hard.dsn?.originalMessageIds).toContain(ORIGINAL.rfcMessageId);
    const soft = await parseInbound(buildFakeInbound('dsn-soft', ORIGINAL, NOW));
    expect(soft.dsn?.recipients[0]?.status).toBe('4.2.2');
  });

  it('the out-of-office notice states a return date', async () => {
    const p = await parseInbound(buildFakeInbound('ooo', ORIGINAL, NOW, { oooDays: 5 }));
    // "until 19 December 2026" → back on the 20th.
    expect(parseOooReturnDate(`${p.subject}\n${p.text}`, NOW)?.toISOString()).toBe(
      '2026-12-20T00:00:00.000Z',
    );
  });

  it('a message without a Message-ID gets a stable synthetic one', async () => {
    const raw = Buffer.from('From: pat@acme.example\r\nSubject: hi\r\n\r\nHello\r\n');
    const a = await parseInbound(raw);
    const b = await parseInbound(raw);
    expect(a.synthesizedMessageId).toBe(true);
    expect(a.rfcMessageId).toMatch(/^<[0-9a-f]{40,64}@lga\.invalid>$/);
    expect(b.rfcMessageId).toBe(a.rfcMessageId);
  });

  it('keeps attachment metadata only', async () => {
    const raw = Buffer.from(
      [
        'From: pat@acme.example',
        'Subject: deck',
        'Message-ID: <a1@acme.example>',
        'Content-Type: multipart/mixed; boundary="b"',
        '',
        '--b',
        'Content-Type: text/plain',
        '',
        'See attached.',
        '--b',
        'Content-Type: application/pdf; name="deck.pdf"',
        'Content-Disposition: attachment; filename="deck.pdf"',
        'Content-Transfer-Encoding: base64',
        '',
        Buffer.from('%PDF-1.4 fake').toString('base64'),
        '--b--',
        '',
      ].join('\r\n'),
    );
    const p = await parseInbound(raw);
    expect(p.attachments).toEqual([
      { name: 'deck.pdf', contentType: 'application/pdf', size: expect.any(Number) as number },
    ]);
    expect(JSON.stringify(p)).not.toContain('PDF-1.4');
  });
});

describe('sanitizeInboundHtml (07 §7.4, TM-04)', () => {
  it.each([
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<svg><script>alert(1)</script></svg>',
    '<svg onload=alert(1)>',
    '<iframe src="https://evil.example"></iframe>',
    '<a href="javascript:alert(1)">x</a>',
    '<a href="data:text/html,<script>alert(1)</script>">x</a>',
    '<a href="JaVaScRiPt:alert(1)">x</a>',
    '<a href="//evil.example">x</a>',
    '<div style="background:url(javascript:alert(1))">x</div>',
    '<form action="https://evil.example"><input name=a></form>',
    '<math><mtext><table><mglyph><style><img src=x onerror=alert(1)>',
    '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
    '<object data="x"></object><embed src="x">',
    '<meta http-equiv="refresh" content="0;url=https://evil.example">',
    '<base href="https://evil.example/">',
    '<link rel=stylesheet href="https://evil.example/x.css">',
  ])('neutralises %s', (html) => {
    const out = sanitizeInboundHtml(html).toLowerCase();
    expect(out).not.toMatch(/<script|<iframe|<svg|<form|<object|<embed|<meta|<base|<link|<style/);
    expect(out).not.toMatch(/\son[a-z]+=/);
    expect(out).not.toContain('javascript:');
    expect(out).not.toMatch(/href="(data:|\/\/)/);
  });

  it('moves image sources out of reach and keeps safe links', () => {
    expect(sanitizeInboundHtml('<img src="https://t.example/p.gif" alt="logo">')).toBe(
      '<img data-lga-src="https://t.example/p.gif" alt="logo" />',
    );
    expect(sanitizeInboundHtml('<img src="http://t.example/p.gif">')).toBe('<img />');
    expect(sanitizeInboundHtml('<a href="https://acme.example" target="_blank">x</a>')).toBe(
      '<a href="https://acme.example" rel="noopener noreferrer nofollow">x</a>',
    );
    expect(sanitizeInboundHtml('<a href="mailto:pat@acme.example">mail</a>')).toContain(
      'href="mailto:pat@acme.example"',
    );
  });

  it('keeps four style properties only', () => {
    const out = sanitizeInboundHtml(
      '<p style="color: red; position: fixed; font-weight: bold; background-image: url(x)">x</p>',
    );
    expect(out).toContain('color:red');
    expect(out).toContain('font-weight:bold');
    expect(out).not.toContain('position');
    expect(out).not.toContain('url(');
  });

  it('cuts bodies above 512 KB with a note', () => {
    const out = sanitizeInboundHtml(`<p>${'a'.repeat(MAX_BODY_CHARS + 10)}</p>`);
    expect(out).toContain(TRUNCATED_NOTE);
    expect(out.length).toBeLessThan(MAX_BODY_CHARS + 200);
  });
});
