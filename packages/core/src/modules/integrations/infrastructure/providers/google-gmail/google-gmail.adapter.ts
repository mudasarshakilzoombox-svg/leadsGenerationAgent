import { z } from 'zod';
import type { InboxChanges, ProviderAdapter } from '../../adapter.js';
import { ProviderError } from '../../provider-error.js';
import type { ProviderHttp } from '../../provider-http.js';
import { headerBlock, isTooLarge, MAX_RAW_MESSAGE_BYTES } from '../mail-inbox.js';
import {
  exchangeCode,
  oauthErrorMessage,
  oauthFailureKind,
  refreshTokens,
} from '../oauth/oauth-token.js';

// Gmail and Google Workspace mailboxes through the Gmail API, for allow-listed test users while
// the Google app is in testing mode (MBX-03 MVP, 07 §3.3, ADR-0054). Scopes: gmail.send and
// gmail.readonly only (owner decision 2026-12-05). Calls:
// - POST oauth2.googleapis.com/token                 code and refresh grants
// - POST oauth2.googleapis.com/revoke                on disconnect (best effort)
// - GET  /gmail/v1/users/me/profile                  the address and the starting historyId
// - GET  /gmail/v1/users/me/labels/INBOX             proves inbox read access
// - POST /gmail/v1/users/me/messages/send            sends a raw message (P3.4, ADR-0060)
// - GET  /gmail/v1/users/me/messages?q=rfc822msgid:  crash recovery lookup (ADR-0023)
// - GET  /gmail/v1/users/me/history                  inbox sync from the historyId (P3.6, ADR-0063)
// - GET  /gmail/v1/users/me/messages?q=in:inbox…     resync after an expired historyId
// - GET  /gmail/v1/users/me/messages/{id}?format=raw one message's raw MIME
// `pnpm provider:check google_gmail` checks the shapes with the owner's token before the adapter
// is marked real.

export const GOOGLE_AUTHORIZE_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
export const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
export const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';

const ProfileSchema = z.looseObject({
  emailAddress: z.string().min(3),
  historyId: z.union([z.string(), z.number()]).nullish(),
});
const LabelSchema = z.looseObject({ id: z.string().min(1) });
const SentSchema = z.looseObject({ id: z.string().min(1), threadId: z.string().nullish() });
const MessageListSchema = z.looseObject({
  messages: z.array(z.looseObject({ id: z.string() })).nullish(),
});
const HistorySchema = z.looseObject({
  history: z
    .array(
      z.looseObject({
        messagesAdded: z
          .array(
            z.looseObject({
              message: z.looseObject({
                id: z.string().min(1),
                threadId: z.string().nullish(),
                labelIds: z.array(z.string()).nullish(),
              }),
            }),
          )
          .nullish(),
      }),
    )
    .nullish(),
  nextPageToken: z.string().nullish(),
  historyId: z.union([z.string(), z.number()]).nullish(),
});
const InboxListSchema = z.looseObject({
  messages: z.array(z.looseObject({ id: z.string(), threadId: z.string().nullish() })).nullish(),
});
const RawSchema = z.looseObject({
  raw: z.string().min(1),
  internalDate: z.union([z.string(), z.number()]).nullish(),
});
const MetadataSchema = z.looseObject({
  payload: z
    .looseObject({
      headers: z.array(z.looseObject({ name: z.string(), value: z.string() })).nullish(),
    })
    .nullish(),
});
const GoogleErrorSchema = z.looseObject({
  error: z.looseObject({ message: z.string().nullish(), status: z.string().nullish() }),
});

const GMAIL_ID = /^[A-Za-z0-9_-]{1,64}$/;

function historyIdOf(value: unknown): string | null {
  const s = typeof value === 'number' ? String(value) : value;
  return typeof s === 'string' && /^\d{1,30}$/.test(s) ? s : null;
}

async function currentHistoryId(http: ProviderHttp): Promise<string | null> {
  const profile = await http.json({
    method: 'GET',
    path: '/gmail/v1/users/me/profile',
    schema: ProfileSchema,
  });
  return historyIdOf(profile.historyId);
}

