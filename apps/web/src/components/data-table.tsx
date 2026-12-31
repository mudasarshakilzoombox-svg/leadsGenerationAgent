'use client';

// Data display building blocks (01-frontend §9, PRD §10.3): one column definition drives the
// desktop table (priority columns per breakpoint) and the mobile card list.
import { Button } from '@lga/ui/components/button';
import { Checkbox } from '@lga/ui/components/checkbox';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@lga/ui/components/misc';
import { cn } from '@lga/ui/lib/utils';
import { ChevronRight, Loader2 } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Fragment, isValidElement, type ReactNode } from 'react';

export interface Column<T> {
  key: string;
  header: string;
  cell: (row: T) => ReactNode;
  /** 1: always (and on cards), 2: from `md`, 3: from `lg`. */
  priority?: 1 | 2 | 3;
  align?: 'left' | 'right';
  /** Role of the field on the mobile card. */
  mobile?: 'title' | 'subtitle' | 'meta' | 'hidden';
}

/** Nothing to show, also when a cell wraps its dash in a styled element. */
function isBlank(node: ReactNode): boolean {
  if (isValidElement<{ children?: ReactNode }>(node)) return node.props.children === '—';
  return node === null || node === undefined || node === '' || node === '—';
}

const priorityClass = { 1: '', 2: 'hidden md:table-cell', 3: 'hidden lg:table-cell' } as const;

/** Opt-in row selection for bulk actions (ADR-0049). */
export interface TableSelection<T> {
  selected: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onTogglePage: (ids: string[], checked: boolean) => void;
  /** Mobile: cards show checkboxes only in "Select" mode (tapping a card still opens it). */
  mobileActive: boolean;
  /** Accessible name of a row's checkbox, e.g. the contact's name. */
  label: (row: T) => string;
}

