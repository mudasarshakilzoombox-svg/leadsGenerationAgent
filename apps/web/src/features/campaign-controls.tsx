'use client';

// Campaign controls on the campaign page (SND-07, ADR-0062): Pause and Resume with If-Match, the
// paused-reason banner, and the leads card with Stop and Remove.
import {
  CAMPAIGN_PAUSE_REASON_LABELS,
  CAMPAIGN_PAUSE_REASON_TEXT,
  CAMPAIGN_PAUSE_REASONS,
  type CampaignDetail,
  type CampaignEnrollmentItem,
  CampaignEnrollmentItemSchema,
  type CampaignPauseReason,
  type LaunchCheck,
  MAX_ENROLLMENT_STOP,
  Page,
  StopEnrollmentsResultSchema,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { useInfiniteQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2, OctagonX, Pause, PauseCircle, Play, Trash2, Users } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { type Column, DataTable, LoadMore, StatusBadge } from '@/components/data';
import { ConfirmDialog, EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatDate, formatDateTime, humanize } from '@/lib/format';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { failedChecks, LaunchChecklist } from './campaign-launch';
import { BulkBar, SelectToggle, useSelection } from './records-tools';

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

const LIVE = new Set(['PENDING', 'ACTIVE', 'PAUSED']);

/** The pause reason as a known value, or null (older rows or a reason added later). */
export function pauseReason(value: string | null | undefined): CampaignPauseReason | null {
  return (CAMPAIGN_PAUSE_REASONS as readonly string[]).includes(value ?? '')
    ? (value as CampaignPauseReason)
    : null;
}

/** Members control only the campaigns they created; Owners and Admins control all. */
function useControls(createdByUserId: string | null | undefined): boolean {
  const { membership, user } = useWorkspace();
  const canEdit = useCan('campaigns.edit');
  if (!canEdit) return false;
  return membership.roleKey !== 'MEMBER' || createdByUserId === user.id;
}

// ------------------------------------------------------------------ pause and resume

/**
 * Pause (with a confirmation) or Resume. Both send If-Match from the campaign's row version; a
 * 412 means someone changed the campaign, so the page is reloaded. A refused resume shows the
 * failed checks with their fix links.
 */
export function PauseResumeAction({
  campaign,
  onRefused,
}: {
  campaign: CampaignDetail;
  onRefused: (checks: LaunchCheck[] | null) => void;
}) {
  const { base } = useWorkspace();
  const router = useRouter();
  const allowed = useControls(campaign.createdByUserId);
  const canDecide = useCan('campaigns.approve_launch');
  const [confirming, setConfirming] = useState(false);
  const action = campaign.status === 'ACTIVE' ? 'pause' : 'resume';
  const mutation = useMutation({
    mutationFn: () =>
      api(`${base}/campaigns/${campaign.id}/${action}`, null, {
        method: 'POST',
        headers: { 'if-match': `W/"${campaign.rowVersion ?? 0}"` },
      }),
    onSuccess: () => {
      setConfirming(false);
      onRefused(null);
      toast.success(
        action === 'pause'
          ? 'Campaign paused. Nothing new is sent until it resumes.'
          : 'Campaign resumed.',
      );
      router.refresh();
    },
    onError: (e) => {
      setConfirming(false);
      const failed = failedChecks(e);
      if (failed) onRefused(failed);
      if (e instanceof ApiError && e.code === 'PRECONDITION_FAILED') {
        toast.error('This campaign changed since you opened it. Showing the latest version.');
        router.refresh();
        return;
      }
      toast.error(errorMessage(e));
    },
  });
  if (campaign.status !== 'ACTIVE' && campaign.status !== 'PAUSED') return null;
  if (!allowed) return null;
  // A bounce pause is resumed only by an Owner or Admin, after the list was cleaned up.
  if (
    action === 'resume' &&
    pauseReason(campaign.pausedReason) === 'BOUNCE_THRESHOLD' &&
    !canDecide
  ) {
    return null;
  }
  return (
    <>
      <Button
        variant={action === 'pause' ? 'outline' : 'default'}
        className="h-11 sm:h-9"
        disabled={mutation.isPending}
        onClick={() => (action === 'pause' ? setConfirming(true) : mutation.mutate())}
      >
        {mutation.isPending ? (
          <Loader2 className="animate-spin" aria-hidden />
        ) : action === 'pause' ? (
          <Pause aria-hidden />
        ) : (
          <Play aria-hidden />
        )}
        {action === 'pause' ? 'Pause' : 'Resume'}
      </Button>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Pause this campaign?"
        consequence="No new email is sent from it until someone resumes it. An email already going out finishes. Leads keep their place in the sequence."
        confirmLabel="Pause campaign"
        destructive={false}
        pending={mutation.isPending}
        onConfirm={() => mutation.mutate()}
      />
    </>
  );
}

/** Why the campaign is paused and what to do, plus the checks a refused resume returned. */
export function PausedBanner({
  campaign,
  refused,
}: {
  campaign: CampaignDetail;
  refused: LaunchCheck[] | null;
}) {
  const { membership, href } = useWorkspace();
  if (campaign.status !== 'PAUSED') return null;
  const reason = pauseReason(campaign.pausedReason);
  return (
    <div className="space-y-3">
      <div
        role="status"
        className="flex items-start gap-3 rounded-lg border border-warning/40 bg-warning/10 p-4"
      >
        <PauseCircle className="mt-0.5 size-5 shrink-0 text-warning" aria-hidden />
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium">
            {reason ? CAMPAIGN_PAUSE_REASON_LABELS[reason] : 'Paused'}
          </p>
          <p className="text-sm text-muted-foreground">
            {reason === 'EMAIL_LIMIT_REACHED'
              ? emailLimitText(membership.workspace.planKey)
              : reason
                ? CAMPAIGN_PAUSE_REASON_TEXT[reason]
                : 'Nothing is sent until the campaign resumes.'}
          </p>
          {reason === 'EMAIL_LIMIT_REACHED' && membership.roleKey === 'OWNER' && (
            <Button asChild variant="outline" size="sm" className="mt-2 h-11 sm:h-8">
              <Link href={href('billing#plans')}>See plans</Link>
            </Button>
          )}
        </div>
      </div>
      {refused && refused.length > 0 && (
        <div className="space-y-2">
          <p className="text-sm font-semibold">Fix these to resume</p>
          <LaunchChecklist
            checks={refused.filter((c) => c.status !== 'PASS')}
            campaignId={campaign.id}
          />
        </div>
      )}
    </div>
  );
}

/** When a campaign paused at the email limit goes on (PRD §8.3): the UTC month, or never on a trial. */
export function emailLimitText(planKey: string, now = new Date()): string {
  if (planKey === 'trial') {
    return 'All emails of the trial are sent. The campaign resumes by itself when a plan is chosen.';
  }
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' }).format(
    next,
  );
  return `All emails of this month are sent. The campaign resumes by itself on ${date}, or as soon as the plan is upgraded.`;
}

