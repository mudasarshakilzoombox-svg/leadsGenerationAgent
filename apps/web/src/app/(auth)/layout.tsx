import '@/components/site/site.css';
import { APP_NAME } from '@lga/shared';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { LogoMark } from '@/components/shell/logo';
import { AuthShowcase } from '@/components/site/auth-showcase';
import { DataProviders } from '@/lib/data-providers';

/**
 * Public auth pages: the form on one side, a dark animated product panel on the other (wide
 * screens only). On phones the form stands alone.
 */
export default function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="grid min-h-dvh lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
      <div className="relative flex min-h-dvh flex-col">
        <div
          aria-hidden
          className="pointer-events-none absolute inset-x-0 top-0 h-80 bg-[radial-gradient(ellipse_70%_60%_at_20%_0%,color-mix(in_oklch,var(--brand)_10%,transparent),transparent_70%)]"
        />
        <header className="relative flex h-16 items-center px-5 sm:px-10">
          <Link
            href="/"
            className="flex min-h-11 items-center gap-2.5 rounded-md font-semibold tracking-tight focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <LogoMark />
            {APP_NAME}
          </Link>
        </header>
        <main
          id="main"
          className="relative flex flex-1 items-start justify-center px-5 pt-8 pb-12 sm:items-center sm:px-10 sm:pt-0"
        >
          <div className="w-full max-w-sm">
            <DataProviders>{children}</DataProviders>
          </div>
        </main>
        <footer className="relative flex flex-wrap items-center justify-center gap-x-5 gap-y-1 px-5 pb-6 text-xs text-muted-foreground sm:justify-between sm:px-10">
          <p>B2B prospecting and outreach from your own mailboxes.</p>
          <nav aria-label="Legal" className="flex gap-4">
            <Link
              href="/privacy"
              className="inline-flex min-h-11 min-w-11 items-center justify-center hover:text-foreground"
            >
              Privacy
            </Link>
            <Link
              href="/terms"
              className="inline-flex min-h-11 min-w-11 items-center justify-center hover:text-foreground"
            >
              Terms
            </Link>
            <Link
              href="/contact"
              className="inline-flex min-h-11 min-w-11 items-center justify-center hover:text-foreground"
            >
              Contact
            </Link>
          </nav>
        </footer>
      </div>

      <aside
        aria-label="How it works"
        className="dark relative isolate hidden overflow-hidden bg-background p-3 text-foreground lg:block"
      >
        <div className="relative flex h-full flex-col justify-between overflow-hidden rounded-3xl border bg-[oklch(0.18_0.006_285.9)] px-12 py-14 xl:px-16">
          <div aria-hidden className="mk-glow absolute inset-0 -z-10" />
          <div aria-hidden className="mk-grid absolute inset-0 -z-10" />
          <div className="mk-rise max-w-md" style={{ ['--mk-delay' as string]: '120ms' }}>
            <p className="text-sm font-medium text-brand-text">From your website to a sent email</p>
            <p className="mt-4 text-4xl leading-[1.1] font-semibold tracking-[-0.035em] text-balance xl:text-[2.75rem]">
              Every first email, approved by you.
            </p>
            <p className="mt-4 text-base leading-relaxed text-muted-foreground">
              Verified leads, drafts built on real facts, and sending from your own mailbox at a
              human pace.
            </p>
          </div>
          <div className="mk-rise mt-12" style={{ ['--mk-delay' as string]: '260ms' }}>
            <AuthShowcase />
          </div>
        </div>
      </aside>
    </div>
  );
}
