import { MAILBOX_OAUTH_SCOPES } from '@lga/contracts';
import { z } from 'zod';
import type { InboxChanges, MailboxAccount, ProviderAdapter } from '../../adapter.js';
import { ProviderError } from '../../provider-error.js';
import type { ProviderHttp } from '../../provider-http.js';
import { byArrival, headerBlock, isTooLarge, MAX_RAW_MESSAGE_BYTES } from '../mail-inbox.js';
import {
  exchangeCode,
  oauthErrorMessage,
  oauthFailureKind,
  refreshTokens,
} from '../oauth/oauth-token.js';

// Microsoft 365 and Outlook.com mailboxes through Microsoft Graph (MBX-01, 07 §3.2, ADR-0054).
// Delegated scopes only: Mail.Send, Mail.Read, User.Read, offline_access (owner decision
// 2026-12-05). The `common` endpoint accepts work, school and personal accounts. Calls:
// - POST login.microsoftonline.com/common/oauth2/v2.0/token  code and refresh grants
// - GET  /v1.0/me?$select=id,mail,userPrincipalName           the account (no name or profile)
// - GET  /v1.0/me/mailFolders/inbox?$select=id                 proves inbox read access
// - POST /v1.0/me/sendMail (base64 MIME, text/plain)             sends (P3.4, ADR-0060; 202)
// - GET  /v1.0/me/mailFolders/sentitems/messages?$filter=internetMessageId eq '…'
//                                                                crash recovery lookup (ADR-0023)
// - GET  /v1.0/me/mailFolders/inbox/messages/delta            inbox sync (P3.6, ADR-0063)
// - GET  /v1.0/me/messages/{id}/$value                          one message's raw MIME
// `pnpm provider:check microsoft_graph` checks the shapes
// against the live API with the owner's token before the adapter is marked real.

export const MICROSOFT_AUTHORIZE_URL =
  'https://login.microsoftonline.com/common/oauth2/v2.0/authorize';
export const MICROSOFT_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token';
const SCOPE = MAILBOX_OAUTH_SCOPES.microsoft.join(' ');

const MeSchema = z.looseObject({
  id: z.string().min(1),
  mail: z.string().nullish(),
  userPrincipalName: z.string().nullish(),
});
const FolderSchema = z.looseObject({ id: z.string().min(1) });
const MessageListSchema = z.looseObject({ value: z.array(z.looseObject({ id: z.string() })) });
const DeltaSchema = z.looseObject({
  value: z.array(
    z.looseObject({
      id: z.string().min(1),
      conversationId: z.string().nullish(),
      receivedDateTime: z.string().nullish(),
      '@removed': z.unknown().optional(),
    }),
  ),
  '@odata.nextLink': z.string().nullish(),
  '@odata.deltaLink': z.string().nullish(),
});
const HeadersSchema = z.looseObject({
  internetMessageHeaders: z.array(z.looseObject({ name: z.string(), value: z.string() })).nullish(),
});
const DELTA_PATH = '/v1.0/me/mailFolders/inbox/messages/delta';
const DELTA_PAGE = 50;

