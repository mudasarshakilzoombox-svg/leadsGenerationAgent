'use client';

import { LocalTime, useLocalDates } from '@/components/local-time';
import { type CampaignDetail, CampaignDetailSchema, type LaunchCheck } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { DetailList, PageHeader, StatusBadge } from '@/components/data';
import { api } from '@/lib/api/client';
import { formatPercent, humanize } from '@/lib/format';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { CampaignLeads, PausedBanner, PauseResumeAction } from './campaign-controls';
import { OutOfCreditsBanner, useDraftSummary } from './campaign-drafts';
import { LeadRunCard } from './lead-run-card';
import { EditCampaignLink } from './edit-campaign-link';
import { LeadRefillCard } from './lead-refill';

/**
 * Launch vs submit-for-approval depends on the caller's permissions (01-frontend §6). Both happen
 * on the wizard's Review step, next to the drafts and the launch checks (ADR-0058).
 */
function LaunchAction({ campaignId }: { campaignId: string }) {
  const { href } = useWorkspace();
  const canLaunch = useCan('campaigns.launch');
  const canSubmit = useCan('campaigns.submit_for_approval');
  if (!canLaunch && !canSubmit) return null;
  return (
    <Button asChild className="h-11 sm:h-9">
      <Link href={href(`campaigns/${campaignId}/edit?step=review`)}>
        {canLaunch ? 'Review and launch' : 'Review and submit'}
      </Link>
    </Button>
  );
}

/** Drafts on the campaign page: the review link and the out-of-credits pause (CAM-04 AC4). */
function CampaignDraftsStrip({ campaignId }: { campaignId: string }) {
  const { href } = useWorkspace();
  const summary = useDraftSummary(campaignId);
  if (!summary.data || summary.data.total === 0) return null;
  const s = summary.data;
  const review = s.byStatus.NEEDS_REVIEW ?? 0;
  const writing = s.byStatus.PENDING_GENERATION ?? 0;
  return (
    <div className="space-y-3">
      {s.generationPaused && <OutOfCreditsBanner since={s.generationPaused.since} />}
      <div className="flex flex-col gap-3 rounded-lg border bg-card p-4 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm">
          <span className="font-medium">Drafts:</span> {s.byStatus.APPROVED ?? 0} approved
          {review > 0 && ` · ${review} to review`}
          {writing > 0 && ` · ${writing} being written`}
          {s.blocking > 0 && ` · ${s.blocking} need fixing`}
        </p>
        <Button asChild variant="outline" className="h-11 sm:h-9">
          <Link href={href(`campaigns/${campaignId}/review`)}>
            Review drafts{review > 0 ? ` (${review})` : ''}
          </Link>
        </Button>
      </div>
    </div>
  );
}

/** While a campaign sends, its progress refreshes every 30 s (SND-08, ADR-0028). */
const PROGRESS_POLL_MS = 30_000;

function useLiveCampaign(initial: CampaignDetail): CampaignDetail {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  const queryKey = ['ws', membership.workspace.id, 'campaign', initial.id, 'detail'] as const;
  // A server refresh (pause, resume, stop) brings a newer copy: keep the query in step with it.
  useEffect(() => {
    qc.setQueryData(queryKey, initial);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the key is derived from `initial`
  }, [initial, qc]);
  const query = useQuery({
    queryKey,
    queryFn: () => api(`${base}/campaigns/${initial.id}`, CampaignDetailSchema),
    initialData: initial,
    refetchInterval: (q) =>
      q.state.data && ['ACTIVE', 'SCHEDULED'].includes(q.state.data.status)
        ? PROGRESS_POLL_MS
        : false,
  });
  return query.data;
}

