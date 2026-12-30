'use client';

import type { RangeKey } from '@lga/contracts';
import { cn } from '@lga/ui/lib/utils';
import Link from 'next/link';

export const RANGES: ReadonlyArray<{ key: RangeKey; label: string }> = [
  { key: '7d', label: 'Last 7 days' },
  { key: '30d', label: 'Last 30 days' },
  { key: '90d', label: 'Last 90 days' },
];

/** Segmented 7/30/90-day links, so every report can be bookmarked. */
export function RangeSwitch({ value, basePath }: { value: RangeKey; basePath: string }) {
  return (
    <div
      role="group"
      aria-label="Date range"
      className="inline-flex rounded-lg border bg-background p-0.5"
    >
      {RANGES.map((r) => (
        <Link
          key={r.key}
          href={`${basePath}?range=${r.key}`}
          scroll={false}
          aria-current={value === r.key ? 'true' : undefined}
          className={cn(
            'inline-flex min-h-11 items-center rounded-md px-3 text-sm transition-colors sm:min-h-8',
            value === r.key
              ? 'bg-foreground text-background'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          {r.label.replace('Last ', '')}
        </Link>
      ))}
    </div>
  );
}
