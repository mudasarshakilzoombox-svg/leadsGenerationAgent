import { z } from 'zod';
import type { ProviderAdapter } from '../../adapter.js';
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
const GoogleErrorSchema = z.looseObject({
  error: z.looseObject({ message: z.string().nullish(), status: z.string().nullish() }),
});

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