export function CampaignDetailView({ campaign: initial }: { campaign: CampaignDetail }) {
  const campaign = useLiveCampaign(initial);
  const { href } = useWorkspace();
  const canDecide = useCan('campaigns.approve_launch');
  const replyRate = campaign.sent ? campaign.replies / Math.max(1, campaign.recipients) : null;
  const statusEntries = Object.entries(campaign.recipientStatus);
  const [refused, setRefused] = useState<LaunchCheck[] | null>(null);
  return (
    <div className="space-y-6">
      <PageHeader
        title={campaign.name}
        description={`${campaign.businessProfileName} · ${campaign.icpName}`}
        back={{ href: href('campaigns'), label: 'Campaigns' }}
        actions={
          <>
            <StatusBadge status={campaign.status} />
            {campaign.sent > 0 && (
              <Button asChild variant="outline" className="h-11 sm:h-9">
                <Link href={href(`analytics/campaigns/${campaign.id}`)}>View report</Link>
              </Button>
            )}
            <EditCampaignLink campaignId={campaign.id} status={campaign.status} />
            <PauseResumeAction campaign={campaign} onRefused={setRefused} />
            {campaign.status === 'DRAFT' && <LaunchAction campaignId={campaign.id} />}
            {campaign.status === 'PENDING_APPROVAL' && canDecide && (
              <Button asChild className="h-11 sm:h-9">
                <Link href={href('campaigns/approvals')}>Review launch request</Link>
              </Button>
            )}
          </>
        }
      />
      <PausedBanner campaign={campaign} refused={refused} />
      <LeadRunCard
        campaignId={campaign.id}
        editHref={href(`campaigns/${campaign.id}/edit?step=leads`)}
      />
      <CampaignDraftsStrip campaignId={campaign.id} />
      <section aria-label="Campaign totals" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {[
          ['Recipients', String(campaign.recipients)],
          ['Emails sent', String(campaign.sent)],
          [
            'Replies',
            `${campaign.replies}${replyRate !== null ? ` · ${formatPercent(replyRate)}` : ''}`,
          ],
          ['Meetings', String(campaign.meetings)],
        ].map(([label, value]) => (
          <div key={label} className="rounded-lg border bg-card p-4">
            <p className="text-xs font-medium text-muted-foreground">{label}</p>
            <p className="tabular mt-1 text-2xl font-semibold">{value}</p>
          </div>
        ))}
      </section>
      <div className="grid-cols-1 grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <SequenceProgress campaign={campaign} />
          <UpcomingSends campaign={campaign} />
        </div>
        <div className="space-y-6">
          {campaign.status !== 'COMPLETED' && campaign.status !== 'ARCHIVED' && (
            <LeadRefillCard campaignId={campaign.id} />
          )}
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Recipients</CardTitle>
            </CardHeader>
            <CardContent>
              {statusEntries.length === 0 ? (
                <p className="text-sm text-muted-foreground">No one is enrolled yet.</p>
              ) : (
                <ul className="space-y-2">
                  {statusEntries.map(([status, count]) => (
                    <li key={status} className="flex items-center justify-between text-sm">
                      <StatusBadge status={status} />
                      <span className="tabular">{count}</span>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-base">Setup</CardTitle>
            </CardHeader>
            <CardContent>
              <DetailList
                items={[
                  { label: 'Autonomy', value: campaign.autonomyLevel },
                  { label: 'Launched', value: <LocalTime iso={campaign.launchedAt} /> },
                  {
                    label: 'Approval',
                    value: campaign.approval ? (
                      <StatusBadge status={campaign.approval.status} />
                    ) : (
                      'Not requested'
                    ),
                  },
                  {
                    label: 'Mailboxes',
                    value: campaign.mailboxes.map((m) => m.emailAddress).join(', ') || null,
                  },
                ]}
              />
            </CardContent>
          </Card>
        </div>
      </div>
      <CampaignLeads campaign={campaign} />
    </div>
  );
}

const STEP_STATS = [
  ['scheduled', 'Waiting'],
  ['sent', 'Sent'],
  ['replies', 'Replied'],
  ['bounced', 'Bounced'],
  ['unsubscribed', 'Unsubscribed'],
] as const;

/** Per-step progress (SND-08): waiting, sent, replied, hard-bounced and unsubscribed. */
function SequenceProgress({ campaign }: { campaign: CampaignDetail }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Sequence progress</CardTitle>
        <CardDescription>
          {campaign.steps.length} steps
          {['ACTIVE', 'SCHEDULED'].includes(campaign.status) && ' · updates every 30 seconds'}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ol className="space-y-3">
          {campaign.steps.map((s) => (
            <li key={s.id} className="rounded-lg border p-3">
              <div className="flex items-center gap-3">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-brand-soft text-sm font-semibold text-brand-text">
                  {s.stepOrder}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">{humanize(s.intent)}</p>
                  <p className="text-xs text-muted-foreground">
                    {s.stepOrder === 1 ? 'Sent first' : `After ${s.delayDays} days`} ·{' '}
                    {humanize(s.threadMode)}
                  </p>
                </div>
              </div>
              <dl className="mt-3 grid grid-cols-3 gap-2 sm:grid-cols-5">
                {STEP_STATS.map(([key, label]) => (
                  <div key={key} className="rounded-md bg-muted/50 px-2 py-1.5">
                    <dt className="text-xs text-muted-foreground">{label}</dt>
                    <dd className="tabular text-sm font-semibold">{s[key] ?? 0}</dd>
                  </div>
                ))}
              </dl>
            </li>
          ))}
        </ol>
      </CardContent>
    </Card>
  );
}

/** The next 24 hours of sends (SND-08); an estimated time has no slot reserved yet. */
function UpcomingSends({ campaign }: { campaign: CampaignDetail }) {
  const { localDateTime } = useLocalDates();
  const upcoming = campaign.upcoming ?? [];
  const live = ['ACTIVE', 'SCHEDULED'].includes(campaign.status);
  if (!live && upcoming.length === 0) return null;
  const first = upcoming[0];
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Upcoming sends</CardTitle>
        <CardDescription>Next 24 hours, soonest first</CardDescription>
      </CardHeader>
      <CardContent>
        {campaign.sent === 0 && (
          <p className="mb-3 text-sm text-muted-foreground">
            No emails sent yet.
            {first
              ? ` First send scheduled ${localDateTime(first.at)}.`
              : campaign.status === 'SCHEDULED'
                ? ' Sending starts at the scheduled start time.'
                : ''}
          </p>
        )}
        {upcoming.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing is due in the next 24 hours.</p>
        ) : (
          <ul className="divide-y">
            {upcoming.map((u) => (
              <li
                key={u.recipientId}
                className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2.5"
              >
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">
                    {u.contactName ?? 'Unnamed contact'}
                    {u.company && (
                      <span className="font-normal text-muted-foreground"> · {u.company}</span>
                    )}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    Step {u.stepOrder}
                    {u.sender ? ` · from ${u.sender}` : ''}
                  </p>
                </div>
                <p className="tabular text-sm">
                  {u.estimated && <span className="text-muted-foreground">About </span>}
                  <LocalTime iso={u.at} time />
                </p>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}
