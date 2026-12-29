'use client';

import {
  CAMPAIGN_PAUSE_REASON_LABELS,
  type CampaignDetail,
  CampaignDetailSchema,
  type CampaignItem,
  CampaignItemSchema,
  type ConversationDetail,
  ConversationDetailSchema,
  type ConversationFilter,
  type ConversationItem,
  ConversationItemSchema,
  type LaunchCheck,
  type MeetingItem,
  MeetingItemSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Textarea } from '@lga/ui/components/input';
import { Tabs, TabsList, TabsTrigger } from '@lga/ui/components/misc';
import { cn } from '@lga/ui/lib/utils';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CalendarDays, ExternalLink, Inbox, Plus, Send, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { z } from 'zod';
import {
  type Column,
  DataTable,
  DetailList,
  FilterPills,
  LoadMore,
  PageHeader,
  SearchInput,
  StatusBadge,
} from '@/components/data';
import {
  CardSkeleton,
  ComingSoon,
  EmptyState,
  ErrorPanel,
  PhaseNote,
  TableSkeleton,
} from '@/components/states';
import { api } from '@/lib/api/client';
import {
  formatDate,
  formatDateTime,
  formatPercent,
  formatRelative,
  humanize,
  initials,
} from '@/lib/format';
import { PHASE } from '@/lib/navigation';
import { useWorkspaceList } from '@/lib/use-list';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { CampaignLeads, PausedBanner, PauseResumeAction, pauseReason } from './campaign-controls';
import { OutOfCreditsBanner, useDraftSummary } from './campaign-launch';
import { LeadRunCard } from './campaign-quick-start';
import { EditCampaignLink } from './campaign-wizard';
import { LeadRefillCard } from './lead-refill';
import { NeedsReviewBadge, ReplyCard, ReplyCategoryBadge, RespondTaskBar } from './reply-card';

type Initial<T> = { data: T[]; nextCursor: string | null };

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

/** Opens the campaign wizard (CAM-01); hidden without `campaigns.edit`. */
function NewCampaignButton() {
  const { href } = useWorkspace();
  const canEdit = useCan('campaigns.edit');
  if (!canEdit) return null;
  return (
    <Button asChild className="h-11 sm:h-9">
      <Link href={href('campaigns/new')}>
        <Plus aria-hidden /> New campaign
      </Link>
    </Button>
  );
}

// ------------------------------------------------------------------ campaigns

const campaignColumns: Column<CampaignItem>[] = [
  { key: 'name', header: 'Campaign', mobile: 'title', cell: (c) => c.name },
  {
    key: 'status',
    header: 'Status',
    mobile: 'meta',
    cell: (c) => {
      const reason = c.status === 'PAUSED' ? pauseReason(c.pausedReason) : null;
      return (
        <span className="inline-flex flex-col items-start gap-1">
          <StatusBadge status={c.status} />
          {reason && (
            <span className="text-xs text-muted-foreground">
              {CAMPAIGN_PAUSE_REASON_LABELS[reason].replace(/^Paused: /, '')}
            </span>
          )}
        </span>
      );
    },
  },
  {
    key: 'icp',
    header: 'ICP',
    priority: 3,
    mobile: 'subtitle',
    cell: (c) => <span className="text-muted-foreground">{c.icpName}</span>,
  },
  {
    key: 'recipients',
    header: 'Recipients',
    priority: 2,
    align: 'right',
    cell: (c) => c.recipients,
  },
  { key: 'sent', header: 'Sent', align: 'right', mobile: 'meta', cell: (c) => `${c.sent} sent` },
  { key: 'replies', header: 'Replies', align: 'right', priority: 2, cell: (c) => c.replies },
  { key: 'meetings', header: 'Meetings', align: 'right', priority: 2, cell: (c) => c.meetings },
  {
    key: 'launched',
    header: 'Launched',
    align: 'right',
    priority: 3,
    cell: (c) => formatDate(c.launchedAt),
  },
];

type CampaignStatusFilter = '' | 'DRAFT' | 'PENDING_APPROVAL' | 'ACTIVE' | 'PAUSED' | 'COMPLETED';

