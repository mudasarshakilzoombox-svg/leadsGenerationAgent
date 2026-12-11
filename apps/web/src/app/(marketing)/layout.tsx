import '@/components/site/site.css';
import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { SiteFooter } from '@/components/site/site-footer';
import { SiteHeader } from '@/components/site/site-header';
import { serverEnv } from '@/env';
import { getSessionOrNull } from '@/lib/auth/session';

/** Public pages are indexed in production only; every other environment stays out of search. */
export function generateMetadata(): Metadata {
  const indexed = serverEnv.APP_ENV === 'production';
  return {
    metadataBase: new URL(serverEnv.APP_ORIGIN),
    robots: { index: indexed, follow: indexed },
  };
}

/** Public site (ADR-0061): static content, shared header and footer. */
export default async function MarketingLayout({ children }: { children: ReactNode }) {
  const session = await getSessionOrNull();
  return (
    <div className="flex min-h-dvh flex-col">
      <SiteHeader signedIn={Boolean(session)} />
      <main id="main" tabIndex={-1} className="flex-1 outline-none">
        {children}
      </main>
      <SiteFooter />
    </div>
  );
}
