'use client';

import {
  type AddListMembersResult,
  AddListMembersResultSchema,
  LeadListItemSchema,
  LeadListSchema,
  Page,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Input } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ListChecks } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';
import { Field, SubmitButton } from '@/components/forms';
import { ErrorPanel, TableSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';
import { useActiveIcps } from './filters';
import { plural } from './selection';

// ------------------------------------------------------------------ add to list

const NEW_LIST = '__new__';

/**
 * Owner decision 2026-12-03: from Contacts, pick a list (or create one) and an ICP; contacts
 * without a lead for that ICP get one. From Find Leads, leads are added directly.
 */
export function AddToListDialog({
  open,
  onOpenChange,
  target,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: { contactIds: string[] } | { leadIds: string[] };
  onDone: () => void;
}) {
  const { base, href, membership } = useWorkspace();
  const qc = useQueryClient();
  const lists = useQuery({
    queryKey: ['ws', membership.workspace.id, 'lead-lists'],
    queryFn: () => api(`${base}/lead-lists`, Page(LeadListItemSchema)),
    enabled: open,
  });
  const needsIcp = 'contactIds' in target;
  const { icps, query: icpQuery } = useActiveIcps(open && needsIcp);
  const [listId, setListId] = useState('');
  const [newName, setNewName] = useState('');
  const [icpId, setIcpId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const items = lists.data?.data ?? [];
  const creating = listId === NEW_LIST || (listId === '' && items.length === 0);
  const failed = lists.isError ? lists : needsIcp && icpQuery.isError ? icpQuery : null;
  const loading = lists.isPending || (needsIcp && icpQuery.isPending);
  const effectiveIcp = icpId || (icps.length === 1 ? icps[0]!.id : '');
  const count = 'contactIds' in target ? target.contactIds.length : target.leadIds.length;

  const add = useMutation({
    mutationFn: async (): Promise<{ result: AddListMembersResult; name: string }> => {
      let id = listId;
      let name = items.find((l) => l.id === listId)?.name ?? '';
      if (creating) {
        const created = await api(`${base}/lead-lists`, LeadListSchema, {
          method: 'POST',
          body: { name: newName.trim() },
        });
        id = created.id;
        name = created.name;
      }
      const result = await api(`${base}/lead-lists/${id}/members`, AddListMembersResultSchema, {
        method: 'POST',
        body: needsIcp ? { contactIds: target.contactIds, icpId: effectiveIcp } : target,
      });
      return { result, name };
    },
    onSuccess: ({ result, name }) => {
      const parts = [`${plural(result.added, 'lead')} added to ${name}.`];
      if (result.leadsCreated) parts.push(`${plural(result.leadsCreated, 'new lead')} created.`);
      if (result.alreadyInList) parts.push(`${result.alreadyInList} already in the list.`);
      if (result.skipped)
        parts.push(`${result.skipped} excluded, suppressed or deleted, not added.`);
      toast.success(parts.join(' '));
      void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
      onOpenChange(false);
      setListId('');
      setNewName('');
      onDone();
    },
    onError: (e) => setError(errorMessage(e)),
  });

  const valid =
    (creating ? newName.trim().length > 0 : Boolean(listId)) && (!needsIcp || effectiveIcp);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add {plural(count, needsIcp ? 'contact' : 'lead')} to a list</DialogTitle>
          <DialogDescription>
            Lists hold leads: a contact becomes a lead for the ICP you choose.
          </DialogDescription>
        </DialogHeader>
        {failed ? (
          <ErrorPanel error={failed.error} onRetry={() => void failed.refetch()} />
        ) : loading ? (
          <TableSkeleton rows={2} columns={1} />
        ) : (
          <form
            method="post"
            noValidate
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              if (valid) add.mutate();
            }}
          >
            <Field label="List">
              {(p) => (
                <Select value={creating ? NEW_LIST : listId} onValueChange={setListId}>
                  <SelectTrigger id={p.id} className="min-h-11 w-full sm:min-h-9">
                    <SelectValue placeholder="Choose a list" />
                  </SelectTrigger>
                  <SelectContent>
                    {items.map((l) => (
                      <SelectItem key={l.id} value={l.id}>
                        {l.name} ({l.membersCount})
                      </SelectItem>
                    ))}
                    <SelectItem value={NEW_LIST}>New list…</SelectItem>
                  </SelectContent>
                </Select>
              )}
            </Field>
            {creating && (
              <Field label="New list name">
                {(p) => (
                  <Input
                    {...p}
                    maxLength={100}
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                  />
                )}
              </Field>
            )}
            {needsIcp &&
              (icps.length === 0 ? (
                <p className="rounded-md border bg-muted/50 p-3 text-sm text-muted-foreground">
                  Activate an ICP first: contacts join lists as leads for an ICP.{' '}
                  <Link className="underline" href={href('icp')}>
                    Open Project docs
                  </Link>
                </p>
              ) : (
                <Field label="ICP" hint="Contacts without a lead for this ICP get one.">
                  {(p) => (
                    <Select value={effectiveIcp} onValueChange={setIcpId}>
                      <SelectTrigger id={p.id} className="min-h-11 w-full sm:min-h-9">
                        <SelectValue placeholder="Choose an ICP" />
                      </SelectTrigger>
                      <SelectContent>
                        {icps.map((i) => (
                          <SelectItem key={i.id} value={i.id}>
                            {i.name} · {i.profileName}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </Field>
              ))}
            {error && (
              <p role="alert" className="text-sm text-destructive-text">
                {error}
              </p>
            )}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <SubmitButton pending={add.isPending} pendingLabel="Adding…" disabled={!valid}>
                <ListChecks aria-hidden /> Add to list
              </SubmitButton>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
