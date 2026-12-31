'use client';

import { ContactItemSchema, type MeetingItem, MeetingItemSchema, Page } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { useMutation, useQuery } from '@tanstack/react-query';
import { CalendarPlus, Loader2 } from 'lucide-react';
import { type ComponentProps, useState } from 'react';
import { toast } from 'sonner';
import { SearchInput } from '@/components/data';
import { ConfirmDialog, ErrorPanel } from '@/components/states';
import { api, toQuery } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { MeetingTarget, useMeetingSaved } from './use-meeting';
import { lazyDialog } from '@/components/lazy-dialog';

const MeetingDialog = lazyDialog(() => import('./meeting-dialog').then((m) => m.MeetingDialog));

/** "Log meeting" for one person; hidden without `meetings.manage`. */
export function LogMeetingButton({
  target,
  ...button
}: { target: MeetingTarget } & Omit<ComponentProps<typeof Button>, 'onClick'>) {
  const canManage = useCan('meetings.manage');
  const [open, setOpen] = useState(false);
  if (!canManage) return null;
  return (
    <>
      <Button {...button} onClick={() => setOpen(true)}>
        <CalendarPlus aria-hidden /> Log meeting
      </Button>
      {open && <MeetingDialog open onOpenChange={setOpen} target={target} />}
    </>
  );
}

/** Change and cancel for a meeting that is still on. */
export function MeetingActions({ meeting }: { meeting: MeetingItem }) {
  const { base } = useWorkspace();
  const canManage = useCan('meetings.manage');
  const saved = useMeetingSaved();
  const [open, setOpen] = useState<'edit' | 'cancel' | null>(null);
  const cancel = useMutation({
    mutationFn: () =>
      api(`${base}/meetings/${meeting.id}/cancel`, MeetingItemSchema, {
        method: 'POST',
        headers: { 'if-match': `W/"${meeting.rowVersion}"` },
      }),
    onSuccess: () => {
      toast.success('Meeting canceled.');
      setOpen(null);
    },
    onError: (e) => toast.error(errorMessage(e)),
    // Also after an error: someone else may have changed it.
    onSettled: saved,
  });
  if (!canManage || !meeting.contact) return null;
  const who = meeting.contact.fullName ?? meeting.contact.email ?? 'contact';
  const small = { size: 'sm', variant: 'ghost', className: 'min-h-11 sm:min-h-8' } as const;
  return (
    <span className="flex flex-wrap gap-1">
      <Button {...small} aria-label={`Change meeting with ${who}`} onClick={() => setOpen('edit')}>
        Change
      </Button>
      <Button
        {...small}
        aria-label={`Cancel meeting with ${who}`}
        onClick={() => setOpen('cancel')}
      >
        Cancel
      </Button>
      {open === 'edit' && (
        <MeetingDialog
          open
          onOpenChange={() => setOpen(null)}
          target={{ contactId: meeting.contact.id }}
          meeting={meeting}
        />
      )}
      <ConfirmDialog
        open={open === 'cancel'}
        onOpenChange={(o) => !o && setOpen(null)}
        title="Cancel this meeting?"
        consequence="The lead goes back to its earlier stage and the meeting no longer counts in reports. Stopped sequences stay stopped, and nobody is told: cancel it in your calendar too."
        confirmLabel="Cancel meeting"
        pending={cancel.isPending}
        onConfirm={() => cancel.mutate()}
      />
    </span>
  );
}

/** On the Meetings page there is no person yet: choose one, then fill in the meeting. */
export function LogMeetingForAnyone() {
  const { base, membership } = useWorkspace();
  const canManage = useCan('meetings.manage');
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [contactId, setContactId] = useState<string | null>(null);
  const contacts = useQuery({
    queryKey: ['ws', membership.workspace.id, 'meeting-contacts', q],
    queryFn: () => api(`${base}/contacts${toQuery({ q, limit: 8 })}`, Page(ContactItemSchema)),
    enabled: open && contactId === null,
  });
  if (!canManage) return null;
  const close = () => {
    setOpen(false);
    setContactId(null);
    setQ('');
  };
  const rows = contacts.data?.data ?? [];
  return (
    <>
      <Button className="min-h-11 sm:min-h-9" onClick={() => setOpen(true)}>
        <CalendarPlus aria-hidden /> Log meeting
      </Button>
      {contactId ? (
        <MeetingDialog open onOpenChange={close} target={{ contactId }} />
      ) : (
        <Dialog open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Who is the meeting with?</DialogTitle>
              <DialogDescription>Choose one of your contacts.</DialogDescription>
            </DialogHeader>
            <SearchInput value={q} onChange={setQ} placeholder="Search by name or email" />
            {contacts.isPending ? (
              <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
                <Loader2 className="size-4 animate-spin" aria-hidden /> Searching…
              </p>
            ) : contacts.isError ? (
              <ErrorPanel error={contacts.error} onRetry={() => void contacts.refetch()} />
            ) : rows.length === 0 ? (
              <p className="text-sm text-muted-foreground" role="status">
                {q ? 'No contact matches.' : 'You have no contacts yet. Add one first.'}
              </p>
            ) : (
              <ul aria-label="Contacts" className="divide-y rounded-lg border">
                {rows.map((c) => (
                  <li key={c.id}>
                    <button
                      type="button"
                      onClick={() => setContactId(c.id)}
                      className="flex min-h-11 w-full flex-col justify-center px-3 py-2 text-left hover:bg-muted"
                    >
                      <span className="w-full truncate text-sm font-medium">
                        {c.fullName ?? c.email ?? 'Unnamed contact'}
                      </span>
                      <span className="w-full truncate text-xs text-muted-foreground">
                        {[c.title, c.company?.name].filter(Boolean).join(' at ') || c.email}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
