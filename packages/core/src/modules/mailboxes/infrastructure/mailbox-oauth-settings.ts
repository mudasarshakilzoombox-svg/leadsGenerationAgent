import type { BaseServerEnv } from '../../../config/env.js';
import { type OAuthMailProvider, PATH_PROVIDER_OF } from '../domain/index.js';

// Server-side OAuth app settings for mailboxes (ADR-0054), shared by the api (consent and
// connect) and the worker (token refresh). Secrets come from the validated env only.

export interface MailboxOAuthApp {
  clientId: string;
  clientSecret: string;
}

export interface MailboxOAuthSettings {
  mode: 'real' | 'fake';
  appOrigin: string;
  apps: Partial<Record<OAuthMailProvider, MailboxOAuthApp>>;
  /** Google testing mode: the only users who may connect Gmail through OAuth (MBX-03 AC1). */
  gmailTestUsers: readonly string[];
}

export const MAILBOX_OAUTH_SETTINGS = Symbol.for('lga.MailboxOAuthSettings');

/** Fake mode always has both apps (the fake consent page); its "secret" is no secret. */
const FAKE_APP: MailboxOAuthApp = { clientId: 'fake-mailbox-client', clientSecret: 'fake-client' };

export function mailboxOAuthSettingsFromEnv(
  env: Pick<
    BaseServerEnv,
    | 'INTEGRATIONS_MODE'
    | 'APP_ORIGIN'
    | 'MS_OAUTH_CLIENT_ID'
    | 'MS_OAUTH_CLIENT_SECRET'
    | 'GMAIL_OAUTH_CLIENT_ID'
    | 'GMAIL_OAUTH_CLIENT_SECRET'
    | 'GMAIL_OAUTH_TEST_USERS'
  >,
): MailboxOAuthSettings {
  const app = (id?: string, secret?: string): MailboxOAuthApp | undefined =>
    id && secret ? { clientId: id, clientSecret: secret } : undefined;
  const fake = env.INTEGRATIONS_MODE === 'fake';
  const microsoft = fake ? FAKE_APP : app(env.MS_OAUTH_CLIENT_ID, env.MS_OAUTH_CLIENT_SECRET);
  const google = fake ? FAKE_APP : app(env.GMAIL_OAUTH_CLIENT_ID, env.GMAIL_OAUTH_CLIENT_SECRET);
  return {
    mode: fake ? 'fake' : 'real',
    appOrigin: env.APP_ORIGIN,
    apps: { ...(microsoft ? { MICROSOFT: microsoft } : {}), ...(google ? { GOOGLE: google } : {}) },
    gmailTestUsers: env.GMAIL_OAUTH_TEST_USERS,
  };
}

/** The exact redirect URI registered with each provider (LONG_LEAD_TASKS). */
export function mailboxRedirectUri(appOrigin: string, provider: OAuthMailProvider): string {
  return new URL(`/api/v1/mailboxes/oauth/${PATH_PROVIDER_OF[provider]}/callback`, appOrigin).href;
}
