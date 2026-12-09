'use client';

import {
  type CreateDsarRequest,
  DSAR_NOTES_MAX,
  DSAR_RECEIVED_MAX_AGE_DAYS,
  DSAR_REJECTION_REASON_MAX,
  type DsarDetail,
  DsarDetailSchema,
  type DsarItem,
  DsarItemSchema,
  type DsarPreview,
  type DsarStatus,
  type DsarType,
  type DsarView,
  dsarDueState,
  SuppressionEmailSchema,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Checkbox } from '@lga/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Input, Textarea } from '@lga/ui/components/input';
import { cn } from '@lga/ui/lib/utils';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  CheckCircle2,
  Download,
  FileLock2,
  Loader2,
  Plus,
  ShieldOff,
  Trash2,
  UserCheck,
} from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { toast } from 'sonner';
import {
  type Column,
  DataTable,
  DetailList,
  FilterPills,
  LoadMore,
  PageHeader,
} from '@/components/data';
import { Field, SubmitButton } from '@/components/forms';
import { ReauthDialog } from '@/components/reauth-dialog';
import {
  ConfirmDialog,
  EmptyState,
  ErrorPanel,
  PageSkeleton,
  PermissionPanel,
  TableSkeleton,
} from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatDate, formatDateTime } from '@/lib/format';
import { useWorkspaceList } from '@/lib/use-list';
import { useCan, useWorkspace } from '@/lib/workspace-context';

// ------------------------------------------------------------------ labels

export const DSAR_TYPE_LABEL: Record<DsarType, string> = {
  ACCESS: 'Access',
  ERASURE: 'Erasure',
  OBJECTION: 'Objection',
};

const DSAR_TYPE_HINT: Record<DsarType, string> = {
  ACCESS: 'The person wants a copy of the data you hold about them.',
  ERASURE:
    'The person wants their data deleted. Only a one-way hash is kept so they are never re-added.',
  OBJECTION: 'The person objects to being contacted. They are suppressed and outreach stops.',
};

export const DSAR_STATUS_LABEL: Record<DsarStatus, string> = {
  RECEIVED: 'Received',
  VERIFYING: 'Waiting for identity',
  IN_PROGRESS: 'Identity confirmed',
  COMPLETED: 'Completed',
  REJECTED: 'Rejected',
};

const RESULT_LABEL: Record<string, string> = {
  exported: 'Data export downloaded',
  contactsDeleted: 'Contacts deleted',
  leadsDeleted: 'Leads deleted',
  enrollmentsDeleted: 'Campaign enrollments deleted',
  enrollmentsStopped: 'Campaign enrollments stopped',
  draftsDeleted: 'Drafts deleted',
  draftsSuperseded: 'Unsent drafts withdrawn',
  aiRunsCleared: 'AI records cleared',
  campaignsReturnedToDraft: 'Campaigns returned to Draft',
  emailVerificationsDeleted: 'Verification results deleted',
  messagesRedacted: 'Messages redacted',
  conversationsRedacted: 'Conversations redacted',
  messageEventsRedacted: 'Message events detached',
  meetingsRedacted: 'Meetings redacted',
  replyClassificationsRedacted: 'Reply summaries cleared',
  unsubscribesDetached: 'Unsubscribes detached',
  suppressionAdded: 'Added to the suppression list',
  suppressionUpgraded: 'Suppression reason updated',
};

const etag = (rowVersion: number) => ({ 'If-Match': `W/"${rowVersion}"` });

export function DueBadge({ request }: { request: Pick<DsarItem, 'status' | 'dueAt'> }) {
  const state = dsarDueState(request, new Date());
  if (state.kind === 'closed') return null;
  const text =
    state.kind === 'overdue'
      ? `Overdue by ${state.days} ${state.days === 1 ? 'day' : 'days'}`
      : state.days === 0
        ? 'Due today'
        : `Due in ${state.days} ${state.days === 1 ? 'day' : 'days'}`;
  return (
    <Badge
      variant="outline"
      suppressHydrationWarning
      className={cn(
        'font-medium',
        state.kind === 'due_soon' &&
          'border-amber-500/60 bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200',
        state.kind === 'overdue' &&
          'border-red-500/60 bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-200',
      )}
    >
      {text}
    </Badge>
  );
}

