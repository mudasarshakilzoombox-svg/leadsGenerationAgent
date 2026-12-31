'use client';

import { AddListMembersResultSchema, type LeadItem, type LeadListDetail } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ListChecks, Pencil, Trash2, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { DataTable } from '@/components/data-table';
import { PageHeader } from '@/components/data';
import { ConfirmDialog, EmptyState } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { EnrollButton } from '../enroll-button';
import { BulkBar, SelectToggle, useSelection } from './selection';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { leadColumns } from './lead-columns';
import { lazyDialog } from '@/components/lazy-dialog';

const LeadListDialog = lazyDialog(() => import('./list-dialog').then((m) => m.LeadListDialog));

const RemovedCountSchema = z.object({ removed: z.number().int() });

export function LeadListDetailView({ list }: { list: LeadListDetail }) {
  const { base, href, membership } = useWorkspace();
  const router = useRouter();
  const qc = useQueryClient();
  const canEdit = useCan('contacts.edit');
  const selection = useSelection();
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const ids = [...selection.selected];
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
    router.refresh();
  };
  const putBack = useMutation({
    mutationFn: (leadIds: string[]) =>
      api(`${base}/lead-lists/${list.id}/members`, AddListMembersResultSchema, {
        method: 'POST',
        body: { leadIds },
      }),
    onSuccess: (r) => {
      toast.success(`${r.added} ${r.added === 1 ? 'lead' : 'leads'} back in the list.`);
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (leadIds: string[]) =>
      api(`${base}/lead-lists/${list.id}/members/remove`, RemovedCountSchema, {
        method: 'POST',
        body: { leadIds },
      }),
    onSuccess: (r, leadIds) => {
      toast.success(`${r.removed} ${r.removed === 1 ? 'lead' : 'leads'} removed from the list.`, {
        action: { label: 'Undo', onClick: () => putBack.mutate(leadIds) },
      });
      selection.clear();
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const del = useMutation({
    mutationFn: () => api(`${base}/lead-lists/${list.id}`, null, { method: 'DELETE' }),
    onSuccess: () => {
      toast.success('List deleted. Its leads and contacts are kept.');
      void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
      router.push(href('lead-lists'));
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <div className="space-y-6 pb-44 sm:pb-0">
      <PageHeader
        title={list.name}
        description={list.description ?? `${list.membersCount} leads`}
        back={{ href: href('lead-lists'), label: 'Lead Lists' }}
        actions={
          <>
            {canEdit && (
              <>
                <Button
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  onClick={() => setRenaming(true)}
                >
                  <Pencil aria-hidden /> Rename
                </Button>
                <Button
                  variant="outline"
                  className="min-h-11 text-destructive-text sm:min-h-9"
                  onClick={() => setDeleting(true)}
                >
                  <Trash2 aria-hidden /> Delete
                </Button>
                {list.leads.length > 0 && <SelectToggle selection={selection} />}
              </>
            )}
            {list.leads.length > 0 && (
              <EnrollButton
                source={{ kind: 'list', leadListId: list.id }}
                what="this list"
                label="Enroll list in campaign"
              />
            )}
          </>
        }
      />
      {list.leads.length === 0 ? (
        <EmptyState
          icon={ListChecks}
          title="This list is empty"
          description="Select contacts on the Contacts page and choose Add to list."
          action={
            <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
              <Link href={href('contacts')}>Open Contacts</Link>
            </Button>
          }
        />
      ) : (
        <DataTable
          columns={leadColumns}
          rows={list.leads}
          caption={`Leads in ${list.name}`}
          href={(l) => href(`contacts/${l.contact.id}`)}
          {...(canEdit
            ? {
                selection: {
                  ...selection,
                  label: (l: LeadItem) => l.contact.fullName ?? l.contact.email ?? 'Unnamed lead',
                },
              }
            : {})}
        />
      )}
      <BulkBar count={ids.length} onClear={selection.clear}>
        <Button
          size="sm"
          variant="outline"
          className="min-h-11 sm:min-h-8"
          disabled={remove.isPending}
          onClick={() => remove.mutate(ids)}
        >
          <X aria-hidden /> Remove from list
        </Button>
      </BulkBar>
      <LeadListDialog open={renaming} onOpenChange={setRenaming} list={list} />
      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${list.name}?`}
        consequence="The list is removed. Its leads and contacts are kept."
        confirmLabel="Delete list"
        pending={del.isPending}
        onConfirm={() => del.mutate()}
      />
    </div>
  );
}
