import { Controller, Get, Inject, Param, Query, Req, Res, UseGuards } from '@nestjs/common';
import {
  MAILBOX_OAUTH_PROVIDER_LABELS,
  type MailboxOAuthProvider,
  MailboxOAuthProviderSchema,
  type MailboxOAuthProviders,
  type MailboxOAuthResult,
  MailboxOAuthStartQuerySchema,
  type MailboxOAuthStartQuery,
} from '@lga/contracts';
import {
  type ApiEnv,
  APP_CONFIG,
  DomainError,
  fakeOAuthToken,
  MAILBOX_OAUTH_STATE_TTL_SECONDS,
  MailboxOAuthService,
  type MailboxOAuthSession,
  oauthRefusalResult,
  type RequestMeta,
  type WorkspaceAccess,
  ZodValidationPipe,
} from '@lga/core';
import type { CookieOptions, Response } from 'express';
import { readCookie } from '../auth/cookies.js';
import {
  type AuthedRequest,
  CurrentAccess,
  Meta,
  Public,
  RequirePermission,
  RequireVerifiedEmail,
} from '../auth/request-context.js';
import { TenantGuard } from '../auth/tenant.guard.js';

/** Mailbox OAuth state + PKCE verifier (signed, 10 min), separate from the sign-in cookie. */
export const MAILBOX_OAUTH_COOKIE = '__Host-lga_mbx_oauth';

const stateCookie: CookieOptions = {
  httpOnly: true,
  secure: true,
  // Lax: the provider's top-level redirect back must carry it.
  sameSite: 'lax',
  path: '/',
  maxAge: MAILBOX_OAUTH_STATE_TTL_SECONDS * 1000,
};

class ProviderPipe {
  transform(value: string): MailboxOAuthProvider {
    const parsed = MailboxOAuthProviderSchema.safeParse(value);
    if (!parsed.success) throw new DomainError('NOT_FOUND', 'Unknown mailbox provider.');
    return parsed.data;
  }
}

function sessionOf(req: AuthedRequest): MailboxOAuthSession {
  const auth = req.auth;
  if (!auth) throw new DomainError('UNAUTHENTICATED', 'Sign in to continue.');
  return {
    id: auth.id,
    userId: auth.userId,
    email: auth.user.email,
    emailVerified: auth.user.emailVerifiedAt !== null,
  };
}

/**
 * Microsoft 365 / Outlook.com and Gmail mailboxes through OAuth (PRD MBX-01, MBX-03; ADR-0054).
 * Start runs on the workspace (TenantGuard, `mailboxes.connect_own`, verified email) and
 * redirects to the provider's consent page; the provider comes back to the fixed callback below.
 */
@Controller('workspaces/:workspaceId/mailboxes/oauth')
@UseGuards(TenantGuard)
export class MailboxOAuthStartController {
  constructor(
    private readonly oauth: MailboxOAuthService,
    @Inject(APP_CONFIG) private readonly env: ApiEnv,
  ) {}

  /** Which sign-in buttons to show; Gmail is limited to its test users (MBX-03 AC1). */
  @Get('providers')
  providers(@Req() req: AuthedRequest): MailboxOAuthProviders {
    return this.oauth.providers(sessionOf(req).email);
  }

  @Get(':provider/start')
  @RequirePermission('mailboxes.connect_own')
  @RequireVerifiedEmail()
  async start(
    @Param('provider', new ProviderPipe()) provider: MailboxOAuthProvider,
    @Query(new ZodValidationPipe(MailboxOAuthStartQuerySchema)) query: MailboxOAuthStartQuery,
    @CurrentAccess() access: WorkspaceAccess,
    @Req() req: AuthedRequest,
    @Res() res: Response,
  ): Promise<void> {
    try {
      const { url, stateCookie: value } = await this.oauth.start(
        access,
        provider,
        query,
        sessionOf(req),
      );
      res.cookie(MAILBOX_OAUTH_COOKIE, value, stateCookie);
      res.redirect(302, url);
    } catch (error) {
      const result = oauthRefusalResult(error);
      if (!result) throw error;
      res.redirect(302, await this.back(access.workspaceId, result));
    }
  }

  private async back(workspaceId: string, result: MailboxOAuthResult): Promise<string> {
    const slug = await this.oauth.slugFor(workspaceId);
    return backTo(this.env.APP_ORIGIN, slug, result);
  }
}

/** Where the provider sends the user back (exact redirect URIs, LONG_LEAD_TASKS). */
@Controller('mailboxes/oauth')
export class MailboxOAuthCallbackController {
  constructor(
    private readonly oauth: MailboxOAuthService,
    @Inject(APP_CONFIG) private readonly env: ApiEnv,
  ) {}

