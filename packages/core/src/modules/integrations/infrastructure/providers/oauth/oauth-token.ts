import { z } from 'zod';
import type { ProviderFailureKind } from '../../../domain/index.js';
import type { OAuthClient, OAuthTokenSet } from '../../adapter.js';
import type { ProviderHttp } from '../../provider-http.js';

// OAuth 2.0 token endpoint calls shared by the Microsoft and Google mailbox adapters (ADR-0054):
// the authorization code grant with PKCE and the refresh grant, form-encoded, with the client
// authenticating in the form (client_secret_post). Tokens never leave memory except sealed.

const TokenResponseSchema = z.looseObject({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).nullish(),
  expires_in: z.coerce.number().int().positive(),
  scope: z.string().nullish(),
  token_type: z.string().nullish(),
});

const OAuthErrorSchema = z.looseObject({
  error: z.string(),
  error_description: z.string().nullish(),
});

export function toTokenSet(body: z.infer<typeof TokenResponseSchema>): OAuthTokenSet {
  return {
    accessToken: body.access_token,
    refreshToken: body.refresh_token ?? null,
    expiresInSeconds: body.expires_in,
    scopes: (body.scope ?? '').split(/\s+/).filter(Boolean),
  };
}

/**
 * Token endpoint errors (RFC 6749 §5.2): `invalid_grant` (revoked, expired or already used) is
 * AUTH, so the mailbox needs reconnecting. `invalid_client` means our app secret is wrong or
 * expired: a platform problem, never the customer's, so it is not AUTH (no mailbox is
 * disconnected for it) and not retried.
 */
export function oauthFailureKind(status: number, body: unknown): ProviderFailureKind | null {
  const parsed = OAuthErrorSchema.safeParse(body);
  if (!parsed.success) return null;
  const error = parsed.data.error;
  if (error === 'invalid_grant') return 'AUTH';
  if (error === 'invalid_client' || error === 'unauthorized_client') return 'BAD_REQUEST';
  if (error === 'temporarily_unavailable') return 'UNAVAILABLE';
  return status === 401 ? 'AUTH' : null;
}

/** `error_description` of a token error, or null. */
export function oauthErrorMessage(body: unknown): string | null {
  const parsed = OAuthErrorSchema.safeParse(body);
  if (!parsed.success) return null;
  return parsed.data.error_description ?? parsed.data.error;
}

export async function exchangeCode(
  http: ProviderHttp,
  tokenUrl: string,
  client: OAuthClient,
  grant: { code: string; codeVerifier: string },
  scope?: string,
): Promise<OAuthTokenSet> {
  const body = await http.json({
    method: 'POST',
    path: tokenUrl,
    auth: false,
    form: {
      grant_type: 'authorization_code',
      code: grant.code,
      redirect_uri: client.redirectUri,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code_verifier: grant.codeVerifier,
      ...(scope ? { scope } : {}),
    },
    schema: TokenResponseSchema,
  });
  return toTokenSet(body);
}

export async function refreshTokens(
  http: ProviderHttp,
  tokenUrl: string,
  client: OAuthClient,
  refreshToken: string,
  scope?: string,
): Promise<OAuthTokenSet> {
  const body = await http.json({
    method: 'POST',
    path: tokenUrl,
    auth: false,
    form: {
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      ...(scope ? { scope } : {}),
    },
    schema: TokenResponseSchema,
  });
  return toTokenSet(body);
}