/** Only links back to Graph's own delta endpoint are followed (the stored cursor is data). */
function graphLink(link: unknown): string | null {
  if (typeof link !== 'string') return null;
  try {
    const url = new URL(link);
    return url.protocol === 'https:' &&
      url.hostname === 'graph.microsoft.com' &&
      url.pathname.toLowerCase().endsWith('/messages/delta')
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** Inbox delta (ADR-0063): `{since}` from the connect seeds a filtered delta; then its links. */
async function graphInboxChanges(
  http: ProviderHttp,
  cursor: Readonly<Record<string, unknown>> | null,
  opts: { limit: number; resyncSince: Date; now: Date },
): Promise<InboxChanges> {
  const prefer = { prefer: `odata.maxpagesize=${Math.min(DELTA_PAGE, opts.limit)}` };
  const fresh = (since: Date) =>
    http.json({
      method: 'GET',
      path: DELTA_PATH,
      query: {
        $select: 'id,conversationId,receivedDateTime',
        $filter: `receivedDateTime ge ${since.toISOString()}`,
      },
      headers: prefer,
      schema: DeltaSchema,
    });
  const link = graphLink(cursor?.nextLink) ?? graphLink(cursor?.deltaLink);
  const sinceRaw = typeof cursor?.since === 'string' ? new Date(cursor.since) : null;
  const since = sinceRaw && !Number.isNaN(sinceRaw.getTime()) ? sinceRaw : opts.now;
  let resynced = false;
  let page: z.infer<typeof DeltaSchema>;
  try {
    page = link
      ? await http.json({ method: 'GET', path: link, headers: prefer, schema: DeltaSchema })
      : await fresh(since);
  } catch (error) {
    // 410 Gone: the delta token expired; start again from a recent window (07 §7.1).
    if (!(link && error instanceof ProviderError && error.httpStatus === 410)) throw error;
    resynced = true;
    page = await fresh(opts.resyncSince);
  }
  const next = graphLink(page['@odata.nextLink']);
  const delta = graphLink(page['@odata.deltaLink']);
  const messages = byArrival(
    page.value
      .filter((m) => m['@removed'] === undefined)
      .map((m) => {
        const at = m.receivedDateTime ? new Date(m.receivedDateTime) : null;
        return {
          id: m.id,
          threadId: m.conversationId ?? null,
          receivedAt: at && !Number.isNaN(at.getTime()) ? at : null,
        };
      }),
  );
  return {
    messages,
    cursor: next ? { nextLink: next } : delta ? { deltaLink: delta } : (cursor ?? {}),
    resynced,
    more: !!next,
  };
}

async function graphRawMessage(
  http: ProviderHttp,
  id: string,
): Promise<{ raw: Buffer; truncated: boolean }> {
  const path = `/v1.0/me/messages/${encodeURIComponent(id)}`;
  try {
    const raw = await http.bytes({
      method: 'GET',
      path: `${path}/$value`,
      maxBytes: MAX_RAW_MESSAGE_BYTES,
    });
    return { raw, truncated: false };
  } catch (error) {
    if (!isTooLarge(error)) throw error;
    const head = await http.json({
      method: 'GET',
      path,
      query: { $select: 'internetMessageHeaders' },
      schema: HeadersSchema,
    });
    return { raw: headerBlock(head.internetMessageHeaders ?? []), truncated: true };
  }
}

/** OData string literal: single quotes are doubled. */
function odataString(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
const GraphErrorSchema = z.looseObject({
  error: z.looseObject({ code: z.string().nullish(), message: z.string().nullish() }),
});

/** Graph `/me`: `mail`, else the sign-in name (personal accounts often have no `mail`). */
export function graphAccount(me: z.infer<typeof MeSchema>): MailboxAccount {
  const email = (me.mail ?? me.userPrincipalName ?? '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new ProviderError('INVALID_RESPONSE', {
      provider: 'microsoft_graph',
      providerMessage: 'Microsoft did not return a mailbox address for this account.',
    });
  }
  return { id: me.id, email, historyId: null };
}

export const microsoftGraphAdapter: ProviderAdapter = {
  key: 'microsoft_graph',

  authHeaders(token) {
    return { authorization: `Bearer ${token}` };
  },

  errorMessage(body) {
    const graph = GraphErrorSchema.safeParse(body);
    if (graph.success) return graph.data.error.message ?? graph.data.error.code ?? null;
    return oauthErrorMessage(body);
  },

  classifyFailure(status, body) {
    return oauthFailureKind(status, body);
  },

  async testCredentials(http) {
    await http.json({
      method: 'GET',
      path: '/v1.0/me',
      query: { $select: 'id' },
      schema: MeSchema,
    });
    return { plan: null };
  },

  mailboxOAuth: {
    exchangeCode: (http, client, grant) =>
      exchangeCode(http, MICROSOFT_TOKEN_URL, client, grant, SCOPE),
    // Microsoft rotates the refresh token on every refresh; the new one replaces the old.
    refresh: (http, client, refreshToken) =>
      refreshTokens(http, MICROSOFT_TOKEN_URL, client, refreshToken, SCOPE),
  },

  mailboxApi: {
    async account(http) {
      const me = await http.json({
        method: 'GET',
        path: '/v1.0/me',
        query: { $select: 'id,mail,userPrincipalName' },
        schema: MeSchema,
      });
      return graphAccount(me);
    },
    async checkInbox(http) {
      await http.json({
        method: 'GET',
        path: '/v1.0/me/mailFolders/inbox',
        query: { $select: 'id' },
        schema: FolderSchema,
      });
    },
    // The MIME form keeps our headers (Message-ID, threading, List-Unsubscribe); the JSON form
    // only allows X- headers. Graph answers 202 with no body and no message id.
    async sendMime(http, message) {
      await http.json({
        method: 'POST',
        path: '/v1.0/me/sendMail',
        text: { contentType: 'text/plain', data: message.raw.toString('base64') },
        schema: z.unknown(),
      });
      return { providerMessageId: null, providerThreadId: null };
    },
    async findSent(http, rfcMessageId) {
      const found = await http.json({
        method: 'GET',
        path: '/v1.0/me/mailFolders/sentitems/messages',
        query: {
          $filter: `internetMessageId eq ${odataString(rfcMessageId)}`,
          $select: 'id',
          $top: 1,
        },
        schema: MessageListSchema,
      });
      return found.value.length > 0;
    },
    inboxChanges: graphInboxChanges,
    rawMessage: graphRawMessage,
  },
};
