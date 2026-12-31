import { APP_NAME } from '@lga/shared';
import Link from 'next/link';
import { LogoMark } from '@/components/shell/logo';
import { serverEnv } from '@/env';
import { SITE_FOOTER } from './site-config';

/** Dark column footer shared by every public page. */
export function SiteFooter() {
  return (
    <footer className="dark border-t bg-background text-foreground">
      <div className="mx-auto grid grid-cols-1 max-w-7xl gap-12 px-5 py-16 sm:px-8 lg:grid-cols-[1.4fr_repeat(3,1fr)]">
        <div className="max-w-xs space-y-4">
          <Link href="/" className="flex min-h-11 items-center gap-2.5 font-semibold">
            <LogoMark />
            {APP_NAME}
          </Link>
          <p className="text-sm leading-relaxed text-muted-foreground">
            Prospecting and outreach for B2B teams, sent from your own mailboxes after you approve
            each email.
          </p>
          {serverEnv.SUPPORT_EMAIL && (
            <a
              href={`mailto:${serverEnv.SUPPORT_EMAIL}`}
              className="inline-flex min-h-11 items-center text-sm text-foreground underline-offset-4 hover:underline"
            >
              {serverEnv.SUPPORT_EMAIL}
            </a>
          )}
        </div>
        {SITE_FOOTER.map((column) => (
          <div key={column.title}>
            <h2 className="text-sm font-medium text-foreground">{column.title}</h2>
            <ul className="mt-4 space-y-1">
              {column.links.map((link) => (
                <li key={link.href}>
                  <Link
                    href={link.href}
                    className="inline-flex min-h-11 min-w-11 items-center text-sm text-muted-foreground transition-colors hover:text-foreground sm:min-h-9"
                  >
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="border-t">
        <div className="mx-auto flex max-w-7xl flex-col gap-2 px-5 py-6 text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-8">
          <p>
            © {new Date().getFullYear()} {APP_NAME}
          </p>
          <p>Cold email only to business addresses, only from your own mailboxes.</p>
        </div>
      </div>
    </footer>
  );
}
