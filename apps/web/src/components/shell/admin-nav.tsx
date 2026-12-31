'use client';

import { cn } from '@lga/ui/lib/utils';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ADMIN_SECTIONS } from '@/features/admin/sections';

export function AdminNav() {
  const pathname = usePathname();
  return (
    <nav aria-label="Platform admin" className="flex-1 space-y-0.5 px-3 py-3">
      {ADMIN_SECTIONS.map((item) => {
        const href = `/admin/${item.slug}`;
        const active = pathname === href || pathname.startsWith(`${href}/`);
        return (
          <Link
            key={item.slug}
            href={href}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'flex h-9 items-center gap-3 rounded-md px-2 text-sm transition-colors',
              active
                ? 'bg-sidebar-accent font-medium text-foreground'
                : 'text-sidebar-foreground hover:bg-sidebar-accent/70',
            )}
          >
            <item.icon className={cn('size-[18px]', active && 'text-brand-text')} aria-hidden />
            {item.label}
          </Link>
        );
      })}
    </nav>
  );
}
