'use client';

import { LocalTime, useLocalDates } from '@/components/local-time';
import { lazyDialog } from '@/components/lazy-dialog';
import {
  DSAR_NOTES_MAX,
  type DsarDetail,
  DsarDetailSchema,
  type DsarPreview,
  type DsarType,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Checkbox } from '@lga/ui/components/checkbox';
import { Textarea } from '@lga/ui/components/input';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Download, Loader2, ShieldOff, Trash2, UserCheck } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { DetailList, PageHeader } from '@/components/data';
import { Field, SubmitButton } from '@/components/forms';
import { ReauthDialog } from '@/components/reauth-dialog';
import { ConfirmDialog, ErrorPanel, PageSkeleton, PermissionPanel } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';

import { useCan, useWorkspace } from '@/lib/workspace-context';
import { DSAR_TYPE_LABEL, DsarStatusBadge, DueBadge, AddressCell } from './dsar-parts';
import { DSAR_TYPE_HINT } from './dsar-parts';

const RejectDialog = lazyDialog(() => import('./dsar-reject').then((m) => m.RejectDialog));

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
          <LocalTime iso={request.completedAt} time />.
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
  const { localDateTime } = useLocalDates();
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
              { label: 'Received', value: <LocalTime iso={r.receivedAt} /> },
              { label: 'Due', value: <LocalTime iso={r.dueAt} /> },
              { label: 'Logged by', value: r.createdBy?.name ?? '—' },
              ...(r.identityConfirmedAt
                ? [
                    {
                      label: 'Identity confirmed',
                      value: `${localDateTime(r.identityConfirmedAt)} by ${r.identityConfirmedBy?.name ?? 'a team member'}`,
                    },
                  ]
                : []),
              ...(r.exportedAt
                ? [
                    {
                      label: 'Data export downloaded',
                      value: <LocalTime iso={r.exportedAt} time />,
                    },
                  ]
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
              <LocalTime iso={r.rejectedAt} time />.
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
