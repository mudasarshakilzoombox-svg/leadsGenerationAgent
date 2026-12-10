import { MAILBOX_OAUTH_SCOPES } from '@lga/contracts';
import { z } from 'zod';
import type { MailboxAccount, ProviderAdapter } from '../../adapter.js';
import { ProviderError } from '../../provider-error.js';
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
// Sync arrives with P3.6. `pnpm provider:check microsoft_graph` checks the shapes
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
  },
};
