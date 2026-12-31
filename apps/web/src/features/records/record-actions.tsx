'use client';

import { Button } from '@lga/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@lga/ui/components/dropdown-menu';
import { MoreHorizontal, Pencil } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ConfirmDialog } from '@/components/states';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { useBulk } from './use-bulk';

/**
 * Actions on a contact or company page: edit, exclude / include, delete (Owners and Admins).
 * A deleted record goes to "Recently deleted" for 30 days.
 */
export function RecordActions({
  resource,
  id,
  name,
  excluded,
  onEdit,
}: {
  resource: 'contacts' | 'companies';
  id: string;
  name: string;
  excluded: boolean;
  onEdit: () => void;
}) {
  const { href } = useWorkspace();
  const router = useRouter();
  const canEdit = useCan('contacts.edit');
  const canDelete = useCan('contacts.delete');
  const [confirm, setConfirm] = useState(false);
  const bulk = useBulk(resource, () => undefined);
  if (!canEdit) return null;
  const noun = resource === 'contacts' ? 'contact' : 'company';
  return (
    <>
      <Button variant="outline" className="min-h-11 sm:min-h-9" onClick={onEdit}>
        <Pencil aria-hidden /> Edit
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            className="min-h-11 min-w-11 sm:min-h-9"
            aria-label="More actions"
          >
            <MoreHorizontal aria-hidden />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem
            onSelect={() =>
              bulk.mutate(
                { action: excluded ? 'include' : 'exclude', ids: [id] },
                { onSuccess: () => router.refresh() },
              )
            }
          >
            {excluded ? 'Include again' : `Exclude ${noun}`}
          </DropdownMenuItem>
          {canDelete && (
            <DropdownMenuItem className="text-destructive-text" onSelect={() => setConfirm(true)}>
              Delete {noun}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title={`Delete ${name}?`}
        consequence={
          resource === 'companies'
            ? 'The company and its contacts are hidden everywhere. You can restore them from "Recently deleted" for 30 days; after that they are deleted permanently.'
            : 'The contact is hidden everywhere. You can restore it from "Recently deleted" for 30 days; after that it is deleted permanently.'
        }
        confirmLabel={`Delete ${noun}`}
        pending={bulk.isPending}
        onConfirm={() =>
          bulk.mutate(
            { action: 'delete', ids: [id] },
            {
              onSuccess: () => {
                setConfirm(false);
                router.push(href(resource));
              },
            },
          )
        }
      />
    </>
  );
}
