import type { MailboxErrorCode, MailServer } from '@lga/contracts';
import type { MailSendFailure } from '../domain/index.js';
import {
  resolvePublicAddresses,
  type Resolver,
  SafeFetchError,
  systemResolver,
} from '../../../security/address-policy.js';

// The MailboxProvider port (INTEGRATIONS.md §6.1, ADR-0053) for SMTP/IMAP: the connection test
// (P3.1a), and the raw send, Sent lookup and Sent append of the send engine (P3.4, ADR-0060).
// Inbox sync (P3.6, ADR-0063) reads INBOX by UID. Microsoft Graph and Gmail mailboxes go through OAuthMailboxClient and
// MailboxTokens instead (ADR-0054). Only the mailbox sender calls the send methods, and only the
// email-engine's OutboundSender calls the mailbox sender (AGENTS.md rule 11).

export interface SmtpImapSettings {
  smtp: MailServer;
  imap: MailServer;
  username: string;
  password: string;
}

export interface MailboxContext {
  workspaceId: string;
  mailboxId: string | null;
  settings: SmtpImapSettings;
}

export interface ImapProbe {
  /** UIDVALIDITY of INBOX, as a string (it is a 32-bit unsigned value). */
  uidValidity: string;
  /** The sync cursor starts here, so old mail is never imported (07 §3.1). */
  uidNext: number;
  /** Path of the `\Sent` special-use folder, when the server reports one. */
  sentFolder: string | null;
}

export type ConnectionHealth =
  { ok: true; imap: ImapProbe } | { ok: false; server: 'smtp' | 'imap'; code: MailboxErrorCode };

/** A connection check of any mailbox kind (SMTP/IMAP login, or OAuth token + mail API). */
export type MailboxCheck =
  { ok: true } | { ok: false; server: 'smtp' | 'imap' | 'oauth' | 'api'; code: MailboxErrorCode };

/** One raw outreach message for SMTP submission: exactly one recipient. */
export interface RawMessage {
  raw: Buffer;
  envelope: { from: string; to: string };
  /** The message's own `Message-ID`, with angle brackets (the Sent lookup key). */
  rfcMessageId: string;
}

export type SmtpSendResult = { ok: true } | { ok: false; failure: MailSendFailure };

/** Where IMAP inbox sync stands (the `inbox` part of `sync_cursor`, 07 §3.1). */
export interface ImapInboxCursor {
  uidValidity: string;
  uidNext: number;
}

/** One inbox message as raw RFC 5322 bytes (never logged, never stored). */
export interface RawInbound {
  /** IMAP UID, Graph id or Gmail id. */
  providerMessageId: string;
  /** Graph conversationId or Gmail threadId. */
  providerThreadId: string | null;
  raw: Buffer;
  receivedAt: Date | null;
}

export interface ImapInboxBatch {
  items: RawInbound[];
  /** Store once every item is processed. */
  cursor: ImapInboxCursor;
  /** UIDVALIDITY changed: read again from `resyncSince`. */
  resynced: boolean;
  more: boolean;
}

export interface MailboxProvider {
  readonly kind: 'SMTP_IMAP' | 'MICROSOFT' | 'GOOGLE';
  /** Logs in to SMTP and IMAP (no send). Never throws for a provider failure: it maps it. */
  verifyConnection(ctx: MailboxContext): Promise<ConnectionHealth>;
  /** Submits one message over SMTP, once. Never throws: failures come back with their stage. */
  sendRaw(ctx: MailboxContext, message: RawMessage): Promise<SmtpSendResult>;
  /** Whether the `\Sent` folder holds this Message-ID. Throws when it can't tell. */
  findSent(ctx: MailboxContext, rfcMessageId: string): Promise<boolean>;
  /** Saves a sent message to the `\Sent` folder (servers that don't keep a copy). Throws. */
  appendToSent(ctx: MailboxContext, message: RawMessage): Promise<void>;
  /**
   * New INBOX messages after the cursor, oldest first, at most `limit` (inbox sync, ADR-0063).
   * No cursor: starts at UIDNEXT (no old mail). Throws on a connection or login failure.
   */
  fetchInbox(
    ctx: MailboxContext,
    cursor: ImapInboxCursor | null,
    opts: { limit: number; resyncSince: Date },
  ): Promise<ImapInboxBatch>;
}

export const MAILBOX_PROVIDER = Symbol('MAILBOX_PROVIDER');

/** Where a mail connection really goes: a pinned address plus the name for SNI and the cert. */
export interface MailHostTarget {
  address: string;
  servername: string;
}

/** Host seam (ADR-0053, TM-06): resolves the name and refuses non-public addresses. */
export type MailHostPolicy = (host: string) => Promise<MailHostTarget>;

export class MailHostError extends Error {
  constructor(readonly code: Extract<MailboxErrorCode, 'HOST_NOT_ALLOWED' | 'HOST_UNREACHABLE'>) {
    super(code);
    this.name = 'MailHostError';
  }
}

/**
 * The production policy: the SafeFetch address rules (ADR-0022). Every answer must be public;
 * the connection is pinned to the first one, so a second lookup cannot be rebound.
 */
export function publicMailHostPolicy(resolver: Resolver = systemResolver): MailHostPolicy {
  return async (host) => {
    try {
      const [first] = await resolvePublicAddresses(host, resolver);
      return { address: first!.address, servername: host };
    } catch (error) {
      if (error instanceof SafeFetchError && error.reason === 'DNS_FAILED') {
        throw new MailHostError('HOST_UNREACHABLE');
      }
      throw new MailHostError('HOST_NOT_ALLOWED');
    }
  };
}
