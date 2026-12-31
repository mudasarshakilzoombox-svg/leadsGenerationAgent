'use client';

// Launch requests (PRD APR-04, ADR-0017, ADR-0058): Owners and Admins approve or reject a
// Member's launch. Approve re-checks the campaign; a changed campaign is refused as stale.
// Everyone can see the requests; only `campaigns.approve_launch` can decide.
import { LocalTime, useLocalDates } from '@/components/local-time';
import {
  type ApprovalItem,
  ApprovalItemSchema,
  type ApprovalStatus,
  LaunchResultSchema,
  MAX_LAUNCH_COMMENT,
  RejectLaunchRequestSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@lga/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Textarea } from '@lga/ui/components/input';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, Loader2, ShieldCheck, X } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';
import { FilterPills, PageHeader, StatusBadge } from '@/components/data';
import { LoadMore } from '@/components/data-table';
import { Field } from '@/components/forms';
import {
  CardSkeleton,
  ConfirmDialog,
  EmptyState,
  ErrorPanel,
  OnlineButton,
} from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatDateTime } from '@/lib/format';
import { useWorkspaceList } from '@/lib/use-list';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { LaunchChecklist } from './launch-checklist';

const FILTERS: { value: ApprovalStatus; label: string }[] = [
  { value: 'PENDING', label: 'Waiting' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'REJECTED', label: 'Rejected' },
  { value: 'CANCELED', label: 'Canceled' },
];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

export function LaunchApprovalsView() {
  const [status, setStatus] = useState<ApprovalStatus>('PENDING');
  const list = useWorkspaceList('campaign-approvals', ApprovalItemSchema, { status });
  const canDecide = useCan('campaigns.approve_launch');
  return (
    <div className="space-y-6">
      <PageHeader
        title="Launch requests"
        description={
          canDecide
            ? 'Campaigns your team asked to launch. Approving runs the launch checks again.'
            : 'Launch requests in this workspace. An Owner or Admin approves them.'
        }
      />
      <FilterPills
        label="Request status"
        options={FILTERS}
        value={status}
        onChange={(v) => setStatus((v || 'PENDING') as ApprovalStatus)}
      />
      {list.isPending ? (
        <div className="space-y-4">
          <CardSkeleton />
          <CardSkeleton />
        </div>
      ) : list.isError ? (
        <ErrorPanel error={list.error} onRetry={() => void list.refetch()} />
      ) : list.rows.length === 0 ? (
        <EmptyState
          icon={ShieldCheck}
          title={status === 'PENDING' ? 'No launch requests waiting' : 'Nothing here yet'}
          description={
            status === 'PENDING'
              ? 'When a Member submits a campaign for approval, it shows up here.'
              : 'Requests with this status will be listed here.'
          }
        />
      ) : (
        <ul className="space-y-4">
          {list.rows.map((a) => (
            <li key={a.id}>
              <ApprovalCard approval={a} canDecide={canDecide} />
            </li>
          ))}
        </ul>
      )}
      <LoadMore
        hasMore={list.hasNextPage}
        loading={list.isFetchingNextPage}
        onClick={() => void list.fetchNextPage()}
      />
    </div>
  );
}