export function DsarStatusBadge({ status }: { status: DsarStatus }) {
  return (
    <Badge
      variant={status === 'COMPLETED' ? 'secondary' : 'outline'}
      className={cn('font-medium', status === 'REJECTED' && 'text-muted-foreground')}
    >
      {DSAR_STATUS_LABEL[status]}
    </Badge>
  );
}

function AddressCell({ email }: { email: string | null }) {
  return email ? (
    <span className="break-all">{email}</span>
  ) : (
    <span className="text-muted-foreground italic">Address removed</span>
  );
}

/** Retries an action after the password step-up when the API asks for it (REAUTH_REQUIRED). */
function useReauth() {
  const [retry, setRetry] = useState<(() => void) | null>(null);
  const guard = async (run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'REAUTH_REQUIRED') {
        setRetry(() => () => void guard(run));
        return;
      }
      throw error;
    }
  };
  const dialog = (
    <ReauthDialog
      open={retry !== null}
      onOpenChange={(o) => o || setRetry(null)}
      onDone={() => {
        const next = retry;
        setRetry(null);
        next?.();
      }}
    />
  );
  return { guard, dialog };
}

// ------------------------------------------------------------------ log a request

const todayIso = () => new Date().toISOString().slice(0, 10);
const daysAgoIso = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

/** A past day is sent as the end of that day, so it stays inside the 30-day window. */
function receivedAtOf(day: string): string | undefined {
  if (!day || day >= todayIso()) return undefined;
  return new Date(`${day}T23:59:00`).toISOString();
}

