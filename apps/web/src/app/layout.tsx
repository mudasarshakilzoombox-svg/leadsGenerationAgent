import '@lga/ui/globals.css';
import { APP_NAME } from '@lga/shared';
import { GeistSans } from 'geist/font/sans';
import localFont from 'next/font/local';
import type { Metadata, Viewport } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { serverEnv } from '@/env';
import { SENTRY_META } from '@/lib/observability/sentry-options';
import { RootProviders } from '@/lib/root-providers';

// Every page renders per request: the CSP nonce must be applied to Next's inline scripts,
// and tenant data must never be cached (01-frontend §4).
export const dynamic = 'force-dynamic';

// The package's own export preloads its 70 KB on every page; few show any monospace text.
const geistMono = localFont({
  src: '../../node_modules/geist/dist/fonts/geist-mono/GeistMono-Variable.woff2',
  variable: '--font-geist-mono',
  weight: '100 900',
  preload: false,
  adjustFontFallback: false,
});

export const metadata: Metadata = {
  title: { default: APP_NAME, template: `%s · ${APP_NAME}` },
  description: 'AI lead generation and outreach.',
  robots: { index: false, follow: false },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#fcfcfc' },
    { media: '(prefers-color-scheme: dark)', color: '#141417' },
  ],
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const nonce = (await headers()).get('x-nonce') ?? undefined;
  return (
    // next-themes sets the theme class before paint; the attribute differs from the server render.
    <html
      lang="en"
      className={`${GeistSans.variable} ${geistMono.variable}`}
      suppressHydrationWarning
    >
      {serverEnv.SENTRY_DSN && (
        <head>
          {/* Runtime Sentry config for instrumentation-client.ts (the DSN is a public key). */}
          <meta
            name={SENTRY_META}
            content={JSON.stringify({
              dsn: serverEnv.SENTRY_DSN,
              release: serverEnv.RELEASE,
              environment: serverEnv.APP_ENV,
            })}
          />
        </head>
      )}
      <body className="min-h-dvh bg-background font-sans text-foreground antialiased">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-[100] focus:rounded-md focus:bg-background focus:px-3 focus:py-2 focus:shadow"
        >
          Skip to content
        </a>
        <RootProviders nonce={nonce} supportEmail={serverEnv.SUPPORT_EMAIL ?? null}>
          {children}
        </RootProviders>
      </body>
    </html>
  );
}