export function DataTable<T extends { id: string }>({
  columns,
  rows,
  href,
  caption,
  footer,
  selection,
}: {
  columns: Column<T>[];
  rows: T[];
  href?: (row: T) => string;
  caption: string;
  footer?: ReactNode;
  selection?: TableSelection<T>;
}) {
  const router = useRouter();
  const title = columns.find((c) => c.mobile === 'title') ?? columns[0]!;
  const subtitle = columns.find((c) => c.mobile === 'subtitle');
  const meta = columns.filter((c) => c.mobile === 'meta');
  const rest = columns.filter((c) => c !== title && c !== subtitle && !meta.includes(c));
  const pageIds = rows.map((r) => r.id);
  const selectedOnPage = selection ? pageIds.filter((id) => selection.selected.has(id)).length : 0;

  return (
    <div className="space-y-3">
      {/* Desktop and tablet: table, scrolls inside its own container only. */}
      <div className="hidden overflow-hidden rounded-lg border bg-card sm:block">
        {/* The table scrolls in its own box, so its header stays in view (PRD §9.2, §10.3). */}
        <Table
          containerClassName="overflow-auto lg:max-h-[calc(100dvh-6rem)]"
          scrollLabel={href || selection ? undefined : caption}
        >
          <caption className="sr-only">{caption}</caption>
          <TableHeader className="sticky top-0 z-10 bg-muted">
            <TableRow className="hover:bg-transparent">
              {selection && (
                <TableHead scope="col" className="w-10">
                  <Checkbox
                    aria-label="Select all on this page"
                    checked={rows.length > 0 && selectedOnPage === rows.length}
                    indeterminate={selectedOnPage > 0 && selectedOnPage < rows.length}
                    onChange={(e) => selection.onTogglePage(pageIds, e.target.checked)}
                  />
                </TableHead>
              )}
              {columns.map((c, i) => (
                <TableHead
                  key={c.key}
                  scope="col"
                  className={cn(
                    priorityClass[c.priority ?? 1],
                    c.align === 'right' && 'text-right',
                    i === 0 && 'lg:sticky lg:left-0 lg:z-10 lg:bg-muted',
                  )}
                >
                  {c.header}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <TableRow
                key={row.id}
                className={cn(href && 'cursor-pointer')}
                data-state={selection?.selected.has(row.id) ? 'selected' : undefined}
                onClick={href ? () => router.push(href(row)) : undefined}
              >
                {selection && (
                  <TableCell className="w-10" onClick={(e) => e.stopPropagation()}>
                    <Checkbox
                      aria-label={`Select ${selection.label(row)}`}
                      checked={selection.selected.has(row.id)}
                      onChange={() => selection.onToggle(row.id)}
                    />
                  </TableCell>
                )}
                {columns.map((c, i) => (
                  <TableCell
                    key={c.key}
                    className={cn(
                      priorityClass[c.priority ?? 1],
                      c.align === 'right' && 'text-right tabular',
                      i === 0 && 'max-w-64 truncate font-medium lg:sticky lg:left-0 lg:bg-card',
                    )}
                  >
                    {i === 0 && href ? (
                      <Link
                        href={href(row)}
                        className="hover:underline focus-visible:underline"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {c.cell(row)}
                      </Link>
                    ) : (
                      c.cell(row)
                    )}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>

      {/* Mobile: cards with the 3-4 most important fields. */}
      <ul className="space-y-2 sm:hidden" aria-label={caption}>
        {rows.map((row) => {
          // A table cell needs its dash; a card just leaves an empty field out.
          const line = subtitle?.cell(row);
          const details = meta
            .map((m) => ({ key: m.key, header: m.header, value: m.cell(row) }))
            .filter((m) => !isBlank(m.value));
          const body = (
            <>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="truncate font-medium">{title.cell(row)}</div>
                {!isBlank(line) && (
                  <div className="truncate text-sm text-muted-foreground">{line}</div>
                )}
                {details.length > 0 && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    {details.map((m) => (
                      <span key={m.key} className="inline-flex items-center gap-1">
                        <span className="sr-only">{m.header}:</span>
                        {m.value}
                      </span>
                    ))}
                  </div>
                )}
              </div>
              {href && (
                <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              )}
            </>
          );
          const checked = selection?.selected.has(row.id) ?? false;
          return (
            <li key={row.id} className="flex items-stretch gap-2">
              {selection?.mobileActive && (
                <label
                  className={cn(
                    'flex w-11 shrink-0 cursor-pointer items-center justify-center rounded-lg border',
                    checked ? 'border-brand bg-brand-soft' : 'bg-card',
                  )}
                >
                  <Checkbox
                    className="size-5"
                    aria-label={`Select ${selection.label(row)}`}
                    checked={checked}
                    onChange={() => selection.onToggle(row.id)}
                  />
                </label>
              )}
              {href ? (
                <Link
                  href={href(row)}
                  className={cn(
                    'flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-lg border bg-card p-3 active:bg-muted',
                    checked && 'border-brand',
                  )}
                >
                  {body}
                </Link>
              ) : (
                <div className="min-w-0 flex-1 rounded-lg border bg-card p-3">
                  <div className="flex items-center gap-3">{body}</div>
                  {/* No page to open: the other columns are here (PRD §10.3). */}
                  {rest.length > 0 && (
                    <details className="mt-1 text-sm">
                      <summary className="flex min-h-11 cursor-pointer items-center text-muted-foreground">
                        More
                      </summary>
                      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5">
                        {rest.map((c) => (
                          <Fragment key={c.key}>
                            <dt className="text-muted-foreground">{c.header}</dt>
                            <dd className="min-w-0 break-words">{c.cell(row)}</dd>
                          </Fragment>
                        ))}
                      </dl>
                    </details>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {footer}
    </div>
  );
}

export function LoadMore({
  hasMore,
  loading,
  onClick,
}: {
  hasMore: boolean;
  loading: boolean;
  onClick: () => void;
}) {
  if (!hasMore) return null;
  return (
    <div className="flex justify-center">
      <Button variant="outline" onClick={onClick} disabled={loading}>
        {loading && <Loader2 className="animate-spin" aria-hidden />}
        {loading ? 'Loading…' : 'Load more'}
      </Button>
    </div>
  );
}