  /** Session required (not public): the state is bound to the user and session that started. */
  @Get(':provider/callback')
  async callback(
    @Param('provider', new ProviderPipe()) provider: MailboxOAuthProvider,
    @Meta() meta: RequestMeta,
    @Req() req: AuthedRequest,
    @Res() res: Response,
  ): Promise<void> {
    const query = new URL(req.originalUrl, 'http://callback').searchParams;
    const outcome = await this.oauth.callback(
      provider,
      query,
      readCookie(req.headers.cookie, MAILBOX_OAUTH_COOKIE),
      sessionOf(req),
      meta,
    );
    // Single use, whatever happened.
    res.clearCookie(MAILBOX_OAUTH_COOKIE, { ...stateCookie, maxAge: undefined });
    res.redirect(302, backTo(this.env.APP_ORIGIN, outcome.slug, outcome.result));
  }

  // ------------------------------------------------------------------ fake consent (dev only)

  private assertFake(): void {
    if (this.env.INTEGRATIONS_MODE !== 'fake') throw new DomainError('NOT_FOUND', 'Not found.');
  }

  /** Dev-only stand-in for Microsoft's or Google's consent page (INTEGRATIONS_MODE=fake). */
  @Public()
  @Get('fake/:provider')
  fakeConsentPage(
    @Param('provider', new ProviderPipe()) provider: MailboxOAuthProvider,
    @Query('state') state: string | undefined,
    @Query('login_hint') loginHint: string | undefined,
    @Res() res: Response,
  ): void {
    this.assertFake();
    const label = MAILBOX_OAUTH_PROVIDER_LABELS[provider];
    const attr = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
    const option = (value: string, text: string, checked = false) =>
      `<p><label><input type="radio" name="grant" value="${value}"${checked ? ' checked' : ''}> ${text}</label></p>`;
    res
      .status(200)
      .type('html')
      .send(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Fake ${attr(label)} consent</title></head>` +
          `<body style="font-family:system-ui,sans-serif;max-width:440px;margin:48px auto;padding:0 16px">` +
          `<main><h1 style="font-size:20px">Fake ${attr(label)} consent</h1>` +
          `<p style="color:#555">Development only (INTEGRATIONS_MODE=fake). Choose the mailbox and what to grant.</p>` +
          `<form method="get" action="/api/v1/mailboxes/oauth/fake/${provider}/authorize">` +
          `<input type="hidden" name="state" value="${attr(state ?? '')}">` +
          `<p><label>Mailbox address<br><input name="address" type="email" required value="${attr(loginHint ?? '')}" style="box-sizing:border-box;width:100%;padding:8px" autocomplete="off"></label></p>` +
          `<fieldset style="border:1px solid #ccc;padding:8px 12px"><legend>Consent</legend>` +
          option('all', 'Allow: send and read email', true) +
          option('nosend', 'Allow reading only (untick sending)') +
          option('deny', 'Cancel (deny access)') +
          (provider === 'microsoft' ? option('admin', 'Needs admin approval (work account)') : '') +
          `</fieldset><p><button type="submit" style="padding:10px 16px">Continue</button></p></form></main></body></html>`,
      );
  }

  @Public()
  @Get('fake/:provider/authorize')
  fakeAuthorize(
    @Param('provider', new ProviderPipe()) provider: MailboxOAuthProvider,
    @Query() query: Record<string, string | undefined>,
    @Res() res: Response,
  ): void {
    this.assertFake();
    const address = (query.address ?? '').trim().toLowerCase();
    if (!query.state || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address) || address.length > 254) {
      throw new DomainError('VALIDATION_FAILED', 'A mailbox address and state are required.');
    }
    const callback = new URL(`/api/v1/mailboxes/oauth/${provider}/callback`, this.env.APP_ORIGIN);
    callback.searchParams.set('state', query.state);
    if (query.grant === 'deny') {
      callback.searchParams.set('error', 'access_denied');
    } else if (query.grant === 'admin') {
      callback.searchParams.set('error', 'access_denied');
      callback.searchParams.set(
        'error_description',
        'AADSTS65001: The user or administrator has not consented to use the application.',
      );
    } else {
      callback.searchParams.set(
        'code',
        fakeOAuthToken('code', address, { noSend: query.grant === 'nosend' }),
      );
    }
    res.redirect(302, callback.href);
  }
}

/** `/{slug}/integrations?mailbox=<result>`: a relative path on the app's own origin only. */
function backTo(origin: string, slug: string | null, result: MailboxOAuthResult): string {
  const path = slug ? `/${encodeURIComponent(slug)}/integrations` : '/app';
  const url = new URL(path, origin);
  url.searchParams.set('mailbox', result);
  return url.href;
}
