'use client';

import { APP_NAME } from '@lga/shared';
import { cn } from '@lga/ui/lib/utils';
import { ArrowRight, Menu, X } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { LogoMark } from '@/components/shell/logo';
import { SiteButton } from './site-button';
import { SITE_NAV } from './site-config';

function useScrolled(offset = 12): boolean {
  const [scrolled, setScrolled] = useState(false);
  useEffect(() => {
    const update = () => setScrolled(window.scrollY > offset);
    update();
    window.addEventListener('scroll', update, { passive: true });
    return () => window.removeEventListener('scroll', update);
  }, [offset]);
  return scrolled;
}

/** Fixed site header. Over the landing page's dark hero it starts transparent and dark-toned. */
export function SiteHeader({ signedIn }: { signedIn: boolean }) {
  const pathname = usePathname();
  const scrolled = useScrolled();
  // The menu belongs to the page it was opened on, so navigating closes it.
  const [openOn, setOpenOn] = useState<string | null>(null);
  const open = openOn === pathname;
  const setOpen = (value: boolean) => setOpenOn(value ? pathname : null);
  const overlay = pathname === '/' && !scrolled && !open;
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setOpenOn(null);
    document.addEventListener('keydown', onKey);
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = overflow;
    };
  }, [open]);

  const isActive = (href: string) => !href.includes('#') && pathname === href;

  return (
    <>
      <header
        className={cn(
          'fixed inset-x-0 top-0 z-50 transition-[background-color,border-color,backdrop-filter] duration-300',
          overlay
            ? 'dark border-b border-transparent bg-transparent text-foreground'
            : 'border-b border-border/70 bg-background/80 backdrop-blur-xl supports-[backdrop-filter]:bg-background/70',
        )}
      >
        <div className="mx-auto flex h-16 max-w-7xl items-center gap-6 px-5 sm:px-8">
          <Link
            href="/"
            className="flex min-h-11 items-center gap-2.5 rounded-md font-semibold tracking-tight focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <LogoMark className="size-7 transition-transform duration-300 hover:rotate-[-6deg]" />
            <span>{APP_NAME}</span>
          </Link>

          <nav aria-label="Main" className="ml-auto hidden lg:block">
            <ul className="flex items-center gap-1">
              {SITE_NAV.map((item) => (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    aria-current={isActive(item.href) ? 'page' : undefined}
                    className={cn(
                      'group relative inline-flex h-10 items-center rounded-md px-3 text-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none',
                      isActive(item.href) && 'text-foreground',
                    )}
                  >
                    {item.label}
                    <span
                      aria-hidden
                      className={cn(
                        'absolute inset-x-3 bottom-1.5 h-px origin-left scale-x-0 bg-current transition-transform duration-300 group-hover:scale-x-100',
                        isActive(item.href) && 'scale-x-100',
                      )}
                    />
                  </Link>
                </li>
              ))}
            </ul>
          </nav>

          <div className="ml-auto hidden items-center gap-2 lg:ml-0 lg:flex">
            {signedIn ? (
              <SiteButton href="/app">
                Open app <ArrowRight aria-hidden className="size-4" />
              </SiteButton>
            ) : (
              <>
                <SiteButton href="/login" variant="ghost">
                  Sign in
                </SiteButton>
                <SiteButton href="/signup">Start a free trial</SiteButton>
              </>
            )}
          </div>

          <button
            type="button"
            className="ml-auto inline-flex size-11 items-center justify-center rounded-md text-foreground transition-colors hover:bg-accent focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none lg:hidden"
            aria-expanded={open}
            aria-controls="site-menu"
            aria-label={open ? 'Close menu' : 'Open menu'}
            onClick={() => setOpen(!open)}
          >
            {open ? <X aria-hidden className="size-5" /> : <Menu aria-hidden className="size-5" />}
          </button>
        </div>
      </header>

      {/* Outside the header: its backdrop-filter would make it the containing block of a fixed panel. */}
      <div
        id="site-menu"
        hidden={!open}
        className="fixed inset-x-0 top-16 bottom-0 z-40 overflow-y-auto bg-background lg:hidden"
      >
        <nav aria-label="Menu" className="mx-auto flex max-w-7xl flex-col px-5 pt-4 pb-10 sm:px-8">
          <ul className="divide-y">
            {SITE_NAV.map((item, i) => (
              <li
                key={item.href}
                className="mk-rise"
                style={{ ['--mk-delay' as string]: `${i * 45}ms` }}
              >
                <Link
                  href={item.href}
                  onClick={() => setOpen(false)}
                  aria-current={isActive(item.href) ? 'page' : undefined}
                  className="flex min-h-14 items-center justify-between text-xl font-medium tracking-tight"
                >
                  {item.label}
                  <ArrowRight aria-hidden className="size-5 text-muted-foreground" />
                </Link>
              </li>
            ))}
          </ul>
          <div className="mt-8 grid gap-3">
            {signedIn ? (
              <SiteButton href="/app" size="lg">
                Open app
              </SiteButton>
            ) : (
              <>
                <SiteButton href="/signup" size="lg">
                  Start a free trial
                </SiteButton>
                <SiteButton href="/login" size="lg" variant="outline">
                  Sign in
                </SiteButton>
              </>
            )}
          </div>
        </nav>
      </div>
    </>
  );
}
