'use client';

// Logging, changing and canceling a meeting (PRD MTG-02, ADR-0067). One dialog, opened from a
// conversation, a contact and the Meetings page. It says which sequences stop before you save.
import {
  ContactItemSchema,
  type MeetingForm,
  MeetingFormSchema,
  type MeetingItem,
  MeetingItemSchema,
  MEETING_NOTES_MAX,
  BookingUrlSchema,
  Page,
  TimezoneSchema,
} from '@lga/contracts';
import { zodResolver } from '@hookform/resolvers/zod';
import { localDate, localTime } from '@lga/shared';
import { Button } from '@lga/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Input, Textarea } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarPlus, Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type ComponentProps, useMemo, useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { SearchInput } from '@/components/data';
import { applyApiError, Field, FormMessage, SubmitButton } from '@/components/forms';
import { ConfirmDialog, ErrorPanel } from '@/components/states';
import { api, idempotencyKey, toQuery } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { formatDate, humanize } from '@/lib/format';
import { timeZones } from '@/lib/timezones';
import { useCan, useWorkspace } from '@/lib/workspace-context';

export type MeetingTarget = { conversationId: string } | { contactId: string };

/** "Mon, Jan 4, 3:00 PM GMT+1", in the time zone the meeting was made in. */
export function meetingWhen(m: Pick<MeetingItem, 'startsAt' | 'timezone'>): string {
  return formatDate(m.startsAt, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
    ...(m.timezone ? { timeZone: m.timezone } : {}),
  });
}

export function useMeetingForm(target: MeetingTarget | null) {
  const { base, membership } = useWorkspace();
  return useQuery({
    queryKey: ['ws', membership.workspace.id, 'meeting-form', target],
    queryFn: () => api(`${base}/meetings/form${toQuery({ ...target })}`, MeetingFormSchema),
    enabled: target !== null,
  });
}

/** Everything a meeting changes: the thread, the lead, the campaign, the lists. */
function useMeetingSaved() {
  const { membership } = useWorkspace();
  const qc = useQueryClient();
  const router = useRouter();
  return () => {
    void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
    router.refresh();
  };
}

const NONE = 'none';
const DURATIONS = [15, 30, 45, 60, 90, 120];

const FormSchema = z.object({
  date: z.iso.date('Choose a date.'),
  time: z.string().regex(/^\d{2}:\d{2}$/, 'Choose a time.'),
  timezone: TimezoneSchema,
  durationMinutes: z.string(),
  leadId: z.string(),
  hostUserId: z.string(),
  meetingUrl: BookingUrlSchema.or(z.literal('')),
  notes: z.string().trim().max(MEETING_NOTES_MAX, `Use at most ${MEETING_NOTES_MAX} characters.`),
});
type Values = z.infer<typeof FormSchema>;
const FIELDS = Object.keys(FormSchema.shape);

const touch = 'min-h-11 w-full sm:min-h-9';

