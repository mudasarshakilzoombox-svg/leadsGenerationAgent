'use client';

import { Button } from '@lga/ui/components/button';
import { Search } from 'lucide-react';
import { type ReactNode } from 'react';
import { type Column, DataTable, LoadMore, type TableSelection } from '@/components/data-table';
import { EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';

export type Initial<T> = { data: T[]; nextCursor: string | null };

/** What a list body needs from `useWorkspaceList`. */
export interface ListQueryState<T> {
  rows: T[];
  isPending: boolean;
  isError: boolean;
  error: unknown;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  refetch: () => unknown;
  fetchNextPage: () => unknown;
}

export function ListBody<T extends { id: string }>({
  query,
  columns,
  caption,
  href,
  empty,
  filtered,
  onClear,
  selection,
}: {
  query: ListQueryState<T>;
  columns: Column<T>[];
  caption: string;
  href?: (row: T) => string;
  empty: ReactNode;
  filtered: boolean;
  onClear: () => void;
  selection?: TableSelection<T>;
}) {
  if (query.isPending) return <TableSkeleton columns={Math.min(columns.length, 6)} />;
  if (query.isError) return <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />;
  if (query.rows.length === 0) {
    return filtered ? (
      <EmptyState
        icon={Search}
        title="No results match your filters"
        description="Try a different search or clear the filters."
        action={
          <Button variant="outline" size="sm" onClick={onClear}>
            Clear filters
          </Button>
        }
      />
    ) : (
      empty
    );
  }
  return (
    <DataTable
      columns={columns}
      rows={query.rows}
      caption={caption}
      {...(href ? { href } : {})}
      {...(selection ? { selection } : {})}
      footer={
        <LoadMore
          hasMore={Boolean(query.hasNextPage)}
          loading={query.isFetchingNextPage}
          onClick={() => void query.fetchNextPage()}
        />
      }
    />
  );
}
