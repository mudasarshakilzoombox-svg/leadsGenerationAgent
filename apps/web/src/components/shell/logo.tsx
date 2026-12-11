import { cn } from '@lga/ui/lib/utils';

/** The product mark: an "L" on a rounded tile with the emerald dot. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" className={cn('size-7 shrink-0', className)} aria-hidden>
      <rect width="32" height="32" rx="7" className="fill-foreground" />
      <path d="M9 22V10h3v9.5h6V22z" className="fill-background" />
      <circle cx="22.5" cy="11.5" r="2.5" fill="#34d399" />
    </svg>
  );
}
