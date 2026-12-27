import { cn } from '@lga/ui/lib/utils';
import Link from 'next/link';
import type { ReactNode } from 'react';

type Variant = 'solid' | 'outline' | 'ghost' | 'brand';
type Size = 'md' | 'lg';

/** Pill link-button used across the public site (one button system: solid, brand, outline, ghost). */
export function SiteButton({
  href,
  children,
  variant = 'solid',
  size = 'md',
  className,
}: {
  href: string;
  children: ReactNode;
  variant?: Variant;
  size?: Size;
  className?: string;
}) {
  return (
    <Link href={href} className={cn(siteButtonClass(variant, size), className)}>
      {children}
    </Link>
  );
}

export function siteButtonClass(variant: Variant = 'solid', size: Size = 'md') {
  return cn(
    'group/btn inline-flex shrink-0 items-center justify-center gap-2 rounded-full font-medium whitespace-nowrap transition-[transform,background-color,box-shadow,color] duration-200 select-none hover:-translate-y-px active:translate-y-0 active:scale-[0.98] focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none',
    size === 'md' ? 'h-11 px-5 text-sm lg:h-10' : 'h-12 px-6 text-[15px]',
    variant === 'solid' &&
      'bg-foreground text-background shadow-sm hover:shadow-md hover:shadow-foreground/10',
    variant === 'brand' &&
      'bg-brand text-zinc-950 shadow-[0_8px_30px_-8px] shadow-brand/60 hover:shadow-[0_10px_36px_-6px] hover:shadow-brand/70',
    variant === 'outline' && 'border bg-background/40 text-foreground hover:bg-accent',
    variant === 'ghost' && 'text-foreground hover:bg-accent',
  );
}