export function CampaignsView({ initial }: { initial: Initial<CampaignItem> }) {
  const { href, project } = useWorkspace();
  const [status, setStatus] = useState<CampaignStatusFilter>('');
  const [q, setQ] = useState('');
  // Campaigns are project-scoped (ADR-0036): the selected project from the sidebar.
  const query = useWorkspaceList(
    'campaigns',
    CampaignItemSchema,
    { project: project?.id, status: status || undefined, q: q || undefined },
    { ...initial, params: { project: project?.id, status: undefined, q: undefined } },
  );
  return (
    <div className="space-y-6">
      <PageHeader
        title="Campaigns"
        description={
          project
            ? `Personalized email sequences for ${project.domain}, sent from your own mailboxes.`
            : 'Personalized email sequences sent from your own mailboxes.'
        }
        actions={<NewCampaignButton />}
      />
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <SearchInput value={q} onChange={setQ} placeholder="Search campaigns" />
        <FilterPills
          label="Status"
          value={status}
          onChange={setStatus}
          options={[
            { value: '', label: 'All' },
            { value: 'DRAFT', label: 'Draft' },
            { value: 'PENDING_APPROVAL', label: 'Pending approval' },
            { value: 'ACTIVE', label: 'Active' },
            { value: 'PAUSED', label: 'Paused' },
            { value: 'COMPLETED', label: 'Completed' },
          ]}
        />
      </div>
      {query.isPending ? (
        <TableSkeleton />
      ) : query.isError ? (
        <ErrorPanel onRetry={() => void query.refetch()} />
      ) : query.rows.length === 0 ? (
        status || q ? (
          <EmptyState
            icon={Send}
            title="No campaigns match your filters"
            description="Try another status or search."
          />
        ) : (
          <EmptyState
            icon={Send}
            title="Your campaigns will appear here"
            description="Turn a lead list into a personalized sequence. Every email is reviewed before it sends."
            action={<NewCampaignButton />}
          />
        )
      ) : (
        <DataTable
          columns={campaignColumns}
          rows={query.rows}
          caption="Campaigns"
          href={(c) => href(`campaigns/${c.id}`)}
          footer={
            <LoadMore
              hasMore={Boolean(query.hasNextPage)}
              loading={query.isFetchingNextPage}
              onClick={() => void query.fetchNextPage()}
            />
          }
        />
      )}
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
                  { label: 'Launched', value: formatDate(campaign.launchedAt) },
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
                <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-brand-soft text-sm font-semibold text-brand">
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
              ? ` First send scheduled ${formatDateTime(first.at)}.`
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
                  {formatDateTime(u.at)}
                </p>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

// ------------------------------------------------------------------ inbox

type InboxFilter = ConversationFilter;

function ThreadPane({ id, onBack }: { id: string; onBack: () => void }) {
  const { base, membership } = useWorkspace();
  const thread = useQuery({
    queryKey: ['ws', membership.workspace.id, 'conversation', id],
    queryFn: () => api(`${base}/conversations/${id}`, ConversationDetailSchema),
  });
  return (
    <section
      aria-label="Conversation"
      className="flex min-h-[60dvh] flex-col rounded-lg border bg-card"
    >
      <div className="flex items-center gap-2 border-b p-3">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex size-11 items-center justify-center rounded-md hover:bg-muted lg:hidden"
          aria-label="Back to conversations"
        >
          <ArrowLeft className="size-4" aria-hidden />
        </button>
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium">{thread.data?.subject ?? 'Conversation'}</p>
          {thread.data?.contact && (
            <p className="truncate text-xs text-muted-foreground">
              {thread.data.contact.fullName ?? thread.data.contact.email}
            </p>
          )}
        </div>
        {thread.data?.needsReview ? (
          <NeedsReviewBadge />
        ) : (
          thread.data?.category && <ReplyCategoryBadge category={thread.data.category} />
        )}
      </div>
      {thread.isPending ? (
        <div className="p-4">
          <CardSkeleton />
        </div>
      ) : thread.isError ? (
        <div className="p-4">
          <ErrorPanel onRetry={() => void thread.refetch()} />
        </div>
      ) : (
        <Thread data={thread.data} />
      )}
    </section>
  );
}

function Thread({ data }: { data: ConversationDetail }) {
  return (
    <>
      {data.respondTaskId && (
        <RespondTaskBar conversationId={data.id} taskId={data.respondTaskId} />
      )}
      <ol className="flex-1 space-y-4 overflow-y-auto p-4">
        {data.messages.map((m) => (
          <li key={m.id}>
            <div
              className={cn(
                'max-w-[85%] rounded-lg border p-3',
                m.direction === 'OUTBOUND' ? 'ml-auto bg-muted/50' : 'bg-background',
              )}
            >
              <p className="mb-1 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                <span className="break-all">{m.fromEmail ?? 'Address removed'}</span>
                <span>{formatDateTime(m.at)}</span>
              </p>
              {/* Plain text from an untrusted sender: rendered escaped, never as HTML. */}
              <p className="text-sm break-words whitespace-pre-wrap">
                {m.bodyText ?? '(no text content)'}
              </p>
            </div>
            {m.classification && (
              <ReplyCard
                conversationId={data.id}
                messageId={m.id}
                classification={m.classification}
              />
            )}
          </li>
        ))}
      </ol>
      <div className="space-y-2 border-t p-3">
        <Textarea placeholder="Write a reply…" disabled aria-label="Reply" className="min-h-16" />
        <div className="flex flex-wrap justify-end gap-2">
          <ComingSoon phase={PHASE.inboxReply} label="Suggest reply" icon={Sparkles} size="sm" />
          <ComingSoon
            phase={PHASE.inboxReply}
            label="Send reply"
            icon={Send}
            size="sm"
            variant="default"
          />
        </div>
      </div>
    </>
  );
}

export function InboxView({ initial }: { initial: Initial<ConversationItem> }) {
  const pathname = usePathname();
  const search = useSearchParams();
  const selected = search.get('c');
  const [filter, setFilter] = useState<InboxFilter>('all');
  const [q, setQ] = useState('');
  const query = useWorkspaceList(
    'conversations',
    ConversationItemSchema,
    { filter, q: q || undefined },
    { ...initial, params: { filter: 'all', q: undefined } },
  );
  // Shallow URL update (Next keeps useSearchParams in sync): no server re-render per click.
  const select = (id: string | null) =>
    window.history.replaceState(null, '', id ? `${pathname}?c=${id}` : pathname);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Inbox"
        description="Replies from every connected mailbox, classified by intent."
      />
      <div className="grid-cols-1 grid gap-4 lg:grid-cols-[minmax(0,380px)_1fr]">
        <div className={cn('space-y-3', selected && 'hidden lg:block')}>
          <SearchInput value={q} onChange={setQ} placeholder="Search subject or contact" />
          <FilterPills<InboxFilter>
            label="Filter"
            value={filter}
            onChange={(v) => setFilter(v || 'all')}
            options={[
              { value: 'all', label: 'All' },
              { value: 'needs_reply', label: 'Needs reply' },
              { value: 'needs_review', label: 'Needs review' },
              { value: 'interested', label: 'Interested' },
              { value: 'unread', label: 'Unread' },
            ]}
          />
          {query.isPending ? (
            <TableSkeleton rows={6} columns={1} />
          ) : query.isError ? (
            <ErrorPanel onRetry={() => void query.refetch()} />
          ) : query.rows.length === 0 ? (
            <EmptyState
              icon={Inbox}
              title={filter === 'all' && !q ? 'No replies yet' : 'Nothing matches'}
              description={
                filter === 'all' && !q
                  ? 'Replies appear here within 5 minutes.'
                  : 'Try another filter.'
              }
            />
          ) : (
            <ul className="divide-y overflow-hidden rounded-lg border bg-card">
              {query.rows.map((c) => (
                <li key={c.id}>
                  <button
                    type="button"
                    onClick={() => select(c.id)}
                    aria-current={selected === c.id ? 'true' : undefined}
                    className={cn(
                      'flex w-full gap-3 p-3 text-left hover:bg-muted/50',
                      selected === c.id && 'bg-muted',
                    )}
                  >
                    <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium">
                      {initials(c.contact?.fullName)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center justify-between gap-2">
                        <span
                          className={cn(
                            'truncate text-sm',
                            c.isUnread ? 'font-semibold' : 'font-medium',
                          )}
                        >
                          {c.contact?.fullName ?? c.contact?.email ?? 'Unknown sender'}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {formatRelative(c.lastMessageAt)}
                        </span>
                      </span>
                      <span className="block truncate text-sm">{c.subject ?? '(no subject)'}</span>
                      <span className="flex min-w-0 items-center gap-2">
                        <span className="min-w-0 truncate text-xs text-muted-foreground">
                          {c.snippet}
                        </span>
                        {c.needsReview ? (
                          <NeedsReviewBadge />
                        ) : (
                          c.category && <ReplyCategoryBadge category={c.category} />
                        )}
                      </span>
                    </span>
                    {c.isUnread && (
                      <span
                        className="mt-1.5 size-2 shrink-0 rounded-full bg-brand"
                        aria-label="Unread"
                      />
                    )}
                  </button>
                </li>
              ))}
            </ul>
          )}
          <LoadMore
            hasMore={Boolean(query.hasNextPage)}
            loading={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          />
        </div>
        <div className={cn(!selected && 'hidden lg:block')}>
          {selected ? (
            <ThreadPane key={selected} id={selected} onBack={() => select(null)} />
          ) : (
            <div className="flex min-h-[60dvh] items-center justify-center rounded-lg border border-dashed text-sm text-muted-foreground">
              Select a conversation to read it.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ meetings

export function MeetingsView({ upcoming }: { upcoming: MeetingItem[] }) {
  const { base, membership, href } = useWorkspace();
  const [when, setWhen] = useState<'upcoming' | 'past'>('upcoming');
  const past = useQuery({
    queryKey: ['ws', membership.workspace.id, 'meetings', 'past'],
    queryFn: () =>
      api(`${base}/meetings?when=past`, z.object({ data: z.array(MeetingItemSchema) })),
    enabled: when === 'past',
  });
  const rows = when === 'upcoming' ? upcoming : (past.data?.data ?? []);
  return (
    <div className="space-y-6">
      <PageHeader
        title="Meetings"
        description="Meetings booked from your campaigns and inbox."
        actions={
          <ComingSoon
            phase={PHASE.meetings}
            label="Connect calendar"
            icon={CalendarDays}
            reason="Google, Microsoft, Cal.com or Calendly."
          />
        }
      />
      <Tabs value={when} onValueChange={(v) => setWhen(v as 'upcoming' | 'past')}>
        <TabsList>
          <TabsTrigger value="upcoming">Upcoming</TabsTrigger>
          <TabsTrigger value="past">Past</TabsTrigger>
        </TabsList>
      </Tabs>
      {when === 'past' && past.isPending ? (
        <TableSkeleton rows={4} />
      ) : when === 'past' && past.isError ? (
        <ErrorPanel onRetry={() => void past.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={CalendarDays}
          title={when === 'upcoming' ? 'No upcoming meetings' : 'No past meetings'}
          description="Meetings booked through your booking link or calendar invites appear here."
        />
      ) : (
        <ul className="grid-cols-1 grid gap-3 md:grid-cols-2">
          {rows.map((m) => (
            <li key={m.id} className="flex gap-4 rounded-lg border bg-card p-4">
              <div className="flex w-14 shrink-0 flex-col items-center justify-center rounded-md bg-brand-soft py-2 text-brand">
                <span className="text-xs font-medium uppercase">
                  {formatDate(m.startsAt, { month: 'short' })}
                </span>
                <span className="text-xl font-semibold">
                  {formatDate(m.startsAt, { day: 'numeric' })}
                </span>
              </div>
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center justify-between gap-2">
                  <p className="truncate font-medium">{m.contact?.fullName ?? 'Meeting'}</p>
                  <StatusBadge status={m.status} />
                </div>
                <p className="text-sm text-muted-foreground">
                  {formatDate(m.startsAt, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}{' '}
                  · {humanize(m.provider)}
                </p>
                {m.campaign && (
                  <Link
                    href={href(`campaigns/${m.campaign.id}`)}
                    className="inline-flex min-h-11 max-w-full items-center truncate text-xs text-muted-foreground hover:underline sm:min-h-0"
                  >
                    From {m.campaign.name}
                  </Link>
                )}
                {m.meetingUrl && (
                  <a
                    href={m.meetingUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-brand hover:underline sm:min-h-0"
                  >
                    Join meeting <ExternalLink className="size-3.5" aria-hidden />
                  </a>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <PhaseNote phase={PHASE.meetings}>
        Calendar sync and automatic outcome tracking arrive with the meetings module.
      </PhaseNote>
    </div>
  );
}
