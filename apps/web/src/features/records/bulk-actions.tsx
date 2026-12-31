'use client';

import { Button } from '@lga/ui/components/button';
import { cn } from '@lga/ui/lib/utils';
import { Ban, RotateCcw, Trash2 } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { ConfirmDialog } from '@/components/states';
import { EnrollButton } from '../enroll-button';
import { useBulk } from './use-bulk';
import { EnrichmentButton } from '../enrichment';
import { useCan } from '@/lib/workspace-context';
import { GridView } from './grid';

/** Bulk actions shared by both grids (verify and enrich: ENR-01 to ENR-04, ADR-0050). */
export function GridBulkActions({
  resource,
  view,
  ids,
  onDone,
  extra,
}: {
  resource: 'contacts' | 'companies';
  view: GridView;
  ids: string[];
  onDone: () => void;
  extra?: ReactNode;
}) {
  const canEdit = useCan('contacts.edit');
  const canDelete = useCan('contacts.delete');
  const [confirm, setConfirm] = useState(false);
  const bulk = useBulk(resource, onDone);
  const noun = resource === 'contacts' ? 'contact' : 'company';
  const count = `${ids.length.toLocaleString('en-US')} ${ids.length === 1 ? noun : resource}`;
  const btn = 'min-h-11 sm:min-h-8';
  if (view === 'deleted') {
    return (
      <Button
        size="sm"
        className={btn}
        disabled={bulk.isPending}
        onClick={() => bulk.mutate({ action: 'restore', ids })}
      >
        <RotateCcw aria-hidden /> Restore
      </Button>
    );
  }
  if (!canEdit) return null;
  return (
    <>
      {extra}
      {view === 'excluded' ? (
        <Button
          size="sm"
          variant="outline"
          className={btn}
          disabled={bulk.isPending}
          onClick={() => bulk.mutate({ action: 'include', ids })}
        >
          Include again
        </Button>
      ) : (
        <Button
          size="sm"
          variant="outline"
          className={btn}
          disabled={bulk.isPending}
          onClick={() => bulk.mutate({ action: 'exclude', ids })}
        >
          <Ban aria-hidden /> Exclude
        </Button>
      )}
      {view !== 'excluded' &&
        (resource === 'contacts' ? (
          <>
            <EnrichmentButton
              kind="verify"
              ids={ids}
              label="Verify"
              size="sm"
              variant="outline"
              className={btn}
              onDone={onDone}
            />
            <EnrichmentButton
              kind="find-email"
              ids={ids}
              size="sm"
              variant="outline"
              className={btn}
              onDone={onDone}
            />
            <EnrollButton
              source={{ kind: 'contacts', contactIds: ids }}
              what={count}
              label="Enroll"
              size="sm"
              variant="outline"
              className={btn}
              onDone={onDone}
            />
          </>
        ) : (
          <>
            <EnrichmentButton
              kind="enrich"
              ids={ids}
              size="sm"
              variant="outline"
              className={btn}
              onDone={onDone}
            />
            <EnrichmentButton
              kind="research"
              ids={ids}
              label="Homepage facts"
              size="sm"
              variant="outline"
              className={btn}
              onDone={onDone}
            />
          </>
        ))}
      {canDelete && (
        <Button
          size="sm"
          variant="outline"
          className={cn(btn, 'text-destructive-text')}
          onClick={() => setConfirm(true)}
        >
          <Trash2 aria-hidden /> Delete
        </Button>
      )}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Delete ${count}?`}
        consequence={
          resource === 'companies'
            ? 'The companies and their contacts are hidden everywhere. You can restore them from "Recently deleted" for 30 days; after that they are deleted permanently.'
            : 'They are hidden everywhere. You can restore them from "Recently deleted" for 30 days; after that they are deleted permanently.'
        }
        confirmLabel={`Delete ${count}`}
        pending={bulk.isPending}
        onConfirm={() =>
          bulk.mutate({ action: 'delete', ids }, { onSuccess: () => setConfirm(false) })
        }
      />
    </>
  );
}