function ApprovalCard({ approval: a, canDecide }: { approval: ApprovalItem; canDecide: boolean }) {
  const { localDateTime } = useLocalDates();
  const { base, href, membership, user } = useWorkspace();
  const qc = useQueryClient();
  const [approving, setApproving] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const [showChecks, setShowChecks] = useState(false);
  const own = a.requestedBy?.id === user.id;
  const pending = a.status === 'PENDING';
  const failing = a.checks.filter((c) => c.status === 'FAIL').length;

  const done = () => {
    void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id, 'campaign-approvals'] });
    void qc.invalidateQueries({ queryKey: ['campaign-approvals'] });
  };
  const approve = useMutation({
    mutationFn: () =>
      api(`${base}/campaign-approvals/${a.id}/approve`, LaunchResultSchema, {
        method: 'POST',
        headers: { 'idempotency-key': idempotencyKey() },
      }),
    onSuccess: (r) => {
      setApproving(false);
      toast.success(
        r.campaign.status === 'SCHEDULED'
          ? `Approved. ${a.campaign.name} starts ${formatDateTime(r.campaign.startAt)}.`
          : `Approved. ${a.campaign.name} is live.`,
      );
      done();
    },
    onError: (e) => {
      setApproving(false);
      toast.error(errorMessage(e));
      if (e instanceof ApiError && e.status === 409) done();
    },
  });

  return (
    <Card>
      <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <CardTitle className="text-base">
            <Link
              href={href(`campaigns/${a.campaign.id}`)}
              className="break-words underline-offset-4 hover:underline"
            >
              {a.campaign.name}
            </Link>
          </CardTitle>
          <p className="text-sm text-muted-foreground">
            {a.campaign.businessProfileName} · {plural(a.campaign.enrolled, 'lead')} ·{' '}
            {plural(a.campaign.steps, 'step')} · {plural(a.campaign.senders, 'sender')}
            {a.campaign.startAt ? ` · starts ${localDateTime(a.campaign.startAt)}` : ''}
          </p>
        </div>
        <StatusBadge status={a.status} label={FILTERS.find((f) => f.value === a.status)?.label} />
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm">
          Requested by {a.requestedBy?.name ?? 'a former member'} on{' '}
          <LocalTime iso={a.createdAt} time />
          {a.decidedAt &&
            ` · ${a.status === 'CANCELED' ? 'canceled' : `decided by ${a.decidedBy?.name ?? 'a former member'}`} on ${localDateTime(a.decidedAt)}`}
        </p>
        {a.comment && (
          <blockquote className="border-l-2 pl-3 text-sm break-words whitespace-pre-wrap text-muted-foreground">
            {a.comment}
          </blockquote>
        )}
        {a.checks.length > 0 && (
          <div className="space-y-2">
            <Button
              variant="link"
              className="h-auto min-h-11 px-0 text-left whitespace-normal sm:min-h-6"
              aria-expanded={showChecks}
              onClick={() => setShowChecks((v) => !v)}
            >
              {showChecks ? 'Hide' : 'Show'} launch checks when submitted
              {failing > 0 ? ` (${failing} failed)` : ' (all passed)'}
            </Button>
            {showChecks && <LaunchChecklist checks={a.checks} campaignId={a.campaign.id} />}
          </div>
        )}
        {pending && canDecide && (
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            {own ? (
              <p className="text-sm text-muted-foreground">
                You asked for this launch, so another Owner or Admin approves it.
              </p>
            ) : (
              <>
                <Button
                  variant="outline"
                  className="h-11 sm:h-9"
                  onClick={() => setRejecting(true)}
                >
                  <X aria-hidden /> Reject
                </Button>
                <OnlineButton
                  className="h-11 sm:h-9"
                  onClick={() => setApproving(true)}
                  disabled={approve.isPending}
                >
                  {approve.isPending ? (
                    <Loader2 className="animate-spin" aria-hidden />
                  ) : (
                    <Check aria-hidden />
                  )}
                  Approve and launch
                </OnlineButton>
              </>
            )}
          </div>
        )}
      </CardContent>
      <ConfirmDialog
        open={approving}
        onOpenChange={setApproving}
        title={`Approve ${a.campaign.name}?`}
        consequence={`The launch checks run again, then the campaign ${a.campaign.startAt ? `starts ${formatDateTime(a.campaign.startAt)} (or now, if that has passed)` : 'goes live'} and its approved emails go out in the send window. ${a.requestedBy?.name ?? 'The requester'} is emailed.`}
        confirmLabel="Approve and launch"
        destructive={false}
        needsOnline
        pending={approve.isPending}
        onConfirm={() => approve.mutate()}
      />
      <RejectDialog approval={a} open={rejecting} onOpenChange={setRejecting} onDone={done} />
    </Card>
  );
}

function RejectDialog({
  approval: a,
  open,
  onOpenChange,
  onDone,
}: {
  approval: ApprovalItem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
}) {
  const { base } = useWorkspace();
  const [comment, setComment] = useState('');
  const [error, setError] = useState<string | null>(null);
  const reject = useMutation({
    mutationFn: (body: { comment: string }) =>
      api(`${base}/campaign-approvals/${a.id}/reject`, LaunchResultSchema, {
        method: 'POST',
        body,
      }),
    onSuccess: () => {
      onOpenChange(false);
      setComment('');
      toast.success(`Rejected. ${a.requestedBy?.name ?? 'The requester'} is emailed your comment.`);
      onDone();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const submit = () => {
    const parsed = RejectLaunchRequestSchema.safeParse({ comment });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Add a comment.');
      return;
    }
    setError(null);
    reject.mutate(parsed.data);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reject {a.campaign.name}?</DialogTitle>
          <DialogDescription>
            The campaign goes back to Draft. Say what needs to change; the requester sees your
            comment in the campaign and by email.
          </DialogDescription>
        </DialogHeader>
        <Field label="Comment" error={error ?? undefined}>
          {(p) => (
            <Textarea
              {...p}
              value={comment}
              maxLength={MAX_LAUNCH_COMMENT}
              onChange={(e) => setComment(e.target.value)}
              placeholder="For example: tighten the first email and drop the tier C leads."
              className="min-h-24"
              autoFocus
            />
          )}
        </Field>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={submit} disabled={reject.isPending}>
            {reject.isPending && <Loader2 className="animate-spin" aria-hidden />}
            Reject
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
