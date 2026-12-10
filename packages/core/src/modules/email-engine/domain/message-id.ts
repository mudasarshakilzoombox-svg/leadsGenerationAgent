import { createHash, createHmac } from 'node:crypto';

// Deterministic Message-ID (07 §4.2, ADR-0023): `<{messageRowUuid}.{base32(sha256(recipient:
// step))[0..16]}@{sender-domain}>`. Generated before the send and stored first, so a crashed send
// can be found in the sent mail. The X-LGA-Ref header is an opaque HMAC of the message id, used
// only to recognise our own messages in sync (P3.6). No PII in either.

const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

const DOMAIN =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The domain part of the sender's address, lower-cased and checked. */
export function senderDomain(address: string): string {
  const domain = address
    .slice(address.lastIndexOf('@') + 1)
    .trim()
    .toLowerCase();
  if (!DOMAIN.test(domain)) throw new Error('Invalid sender domain');
  return domain;
}

export function outboundMessageId(input: {
  messageId: string;
  recipientId: string;
  stepId: string;
  senderAddress: string;
}): string {
  const digest = createHash('sha256').update(`${input.recipientId}:${input.stepId}`).digest();
  const tag = base32(digest).slice(0, 16);
  return `<${input.messageId}.${tag}@${senderDomain(input.senderAddress)}>`;
}

/** Opaque reference to one of our messages: HMAC-SHA256 of its id, 16 bytes, base64url. */
export function lgaRef(key: string, messageId: string): string {
  return createHmac('sha256', key)
    .update(`lga-ref:${messageId}`)
    .digest()
    .subarray(0, 16)
    .toString('base64url');
}