function durationLabel(minutes: number): string {
  if (minutes < 60) return `${minutes} minutes`;
  const hours = minutes / 60;
  return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} ${hours === 1 ? 'hour' : 'hours'}`;
}

export function MeetingDialog({
  open,
  onOpenChange,
  target,
  meeting,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: MeetingTarget;
  /** Set to change this meeting instead of logging a new one. */
  meeting?: MeetingItem;
}) {
  const data = useMeetingForm(open ? target : null);
  const name = data.data?.contact.fullName ?? data.data?.contact.email ?? 'this contact';
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{meeting ? 'Change meeting' : 'Log a meeting'}</DialogTitle>
          <DialogDescription>
            {data.data ? `With ${name}. ` : ''}
            {meeting
              ? 'Nobody is told about the change: update your calendar yourself.'
              : 'This does not send an invitation.'}
          </DialogDescription>
        </DialogHeader>
        {data.isPending ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Loading…
          </p>
        ) : !data.data ? (
          <ErrorPanel message={errorMessage(data.error)} onRetry={() => void data.refetch()} />
        ) : (
          <MeetingFields
            data={data.data}
            target={target}
            {...(meeting ? { meeting } : {})}
            onClose={() => onOpenChange(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function MeetingFields({
  data,
  target,
  meeting,
  onClose,
}: {
  data: MeetingForm;
  target: MeetingTarget;
  meeting?: MeetingItem;
  onClose: () => void;
}) {
  const { base, user } = useWorkspace();
  const saved = useMeetingSaved();
  const zone = meeting?.timezone ?? user.timezone ?? data.timezone;
  const zones = useMemo(() => [...new Set([zone, ...timeZones()])], [zone]);
  const minutes = meeting
    ? Math.round((Date.parse(meeting.endsAt) - Date.parse(meeting.startsAt)) / 60_000)
    : 30;
  const durations = [...new Set([...DURATIONS, minutes])].sort((a, b) => a - b);
  // One key per content: a retry after a lost answer cannot log the meeting twice.
  const [attempt, setAttempt] = useState({ content: '', key: '' });
  const form = useForm<Values>({
    resolver: zodResolver(FormSchema),
    defaultValues: {
      date: meeting ? localDate(new Date(meeting.startsAt), zone) : '',
      time: meeting ? localTime(new Date(meeting.startsAt), zone) : '',
      timezone: zone,
      durationMinutes: String(minutes),
      leadId: data.defaultLeadId ?? NONE,
      hostUserId: meeting ? (meeting.hostUserId ?? NONE) : user.id,
      meetingUrl: meeting?.meetingUrl ?? '',
      notes: meeting?.notes ?? '',
    },
  });
  const { errors } = form.formState;
  const others = data.meetings.filter((m) => m.id !== meeting?.id);

  const submit = form.handleSubmit(async (v) => {
    const common = {
      date: v.date,
      time: v.time,
      timezone: v.timezone,
      durationMinutes: Number(v.durationMinutes),
      hostUserId: v.hostUserId === NONE ? null : v.hostUserId,
      meetingUrl: v.meetingUrl || null,
      notes: v.notes || null,
    };
    try {
      if (meeting) {
        const { dirtyFields } = form.formState;
        const body = Object.fromEntries(
          Object.entries(common).filter(([key]) => dirtyFields[key as keyof Values]),
        );
        if (Object.keys(body).length === 0) return onClose();
        await api(`${base}/meetings/${meeting.id}`, MeetingItemSchema, {
          method: 'PATCH',
          body,
          headers: { 'if-match': `W/"${meeting.rowVersion}"` },
        });
        toast.success('Meeting changed.');
      } else {
        const body = { ...target, ...common, leadId: v.leadId === NONE ? null : v.leadId };
        const content = JSON.stringify(body);
        const key = attempt.content === content ? attempt.key : idempotencyKey();
        setAttempt({ content, key });
        await api(`${base}/meetings`, MeetingItemSchema, {
          method: 'POST',
          body,
          headers: { 'idempotency-key': key },
        });
        toast.success(
          data.sequences.length > 0
            ? 'Meeting logged. Outreach to this person stopped.'
            : 'Meeting logged.',
        );
      }
      saved();
      onClose();
    } catch (error) {
      // On a phone the field may have scrolled away: go back to it.
      applyApiError<Values>(
        error,
        (name, e) => form.setError(name, e, { shouldFocus: true }),
        FIELDS,
      );
    }
  });

  const select = (
    name: 'timezone' | 'durationMinutes' | 'leadId' | 'hostUserId',
    label: string,
    options: { value: string; label: string; disabled?: boolean }[],
    more: { hint?: string; className?: string } = {},
  ) => (
    <Field label={label} error={errors[name]?.message} {...more}>
      {(p) => (
        <Controller
          control={form.control}
          name={name}
          render={({ field }) => (
            <Select value={field.value} onValueChange={field.onChange}>
              <SelectTrigger {...p} className={touch}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent className="max-h-72">
                {options.map((o) => (
                  <SelectItem key={o.value} value={o.value} disabled={o.disabled ?? false}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
      )}
    </Field>
  );

  return (
    <form method="post" noValidate className="space-y-4" onSubmit={submit}>
      {!meeting && data.sequences.length > 0 && (
        <FormMessage>
          Logging this stops {data.sequences.length === 1 ? 'the sequence' : 'the sequences'}{' '}
          <span className="font-medium text-foreground">
            {data.sequences.map((s) => s.name).join(', ')}
          </span>{' '}
          for this person. An email that is already on its way can&apos;t be recalled.
        </FormMessage>
      )}
      {others.length > 0 && (
        <FormMessage>
          Already planned with this person: {others.map((m) => meetingWhen(m)).join('; ')}.
        </FormMessage>
      )}
      <div className="grid grid-cols-[minmax(0,6fr)_minmax(0,5fr)] gap-3 sm:grid-cols-2 sm:gap-4">
        <Field label="Date" error={errors.date?.message}>
          {(p) => <Input {...p} type="date" className={touch} {...form.register('date')} />}
        </Field>
        <Field label="Start time" error={errors.time?.message}>
          {(p) => <Input {...p} type="time" className={touch} {...form.register('time')} />}
        </Field>
      </div>
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        {select(
          'durationMinutes',
          'Length',
          durations.map((d) => ({ value: String(d), label: durationLabel(d) })),
        )}
        {select(
          'timezone',
          'Time zone',
          zones.map((z) => ({ value: z, label: z.replaceAll('_', ' ') })),
        )}
        {select(
          'hostUserId',
          'Host',
          [
            ...data.hosts.map((h) => ({ value: h.userId, label: h.name })),
            { value: NONE, label: 'Nobody yet' },
          ],
          { className: 'sm:col-span-2' },
        )}
        {!meeting &&
          data.leads.length > 0 &&
          select(
            'leadId',
            'Lead',
            [
              ...data.leads.map((l) => ({
                value: l.id,
                label: `${l.icpName} · ${humanize(l.stage)}`,
                disabled: l.stage === 'DISQUALIFIED',
              })),
              { value: NONE, label: 'No lead' },
            ],
            { hint: 'Moves to “Meeting booked”.', className: 'sm:col-span-2' },
          )}
      </div>
      <Field label="Meeting link (optional)" error={errors.meetingUrl?.message}>
        {(p) => (
          <Input
            {...p}
            type="url"
            inputMode="url"
            placeholder="https://"
            className={touch}
            {...form.register('meetingUrl')}
          />
        )}
      </Field>
      <Field label="Notes (optional)" error={errors.notes?.message}>
        {(p) => <Textarea {...p} rows={3} {...form.register('notes')} />}
      </Field>
      <DialogFooter>
        <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" onClick={onClose}>
          Close
        </Button>
        <SubmitButton className="min-h-11 sm:min-h-9" pending={form.formState.isSubmitting}>
          {meeting ? 'Save changes' : 'Log meeting'}
        </SubmitButton>
      </DialogFooter>
    </form>
  );
}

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
              <ErrorPanel onRetry={() => void contacts.refetch()} />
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