// ------------------------------------------------------------------ leads

/** SendPolicy codes (07 §4.1) in words, for the reason a lead is held. */
const HOLD_TEXT: Record<string, string> = {
  'SP-01': 'Workspace cannot send',
  'SP-02': 'Sending stopped by the platform',
  'SP-03': 'Campaign not active',
  'SP-04': 'Lead replied',
  'SP-05': 'Address suppressed',
  'SP-06': 'Email not sendable',
  'SP-07': 'Country policy',
  'SP-08': 'Draft not approved',
  'SP-09': 'Footer incomplete',
  'SP-10': 'Mailbox at capacity',
  'SP-11': 'Email limit reached',
  'SP-12': 'Trial limit reached',
  'SP-13': 'Launch approval missing',
};

/** A stop reason or a SendPolicy hold in words. */
export function leadReason(
  row: Pick<CampaignEnrollmentItem, 'status' | 'stopReason' | 'lastBlockReason' | 'pausedUntil'>,
): string | null {
  if (!LIVE.has(row.status)) return row.stopReason ? humanize(row.stopReason) : null;
  if (row.status === 'PAUSED' && row.pausedUntil) {
    return `Out of office until ${formatDate(row.pausedUntil)}`;
  }
  const code = row.lastBlockReason;
  if (!code) return null;
  const rule = /^SP-\d{2}/.exec(code)?.[0];
  return rule && HOLD_TEXT[rule] ? `Held: ${HOLD_TEXT[rule]}` : `Held: ${humanize(code)}`;
}

const ResultSchema = z.object({ removed: z.number().int() });

/**
 * The campaign's leads with their status and reason. Live leads can be stopped; leads no email
 * has gone to yet can be removed (SND-07). Bulk actions take up to 500 leads at a time.
 */