/** Inbox history from the stored historyId (ADR-0063); an expired id resyncs the last 3 days. */
async function gmailInboxChanges(
  http: ProviderHttp,
  cursor: Readonly<Record<string, unknown>> | null,
  opts: { limit: number; resyncSince: Date; now: Date },
): Promise<InboxChanges> {
  const start = historyIdOf(cursor?.historyId);
  if (!start) {
    // No position yet: start now, never import old mail.
    return {
      messages: [],
      cursor: { historyId: await currentHistoryId(http) },
      resynced: false,
      more: false,
    };
  }
  const pageToken = typeof cursor?.pageToken === 'string' ? cursor.pageToken : undefined;
  try {
    const page = await http.json({
      method: 'GET',
      path: '/gmail/v1/users/me/history',
      query: {
        startHistoryId: start,
        historyTypes: 'messageAdded',
        labelId: 'INBOX',
        maxResults: Math.min(100, opts.limit),
        pageToken,
      },
      schema: HistorySchema,
    });
    const seen = new Set<string>();
    const messages: InboxChanges['messages'] = [];
    for (const h of page.history ?? []) {
      for (const added of h.messagesAdded ?? []) {
        const m = added.message;
        if (seen.has(m.id) || !GMAIL_ID.test(m.id)) continue;
        if (m.labelIds && !m.labelIds.includes('INBOX')) continue;
        seen.add(m.id);
        messages.push({ id: m.id, threadId: m.threadId ?? null, receivedAt: null });
      }
    }
    const next = page.nextPageToken ?? null;
    return {
      messages,
      cursor: next
        ? { historyId: start, pageToken: next }
        : { historyId: historyIdOf(page.historyId) ?? start },
      resynced: false,
      more: !!next,
    };
  } catch (error) {
    // 404: the historyId is too old (07 §7.1). Re-read the inbox of the last 3 days.
    if (!(error instanceof ProviderError && error.httpStatus === 404)) throw error;
    const days = Math.max(
      1,
      Math.ceil((opts.now.getTime() - opts.resyncSince.getTime()) / 86_400_000),
    );
    const historyId = await currentHistoryId(http);
    const list = await http.json({
      method: 'GET',
      path: '/gmail/v1/users/me/messages',
      query: { q: `in:inbox newer_than:${days}d`, maxResults: 200 },
      schema: InboxListSchema,
    });
    const messages = (list.messages ?? [])
      .filter((m) => GMAIL_ID.test(m.id))
      .reverse()
      .map((m) => ({ id: m.id, threadId: m.threadId ?? null, receivedAt: null }));
    return { messages, cursor: { historyId }, resynced: true, more: false };
  }
}

async function gmailRawMessage(
  http: ProviderHttp,
  id: string,
): Promise<{ raw: Buffer; truncated: boolean }> {
  const path = `/gmail/v1/users/me/messages/${encodeURIComponent(id)}`;
  try {
    // base64url grows the message by a third, plus the JSON around it.
    const bytes = await http.bytes({
      method: 'GET',
      path,
      query: { format: 'raw' },
      maxBytes: Math.ceil(MAX_RAW_MESSAGE_BYTES * 1.4) + 4_096,
    });
    let json: unknown = null;
    try {
      json = JSON.parse(bytes.toString('utf8'));
    } catch {
      json = null;
    }
    const parsed = RawSchema.safeParse(json);
    if (!parsed.success) {
      throw new ProviderError('INVALID_RESPONSE', {
        provider: 'google_gmail',
        providerMessage: 'The provider returned an unexpected response.',
      });
    }
    return { raw: Buffer.from(parsed.data.raw, 'base64url'), truncated: false };
  } catch (error) {
    if (!isTooLarge(error)) throw error;
    const meta = await http.json({
      method: 'GET',
      path,
      query: { format: 'metadata' },
      schema: MetadataSchema,
    });
    return { raw: headerBlock(meta.payload?.headers ?? []), truncated: true };
  }
}

export const googleGmailAdapter: ProviderAdapter = {
  key: 'google_gmail',

  authHeaders(token) {
    return { authorization: `Bearer ${token}` };
  },

  errorMessage(body) {
    const api = GoogleErrorSchema.safeParse(body);
    if (api.success) return api.data.error.message ?? api.data.error.status ?? null;
    return oauthErrorMessage(body);
  },

  classifyFailure(status, body) {
    return oauthFailureKind(status, body);
  },

  async testCredentials(http) {
    await http.json({ method: 'GET', path: '/gmail/v1/users/me/profile', schema: ProfileSchema });
    return { plan: null };
  },

  mailboxOAuth: {
    exchangeCode: (http, client, grant) => exchangeCode(http, GOOGLE_TOKEN_URL, client, grant),
    // Google keeps the refresh token; the answer carries a new access token only.
    refresh: (http, client, refreshToken) =>
      refreshTokens(http, GOOGLE_TOKEN_URL, client, refreshToken),
    async revoke(http, token) {
      await http.json({
        method: 'POST',
        path: GOOGLE_REVOKE_URL,
        auth: false,
        form: { token },
        schema: z.unknown(),
      });
    },
  },

  mailboxApi: {
    async sendMime(http, message) {
      const sent = await http.json({
        method: 'POST',
        path: '/gmail/v1/users/me/messages/send',
        body: {
          raw: message.raw.toString('base64url'),
          ...(message.threadId ? { threadId: message.threadId } : {}),
        },
        schema: SentSchema,
      });
      return { providerMessageId: sent.id, providerThreadId: sent.threadId ?? null };
    },
    async findSent(http, rfcMessageId) {
      const found = await http.json({
        method: 'GET',
        path: '/gmail/v1/users/me/messages',
        query: { q: `rfc822msgid:${rfcMessageId}`, maxResults: 1, includeSpamTrash: 'true' },
        schema: MessageListSchema,
      });
      return (found.messages ?? []).length > 0;
    },
    inboxChanges: gmailInboxChanges,
    rawMessage: gmailRawMessage,
    async account(http) {
      const profile = await http.json({
        method: 'GET',
        path: '/gmail/v1/users/me/profile',
        schema: ProfileSchema,
      });
      const email = profile.emailAddress.trim().toLowerCase();
      return {
        // Gmail has no separate account id without openid; the address is stable for a mailbox.
        id: email,
        email,
        historyId:
          profile.historyId === undefined || profile.historyId === null
            ? null
            : String(profile.historyId),
      };
    },
    async checkInbox(http) {
      await http.json({
        method: 'GET',
        path: '/gmail/v1/users/me/labels/INBOX',
        schema: LabelSchema,
      });
    },
  },
};