function LogRequestDialog({
  open,
  onOpenChange,
  onLogged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLogged: (detail: DsarDetail) => Promise<void>;
}) {
  const { base } = useWorkspace();
  const groupId = useId();
  const [type, setType] = useState<DsarType>('ACCESS');
  const [email, setEmail] = useState('');
  const [day, setDay] = useState(todayIso());
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState<{ email?: string; day?: string }>({});
  const [pending, setPending] = useState(false);
  const [key, setKey] = useState(idempotencyKey);

  const reset = () => {
    setType('ACCESS');
    setEmail('');
    setDay(todayIso());
    setNotes('');
    setErrors({});
    setKey(idempotencyKey());
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = SuppressionEmailSchema.safeParse(email);
    if (!parsed.success) {
      setErrors({ email: parsed.error.issues[0]?.message ?? 'Enter an email address.' });
      return;
    }
    setPending(true);
    try {
      const receivedAt = receivedAtOf(day);
      const body: CreateDsarRequest = {
        type,
        email: parsed.data,
        ...(receivedAt ? { receivedAt } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      };
      const detail = await api(`${base}/dsar-requests`, DsarDetailSchema, {
        method: 'POST',
        body,
        headers: { 'Idempotency-Key': key },
      });
      toast.success(`${DSAR_TYPE_LABEL[type]} request logged`);
      reset();
      onOpenChange(false);
      await onLogged(detail);
    } catch (err) {
      if (err instanceof ApiError && err.extensions.reason === 'DSAR_RECEIVED_AT_RANGE') {
        setErrors({ day: errorMessage(err) });
      } else if (err instanceof ApiError && err.fieldErrors.length > 0) {
        setErrors({ email: err.fieldErrors[0]?.message ?? errorMessage(err) });
      } else toast.error(errorMessage(err));
      setKey(idempotencyKey());
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (onOpenChange(o), o || reset())}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Log a data request</DialogTitle>
          <DialogDescription>
            Record a request a person sent you by email or another channel. You have 30 days from
            the day it arrived to answer.
          </DialogDescription>
        </DialogHeader>
        <form method="post" onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
          <fieldset className="space-y-2">
            <legend className="mb-2 text-sm font-medium">Type of request</legend>
            {(['ACCESS', 'ERASURE', 'OBJECTION'] as const).map((t) => (
              <label
                key={t}
                htmlFor={`${groupId}-${t}`}
                className={cn(
                  'flex min-h-11 cursor-pointer items-start gap-3 rounded-md border p-3 text-sm',
                  type === t && 'border-primary bg-accent/40',
                )}
              >
                <input
                  id={`${groupId}-${t}`}
                  type="radio"
                  name={`${groupId}-type`}
                  value={t}
                  checked={type === t}
                  onChange={() => setType(t)}
                  className="mt-0.5 size-4 accent-[var(--primary)]"
                />
                <span>
                  <span className="font-medium">{DSAR_TYPE_LABEL[t]}</span>
                  <span className="block text-muted-foreground">{DSAR_TYPE_HINT[t]}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <Field label="Email address of the person" error={errors.email}>
            {(p) => (
              <Input
                {...p}
                type="email"
                autoComplete="off"
                placeholder="name@company.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setErrors({});
                }}
              />
            )}
          </Field>
          <Field
            label="Received on"
            hint={`Today or up to ${DSAR_RECEIVED_MAX_AGE_DAYS} days ago. The due date counts from this day.`}
            error={errors.day}
          >
            {(p) => (
              <Input
                {...p}
                type="date"
                min={daysAgoIso(DSAR_RECEIVED_MAX_AGE_DAYS - 1)}
                max={todayIso()}
                value={day}
                onChange={(e) => {
                  setDay(e.target.value);
                  setErrors({});
                }}
                className="sm:w-48"
              />
            )}
          </Field>
          <Field
            label="Notes (optional)"
            hint="How the request arrived and what you checked. Don't put personal details here."
          >
            {(p) => (
              <Textarea
                {...p}
                rows={3}
                maxLength={DSAR_NOTES_MAX}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            )}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={pending} pendingLabel="Logging…">
              Log request
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ------------------------------------------------------------------ list (Compliance tab)

const VIEW_OPTIONS: { value: DsarView; label: string }[] = [
  { value: 'open', label: 'Open' },
  { value: 'completed', label: 'Completed' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'all', label: 'All' },
];

export function DataRequestsTab() {
  const { href, membership } = useWorkspace();
  const queryClient = useQueryClient();
  const [view, setView] = useState<DsarView>('open');
  const [logging, setLogging] = useState(false);
  const list = useWorkspaceList('dsar-requests', DsarItemSchema, { view });
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ['ws', membership.workspace.id, 'dsar-requests'] });

  const columns: Column<DsarItem>[] = [
    {
      key: 'email',
      header: 'Email address',
      mobile: 'title',
      cell: (r) => <AddressCell email={r.email} />,
    },
    {
      key: 'type',
      header: 'Type',
      mobile: 'subtitle',
      cell: (r) => DSAR_TYPE_LABEL[r.type],
    },
    {
      key: 'received',
      header: 'Received',
      priority: 2,
      cell: (r) => (
        <time dateTime={r.receivedAt} suppressHydrationWarning className="text-muted-foreground">
          {formatDate(r.receivedAt)}
        </time>
      ),
    },
    {
      key: 'due',
      header: 'Due',
      mobile: 'meta',
      cell: (r) =>
        dsarDueState(r, new Date()).kind === 'closed' ? (
          <span className="text-muted-foreground">—</span>
        ) : (
          <DueBadge request={r} />
        ),
    },
    {
      key: 'status',
      header: 'Status',
      mobile: 'meta',
      cell: (r) => <DsarStatusBadge status={r.status} />,
    },
  ];

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <FilterPills<DsarView>
          label="Show"
          options={VIEW_OPTIONS}
          value={view}
          onChange={(v) => v && setView(v)}
        />
        <Button onClick={() => setLogging(true)} className="min-h-11 sm:min-h-9">
          <Plus aria-hidden /> Log request
        </Button>
      </div>

      {list.isPending ? (
        <TableSkeleton rows={4} columns={5} />
      ) : list.isError ? (
        <ErrorPanel onRetry={() => void list.refetch()} />
      ) : list.rows.length === 0 ? (
        view === 'open' ? (
          <EmptyState
            icon={FileLock2}
            title="No open data requests"
            description="When someone asks for a copy of their data, its deletion or to stop being contacted, log it here. Each request must be answered within 30 days."
            action={<Button onClick={() => setLogging(true)}>Log a request</Button>}
          />
        ) : (
          <EmptyState
            icon={FileLock2}
            title="Nothing here yet"
            description="Requests appear here once they are handled."
            action={
              <Button variant="outline" onClick={() => setView('open')}>
                Show open requests
              </Button>
            }
          />
        )
      ) : (
        <DataTable
          columns={columns}
          rows={list.rows}
          href={(r) => href(`settings/compliance/requests/${r.id}`)}
          caption="Data requests"
          footer={
            <LoadMore
              hasMore={list.hasNextPage}
              loading={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            />
          }
        />
      )}

      <LogRequestDialog open={logging} onOpenChange={setLogging} onLogged={() => refresh()} />
    </div>
  );
}

// ------------------------------------------------------------------ detail page

const PREVIEW_ROWS: { key: Exclude<keyof DsarPreview, 'suppressed'>; label: string }[] = [
  { key: 'contacts', label: 'Contacts' },
  { key: 'deletedContacts', label: 'Of those, recently deleted' },
  { key: 'leads', label: 'Leads' },
  { key: 'listMemberships', label: 'List memberships' },
  { key: 'enrollments', label: 'Campaign enrollments' },
  { key: 'liveEnrollments', label: 'Of those, still running' },
  { key: 'drafts', label: 'Drafts' },
  { key: 'conversations', label: 'Conversations' },
  { key: 'messages', label: 'Messages' },
  { key: 'meetings', label: 'Meetings' },
  { key: 'verifications', label: 'Verification results' },
];

function PreviewCard({ preview, type }: { preview: DsarPreview; type: DsarType }) {
  const held = PREVIEW_ROWS.filter((r) => preview[r.key] > 0);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">What you hold about this address</CardTitle>
        <CardDescription>
          {type === 'ERASURE'
            ? 'All of this is deleted or redacted by the erasure. Sent messages stay as anonymous counts so campaign statistics stay right.'
            : type === 'OBJECTION'
              ? 'The data stays. Running campaign enrollments stop and the address is suppressed.'
              : 'The export contains all of this.'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        {held.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nothing is held about this address
            {preview.suppressed ? ' apart from its suppression entry.' : '.'}
          </p>
        ) : (
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            {held.map((r) => (
              <div key={r.key} className="flex justify-between gap-3 border-b py-1 last:border-0">
                <dt className="text-muted-foreground">{r.label}</dt>
                <dd className="font-medium tabular-nums">{preview[r.key]}</dd>
              </div>
            ))}
          </dl>
        )}
        {preview.suppressed && (
          <p className="mt-3 text-sm text-muted-foreground">
            The address is already on the suppression list.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function ResultCard({ request }: { request: DsarDetail }) {
  const entries = Object.entries(request.result).filter(([, n]) => n > 0);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <CheckCircle2 className="size-5 text-emerald-600" aria-hidden /> Completed
        </CardTitle>
        <CardDescription>
          {request.handledBy?.name ?? 'A team member'} completed this request on{' '}
          {formatDateTime(request.completedAt)}.
          {request.type === 'ERASURE' &&
            ' The address was removed from this request too; only its hash is kept.'}
        </CardDescription>
      </CardHeader>
      {entries.length > 0 && (
        <CardContent>
          <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
            {entries.map(([key, n]) => (
              <div key={key} className="flex justify-between gap-3 border-b py-1 last:border-0">
                <dt className="text-muted-foreground">{RESULT_LABEL[key] ?? key}</dt>
                <dd className="font-medium tabular-nums">{n}</dd>
              </div>
            ))}
          </dl>
        </CardContent>
      )}
    </Card>
  );
}

const fileNameOf = (disposition: string | null, fallback: string) =>
  /filename="([^"]+)"/.exec(disposition ?? '')?.[1] ?? fallback;

export function DataRequestView({ requestId }: { requestId: string }) {
  const { base, href, membership } = useWorkspace();
  const canManage = useCan('compliance.manage');
  const queryClient = useQueryClient();
  const queryKey = ['ws', membership.workspace.id, 'dsar-requests', requestId];
  const query = useQuery({
    queryKey,
    queryFn: () => api(`${base}/dsar-requests/${requestId}`, DsarDetailSchema),
    enabled: canManage,
  });
  const { guard, dialog: reauthDialog } = useReauth();
  const [busy, setBusy] = useState<string | null>(null);
  const [identityChecked, setIdentityChecked] = useState(false);
  const [confirmAction, setConfirmAction] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [notesDraft, setNotesDraft] = useState<string | null>(null);
  const [completeKey, setCompleteKey] = useState(idempotencyKey);

  if (!canManage) return <PermissionPanel what="data requests" />;
  if (query.isPending) return <PageSkeleton />;
  if (query.isError) {
    const notFound = query.error instanceof ApiError && query.error.status === 404;
    return (
      <ErrorPanel
        title={notFound ? 'Request not found' : undefined}
        message={notFound ? 'This data request does not exist or was removed.' : undefined}
        onRetry={notFound ? undefined : () => void query.refetch()}
      />
    );
  }
  const r = query.data;
  const open = r.status === 'RECEIVED' || r.status === 'VERIFYING' || r.status === 'IN_PROGRESS';
  const ready = r.status === 'IN_PROGRESS';

  const store = (detail: DsarDetail) => {
    queryClient.setQueryData(queryKey, detail);
    void queryClient.invalidateQueries({
      queryKey: ['ws', membership.workspace.id, 'dsar-requests'],
      exact: false,
      refetchType: 'none',
    });
  };
  const act = async (
    label: string,
    run: () => Promise<DsarDetail>,
    success: string,
  ): Promise<boolean> => {
    setBusy(label);
    try {
      store(await run());
      toast.success(success);
      return true;
    } catch (error) {
      if (error instanceof ApiError && error.status === 412) {
        toast.error('This request changed in another tab. The latest version is shown.');
        await query.refetch();
      } else toast.error(errorMessage(error));
      return false;
    } finally {
      setBusy(null);
    }
  };
  const post = (path: string, body: unknown = {}, headers: Record<string, string> = {}) =>
    api(`${base}/dsar-requests/${r.id}${path}`, DsarDetailSchema, {
      method: 'POST',
      body,
      headers: { ...etag(r.rowVersion), ...headers },
    });

  const download = () =>
    guard(async () => {
      setBusy('export');
      try {
        const res = await fetch(`/api/v1${base}/dsar-requests/${r.id}/export`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'x-requested-with': 'lga-web' },
        });
        if (!res.ok) throw await ApiError.fromResponse(res);
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = fileNameOf(
          res.headers.get('content-disposition'),
          `data-request-${r.id}.json`,
        );
        document.body.append(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
        toast.success('Data export downloaded. Send it to the person securely.');
        await query.refetch();
      } finally {
        setBusy(null);
      }
    }).catch((error: unknown) => toast.error(errorMessage(error)));

  const complete = () =>
    guard(async () => {
      setBusy('complete');
      try {
        const detail = await post('/complete', {}, { 'Idempotency-Key': completeKey });
        store(detail);
        setConfirmAction(false);
        setCompleteKey(idempotencyKey());
        toast.success(
          r.type === 'ERASURE'
            ? 'The person’s data was erased'
            : r.type === 'OBJECTION'
              ? 'Suppressed and outreach stopped'
              : 'Request completed',
        );
      } catch (error) {
        if (error instanceof ApiError && error.code === 'REAUTH_REQUIRED') {
          setConfirmAction(false);
        }
        throw error;
      } finally {
        setBusy(null);
      }
    }).catch((error: unknown) => {
      setConfirmAction(false);
      setCompleteKey(idempotencyKey());
      if (error instanceof ApiError && error.status === 412) void query.refetch();
      toast.error(errorMessage(error));
    });

  const actionLabel =
    r.type === 'ERASURE'
      ? 'Erase this person’s data'
      : r.type === 'OBJECTION'
        ? 'Suppress and stop outreach'
        : 'Mark completed';

  return (
    <div className="space-y-6">
      <PageHeader
        title={`${DSAR_TYPE_LABEL[r.type]} request`}
        description={DSAR_TYPE_HINT[r.type]}
        back={{ href: `${href('settings/compliance')}?tab=requests`, label: 'Data requests' }}
      />

      <Card>
        <CardContent className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <DsarStatusBadge status={r.status} />
            <DueBadge request={r} />
          </div>
          <DetailList
            items={[
              { label: 'Email address', value: <AddressCell email={r.email} /> },
              { label: 'Received', value: formatDate(r.receivedAt) },
              { label: 'Due', value: formatDate(r.dueAt) },
              { label: 'Logged by', value: r.createdBy?.name ?? '—' },
              ...(r.identityConfirmedAt
                ? [
                    {
                      label: 'Identity confirmed',
                      value: `${formatDateTime(r.identityConfirmedAt)} by ${r.identityConfirmedBy?.name ?? 'a team member'}`,
                    },
                  ]
                : []),
              ...(r.exportedAt
                ? [{ label: 'Data export downloaded', value: formatDateTime(r.exportedAt) }]
                : []),
            ]}
          />
        </CardContent>
      </Card>

      {r.status === 'REJECTED' && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Rejected</CardTitle>
            <CardDescription>
              {r.handledBy?.name ?? 'A team member'} rejected this request on{' '}
              {formatDateTime(r.rejectedAt)}.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <p className="text-sm break-words whitespace-pre-wrap">{r.rejectionReason}</p>
          </CardContent>
        </Card>
      )}

      {r.status === 'COMPLETED' && <ResultCard request={r} />}

      {open && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <UserCheck className="size-5" aria-hidden /> 1. Check who sent the request
            </CardTitle>
            <CardDescription>
              Make sure the request comes from the person, for example a reply from the same
              address. Ask for proof when you are not sure.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {ready ? (
              <p className="flex items-center gap-2 text-sm">
                <CheckCircle2 className="size-4 text-emerald-600" aria-hidden /> Identity confirmed.
              </p>
            ) : (
              <div className="space-y-4">
                <label className="flex min-h-11 items-start gap-3 text-sm">
                  <Checkbox
                    checked={identityChecked}
                    onChange={(e) => setIdentityChecked(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span>I checked that this request comes from the person it is about.</span>
                </label>
                <div className="flex flex-wrap gap-2">
                  <Button
                    className="min-h-11 sm:min-h-9"
                    disabled={!identityChecked || busy !== null}
                    onClick={() =>
                      void act(
                        'confirm',
                        () => post('/confirm-identity', { confirmed: true }),
                        'Identity confirmed',
                      )
                    }
                  >
                    {busy === 'confirm' && <Loader2 className="animate-spin" aria-hidden />}
                    Identity confirmed
                  </Button>
                  {r.status === 'RECEIVED' && (
                    <Button
                      variant="outline"
                      className="min-h-11 sm:min-h-9"
                      disabled={busy !== null}
                      onClick={() =>
                        void act(
                          'wait',
                          () => post('/wait-for-identity'),
                          'Marked as waiting for proof of identity',
                        )
                      }
                    >
                      {busy === 'wait' && <Loader2 className="animate-spin" aria-hidden />}
                      Waiting for identity
                    </Button>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {open && r.preview && <PreviewCard preview={r.preview} type={r.type} />}

      {open && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              {r.type === 'ERASURE' ? (
                <Trash2 className="size-5" aria-hidden />
              ) : r.type === 'OBJECTION' ? (
                <ShieldOff className="size-5" aria-hidden />
              ) : (
                <Download className="size-5" aria-hidden />
              )}
              2. {r.type === 'ACCESS' ? 'Send the person their data' : 'Act on the request'}
            </CardTitle>
            <CardDescription>
              {!ready
                ? 'Available once the identity is confirmed.'
                : r.type === 'ACCESS'
                  ? 'Download everything held about the address as one JSON file, send it to the person securely, then mark the request completed.'
                  : r.type === 'ERASURE'
                    ? 'Deletes the contacts, leads, enrollments, drafts and verification results, redacts messages and meetings, and suppresses the address by its hash. This cannot be undone.'
                    : 'Adds the address to the suppression list and stops every running campaign enrollment. The data stays.'}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            {r.type === 'ACCESS' && (
              <Button
                variant="outline"
                className="min-h-11 sm:min-h-9"
                disabled={!ready || busy !== null}
                onClick={() => void download()}
              >
                {busy === 'export' ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : (
                  <Download aria-hidden />
                )}
                Download data (JSON)
              </Button>
            )}
            <Button
              variant={r.type === 'ERASURE' ? 'destructive' : 'default'}
              className="min-h-11 sm:min-h-9"
              disabled={!ready || busy !== null || (r.type === 'ACCESS' && !r.exportedAt)}
              onClick={() => (r.type === 'ACCESS' ? void complete() : setConfirmAction(true))}
            >
              {busy === 'complete' && <Loader2 className="animate-spin" aria-hidden />}
              {actionLabel}
            </Button>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Notes</CardTitle>
          <CardDescription>
            How the request arrived, what you checked and what you sent. Don’t put personal details
            here.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {notesDraft === null ? (
            <>
              <p className="text-sm break-words whitespace-pre-wrap">
                {r.notes ?? <span className="text-muted-foreground">No notes yet.</span>}
              </p>
              <Button
                variant="outline"
                className="min-h-11 sm:min-h-9"
                onClick={() => setNotesDraft(r.notes ?? '')}
              >
                Edit notes
              </Button>
            </>
          ) : (
            <form
              method="post"
              className="space-y-3"
              onSubmit={(e) => {
                e.preventDefault();
                void act(
                  'notes',
                  () =>
                    api(`${base}/dsar-requests/${r.id}`, DsarDetailSchema, {
                      method: 'PATCH',
                      body: { notes: notesDraft.trim() || null },
                      headers: etag(r.rowVersion),
                    }),
                  'Notes saved',
                ).then((ok) => ok && setNotesDraft(null));
              }}
            >
              <Field label="Notes">
                {(p) => (
                  <Textarea
                    {...p}
                    rows={4}
                    maxLength={DSAR_NOTES_MAX}
                    value={notesDraft}
                    onChange={(e) => setNotesDraft(e.target.value)}
                  />
                )}
              </Field>
              <div className="flex flex-wrap gap-2">
                <SubmitButton pending={busy === 'notes'} pendingLabel="Saving…">
                  Save notes
                </SubmitButton>
                <Button type="button" variant="outline" onClick={() => setNotesDraft(null)}>
                  Cancel
                </Button>
              </div>
            </form>
          )}
        </CardContent>
      </Card>

      {open && (
        <div className="flex justify-end">
          <Button
            variant="ghost"
            className="min-h-11 text-muted-foreground sm:min-h-9"
            onClick={() => setRejecting(true)}
          >
            Reject request
          </Button>
        </div>
      )}

      <ConfirmDialog
        open={confirmAction}
        onOpenChange={setConfirmAction}
        title={r.type === 'ERASURE' ? 'Erase this person’s data?' : 'Suppress and stop outreach?'}
        consequence={
          r.type === 'ERASURE'
            ? `Everything held about ${r.email ?? 'this address'} is deleted or redacted. This cannot be undone. A one-way hash of the address is kept on the suppression list so the person is never added again.`
            : `${r.email ?? 'This address'} is added to the suppression list and every running enrollment stops. The data stays.`
        }
        confirmLabel={r.type === 'ERASURE' ? 'Erase data' : 'Suppress'}
        destructive={r.type === 'ERASURE'}
        pending={busy === 'complete'}
        onConfirm={() => void complete()}
      />
      <RejectDialog
        open={rejecting}
        onOpenChange={setRejecting}
        onReject={(reason) =>
          act('reject', () => post('/reject', { reason }), 'Request rejected').then(
            (ok) => ok && setRejecting(false),
          )
        }
        pending={busy === 'reject'}
      />
      {reauthDialog}
    </div>
  );
}

function RejectDialog({
  open,
  onOpenChange,
  onReject,
  pending,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onReject: (reason: string) => Promise<unknown>;
  pending: boolean;
}) {
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          setReason('');
          setError(null);
        }
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reject this request?</DialogTitle>
          <DialogDescription>
            For example when the person could not prove who they are. Tell them why yourself;
            nothing is sent from here.
          </DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (!reason.trim()) {
              setError('Say why the request is refused.');
              return;
            }
            void onReject(reason.trim());
          }}
        >
          <Field label="Reason" error={error ?? undefined}>
            {(p) => (
              <Textarea
                {...p}
                rows={3}
                maxLength={DSAR_REJECTION_REASON_MAX}
                value={reason}
                onChange={(e) => {
                  setReason(e.target.value);
                  setError(null);
                }}
              />
            )}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={pending} pendingLabel="Rejecting…">
              Reject request
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
