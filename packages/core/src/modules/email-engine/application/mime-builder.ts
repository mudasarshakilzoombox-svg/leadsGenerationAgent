import { Injectable } from '@nestjs/common';
import MailComposer from 'nodemailer/lib/mail-composer';

// MimeBuilder (07 §4.2, SND-02, SND-03, ADR-0060): one RFC 5322 message per send, plain text
// first plus a minimal HTML part (paragraphs and links only: no images, no tracking), the footer
// appended by the builder (never by AI), List-Unsubscribe with one-click (RFC 8058) and the
// threading headers. Composing opens no socket; the mailbox adapters submit the bytes.

export interface MimeFooter {
  /** The workspace's legal name (or its name). */
  senderName: string;
  /** Postal address lines of the workspace (the physical address, CAN-SPAM). */
  addressLines: string[];
  privacyNoticeUrl: string;
  unsubscribeUrl: string;
}

export interface MimeInput {
  /** With angle brackets, from `outboundMessageId`. */
  rfcMessageId: string;
  from: { name: string | null; address: string };
  to: string;
  subject: string;
  bodyText: string;
  signatureText: string | null;
  /** Null for a person's own reply in a conversation (ADR-0066): no footer, no List-Unsubscribe. */
  footer: MimeFooter | null;
  /** The previous message of the thread, for REPLY_IN_THREAD steps. */
  inReplyTo: string | null;
  references: string[];
  lgaRef: string;
  date: Date;
}

export class MimeHeaderError extends Error {
  constructor(readonly field: 'subject' | 'from' | 'to') {
    super(`Invalid ${field} for an outgoing message`);
    this.name = 'MimeHeaderError';
  }
}

const CRLF = /[\r\n]/;
const ADDRESS = /^[^\s@<>"(),;:\\[\]]+@[^\s@<>"(),;:\\[\]]+$/;
const MSG_ID = /^<[^<>\s]+@[^<>\s]+>$/;

/** A display name safe for the From header: no CR/LF, quotes or angle brackets, ≤ 64 chars. */
export function sanitizeDisplayName(name: string | null): string | null {
  if (!name) return null;
  const clean = name
    .replace(/[\r\n"<>\\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
    .trim();
  return clean || null;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Plain text → escaped paragraphs; single line breaks become `<br>`. */
function paragraphs(text: string): string {
  return text
    .trim()
    .split(/\n\s*\n/)
    .map((p) => `<p>${escapeHtml(p.trim()).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

export function footerText(f: MimeFooter): string {
  return [
    f.senderName,
    ...f.addressLines,
    `Why am I receiving this? ${f.privacyNoticeUrl}`,
    `Unsubscribe: ${f.unsubscribeUrl}`,
  ].join('\n');
}

function footerHtml(f: MimeFooter): string {
  const lines = [f.senderName, ...f.addressLines].map(escapeHtml).join('<br>');
  return (
    `<p style="color:#6b7280;font-size:12px">${lines}<br>` +
    `<a href="${escapeHtml(f.privacyNoticeUrl)}">Why am I receiving this?</a> · ` +
    `<a href="${escapeHtml(f.unsubscribeUrl)}">Unsubscribe</a></p>`
  );
}

/** The plain-text body as sent: body, the mailbox signature, then the footer. */
export function composeText(
  input: Pick<MimeInput, 'bodyText' | 'signatureText' | 'footer'>,
): string {
  const parts = [input.bodyText.trim()];
  if (input.signatureText?.trim()) parts.push(input.signatureText.trim());
  if (input.footer) parts.push(`--\n${footerText(input.footer)}`);
  return `${parts.join('\n\n')}\n`;
}

@Injectable()
export class MimeBuilder {
  async build(input: MimeInput): Promise<Buffer> {
    if (CRLF.test(input.subject)) throw new MimeHeaderError('subject');
    if (!ADDRESS.test(input.from.address)) throw new MimeHeaderError('from');
    if (!ADDRESS.test(input.to)) throw new MimeHeaderError('to');
    if (!MSG_ID.test(input.rfcMessageId)) throw new Error('Invalid Message-ID');
    const name = sanitizeDisplayName(input.from.name);
    const text = composeText(input);
    const htmlParts = [paragraphs(input.bodyText)];
    if (input.signatureText?.trim()) htmlParts.push(paragraphs(input.signatureText));
    if (input.footer) htmlParts.push(footerHtml(input.footer));
    const html = `<!doctype html><html><body>\n${htmlParts.join('\n')}\n</body></html>`;
    const references = input.references.filter((r) => MSG_ID.test(r));
    const composer = new MailComposer({
      from: name ? { name, address: input.from.address } : input.from.address,
      to: input.to,
      subject: input.subject,
      text,
      html,
      messageId: input.rfcMessageId,
      date: input.date,
      ...(input.inReplyTo && MSG_ID.test(input.inReplyTo) ? { inReplyTo: input.inReplyTo } : {}),
      ...(references.length ? { references } : {}),
      headers: {
        ...(input.footer
          ? {
              'List-Unsubscribe': `<${input.footer.unsubscribeUrl}>, <mailto:${input.from.address}?subject=unsubscribe>`,
              'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
            }
          : {}),
        'X-LGA-Ref': input.lgaRef,
      },
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    return composer.compile().build();
  }
}
