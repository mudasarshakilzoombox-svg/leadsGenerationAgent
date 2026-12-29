import { type NextRequest, NextResponse } from 'next/server';
import { sentryIngestOrigin } from '@/lib/observability/sentry-options';

/**
 * Next.js 16 proxy (formerly middleware): per-request CSP nonce and request id
 * (docs/architecture/01-frontend.md §11). Authentication is never decided here, only in the API.
 */
export function proxy(request: NextRequest) {
  const nonce = btoa(crypto.randomUUID());
  const isDev = process.env.NODE_ENV !== 'production';
  // Cloudflare Turnstile widget (signup/login) only when a site key is configured.
  const turnstile = process.env.TURNSTILE_SITE_KEY ? ' https://challenges.cloudflare.com' : '';
  // Browser error reports go to the Sentry ingest host only when a DSN is configured.
  const sentry = sentryIngestOrigin(process.env.SENTRY_DSN);

  // "Show images" in one email (01-frontend §10): its sandboxed frame inherits this policy, so
  // remote images need it here too. Only for that page load; every other page keeps them blocked.
  const { pathname, searchParams } = request.nextUrl;
  const emailImages = /^\/[^/]+\/inbox\/?$/.test(pathname) && searchParams.has('images');

  const csp = [
    `default-src 'self'`,
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${turnstile}${isDev ? ` 'unsafe-eval'` : ''}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob:${emailImages ? ' https:' : ''}`,
    `font-src 'self'`,
    `connect-src 'self'${sentry ? ` ${sentry}` : ''}${isDev ? ' ws: wss:' : ''}`,
    `frame-src 'self'${turnstile}`,
    `frame-ancestors 'none'`,
    `form-action 'self'`,
    `base-uri 'self'`,
    `object-src 'none'`,
    ...(isDev ? [] : ['upgrade-insecure-requests']),
  ].join('; ');

  const requestId = request.headers.get('x-request-id') ?? crypto.randomUUID();
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('x-request-id', requestId);
  // Lets layouts build `/login?next=...` for the page that was requested.
  requestHeaders.set('x-pathname', request.nextUrl.pathname + request.nextUrl.search);
  requestHeaders.set('content-security-policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('content-security-policy', csp);
  response.headers.set('x-request-id', requestId);
  return response;
}

export const config = {
  matcher: [
    {
      source: '/((?!api/|_next/static|_next/image|favicon.ico|robots.txt|healthz).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