export function CampaignLeads({ campaign }: { campaign: CampaignDetail }) {
  const { base, membership } = useWorkspace();
  const router = useRouter();
  const qc = useQueryClient();
  const allowed = useControls(campaign.createdByUserId);
  const editable = ['DRAFT', 'ACTIVE', 'PAUSED', 'SCHEDULED'].includes(campaign.status);
  const selectable = allowed && editable;
  const selection = useSelection();
  const [stopping, setStopping] = useState<string[] | null>(null);
  const url = `${base}/campaigns/${campaign.id}/enrollments`;
  const queryKey = ['ws', membership.workspace.id, 'campaign', campaign.id, 'leads'] as const;
  const query = useInfiniteQuery({
    queryKey,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api(
        `${url}?limit=50${pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : ''}`,
        Page(CampaignEnrollmentItemSchema),
      ),
    getNextPageParam: (last) => last.nextCursor,
  });
  const rows = query.data?.pages.flatMap((p) => p.data) ?? [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const picked = [...selection.selected].map((id) => byId.get(id)).filter((r) => r !== undefined);
  const stoppable = picked.filter((r) => LIVE.has(r.status)).map((r) => r.id);
  const removable = picked
    .filter((r) => LIVE.has(r.status) && !r.lastSentAt && (r.stepsSent ?? 0) === 0)
    .map((r) => r.id);

  const done = async () => {
    selection.clear();
    await qc.invalidateQueries({ queryKey });
    router.refresh();
  };
  const stop = useMutation({
    mutationFn: (ids: string[]) =>
      api(`${url}/stop`, StopEnrollmentsResultSchema, {
        method: 'POST',
        body: { enrollmentIds: ids },
      }),
    onSuccess: async (r) => {
      setStopping(null);
      toast.success(
        `${plural(r.updated, 'lead')} stopped.${r.skipped ? ` ${plural(r.skipped, 'lead')} skipped: already finished.` : ''}`,
      );
      await done();
    },
    onError: (e) => {
      setStopping(null);
      toast.error(errorMessage(e));
    },
  });
  const remove = useMutation({
    mutationFn: (ids: string[]) =>
      api(`${url}/remove`, ResultSchema, { method: 'POST', body: { enrollmentIds: ids } }),
    onSuccess: async (r, ids) => {
      const skipped = ids.length - r.removed;
      toast.success(
        `${plural(r.removed, 'lead')} removed.${skipped > 0 ? ` ${plural(skipped, 'lead')} skipped: already emailed.` : ''}`,
      );
      await done();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const columns: Column<CampaignEnrollmentItem>[] = [
    {
      key: 'name',
      header: 'Lead',
      mobile: 'title',
      cell: (r) => r.contact.fullName ?? r.contact.email ?? 'Unnamed',
    },
    {
      key: 'company',
      header: 'Company',
      mobile: 'subtitle',
      priority: 2,
      cell: (r) => (
        <span className="text-muted-foreground">
          {[r.contact.title, r.contact.companyName].filter(Boolean).join(' · ') || '—'}
        </span>
      ),
    },
    {
      key: 'tier',
      header: 'Tier',
      priority: 3,
      cell: (r) => (r.lead.tier ? <Badge variant="outline">Tier {r.lead.tier}</Badge> : '—'),
    },
    {
      key: 'sent',
      header: 'Sent',
      align: 'right',
      priority: 2,
      cell: (r) => (
        <span className="tabular">
          {r.stepsSent ?? 0}
          {r.lastSentAt && (
            <span className="block text-xs text-muted-foreground">
              {formatDateTime(r.lastSentAt)}
            </span>
          )}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      mobile: 'meta',
      cell: (r) => {
        const reason = leadReason(r);
        return (
          <span className="inline-flex flex-col items-start gap-1">
            <StatusBadge status={r.status} />
            {reason && <span className="text-xs text-muted-foreground">{reason}</span>}
          </span>
        );
      },
    },
  ];

  return (
    <section aria-labelledby="campaign-leads-title" className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <h2 id="campaign-leads-title" className="text-base font-semibold">
          Leads
        </h2>
        {selectable && rows.length > 0 && <SelectToggle selection={selection} />}
      </div>
      {query.isPending ? (
        <TableSkeleton rows={3} columns={4} />
      ) : query.isError ? (
        <ErrorPanel onRetry={() => void query.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Users}
          title="No leads in this campaign"
          description="Leads you enroll appear here with their status."
        />
      ) : (
        <DataTable
          columns={columns}
          rows={rows}
          caption="Campaign leads"
          selection={
            selectable
              ? {
                  ...selection,
                  label: (r: CampaignEnrollmentItem) =>
                    r.contact.fullName ?? r.contact.email ?? 'Lead',
                }
              : undefined
          }
          footer={
            <LoadMore
              hasMore={Boolean(query.hasNextPage)}
              loading={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            />
          }
        />
      )}
      {selectable && (
        <BulkBar count={selection.selected.size} onClear={selection.clear}>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-8"
            disabled={stoppable.length === 0 || stop.isPending}
            onClick={() => setStopping(stoppable.slice(0, MAX_ENROLLMENT_STOP))}
          >
            <OctagonX aria-hidden /> Stop
            {stoppable.length > 0 && ` (${stoppable.length})`}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-8"
            disabled={removable.length === 0 || remove.isPending}
            onClick={() => remove.mutate(removable.slice(0, MAX_ENROLLMENT_STOP))}
          >
            {remove.isPending ? (
              <Loader2 className="animate-spin" aria-hidden />
            ) : (
              <Trash2 aria-hidden />
            )}{' '}
            Remove{removable.length > 0 && ` (${removable.length})`}
          </Button>
        </BulkBar>
      )}
      <ConfirmDialog
        open={stopping !== null}
        onOpenChange={(open) => !open && setStopping(null)}
        title={`Stop ${plural(stopping?.length ?? 0, 'lead')}?`}
        consequence="They get no more emails from this campaign. Their unsent drafts are discarded. This cannot be undone."
        confirmLabel="Stop leads"
        pending={stop.isPending}
        onConfirm={() => stopping && stop.mutate(stopping)}
      />
    </section>
  );
}
