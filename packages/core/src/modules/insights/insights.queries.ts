// Overview and analytics read models (PRD ANA-01, docs/architecture/11-analytics.md, ADR-0068).
// Email figures come from EventStats: rollups for complete days, events for the rest. Rates are
// computed for the whole range (distinct enrollments), never summed from daily values.
import { Injectable } from '@nestjs/common';
import {
  type Analytics,
  ANALYTICS_CAMPAIGN_LIMIT,
  delivered,
  type EventCounts,
  type Kpi,
  type Overview,
  type OverviewQuery,
  type PerformanceMetric,
  RANGE_DAYS,
  type RangeKey,
  relativeChange,
  type SeriesPoint,
} from '@lga/contracts';
import { resolveCampaignScope } from '../../platform/tenancy/campaign-scope.js';
import type { WorkspaceAccess } from '../../tenancy/workspace-access.service.js';
import {
  addCounts,
  type DailyCounts,
  type DayRange,
  dayRanges,
  eachDay,
  EventStats,
  NO_COUNTS,
  NO_PEOPLE,
  type StatsScope,
  type StatsWindow,
} from '../analytics/index.js';
import { CreditsService } from '../billing/index.js';
import { OnboardingQueries } from '../onboarding/index.js';
import { AnalyticsCache } from './analytics-cache.js';
import { figures, toEventCounts, toKpis, toSeries } from './figures.js';

export function sumDays(byDay: ReadonlyMap<string, DailyCounts>, range: DayRange): DailyCounts {
  return eachDay(range.from, range.to).reduce(
    (sum, day) => addCounts(sum, byDay.get(day) ?? NO_COUNTS),
    NO_COUNTS,
  );
}

const roundCredits = (n: number) => Math.round(n * 1000) / 1000;

interface Dashboard {
  from: string;
  to: string;
  timezone: string;
  kpis: Kpi[];
  newLeadsByTier: Overview['newLeadsByTier'];
  series: SeriesPoint[];
  performance: PerformanceMetric[];
}

@Injectable()
export class InsightsQueries {
  constructor(
    private readonly stats: EventStats,
    private readonly cache: AnalyticsCache,
    private readonly onboarding: OnboardingQueries,
    private readonly credits: CreditsService,
  ) {}

  private async newLeadsByTier(access: WorkspaceAccess, w: StatsWindow, range: DayRange) {
    const rows = await access.db.lead.groupBy({
      by: ['tier'],
      where: { createdAt: await this.stats.bounds(w, range) },
      _count: { _all: true },
    });
    const byTier = { A: 0, B: 0, C: 0, D: 0 };
    let total = 0;
    for (const row of rows) {
      total += row._count._all;
      if (row.tier) byTier[row.tier] += row._count._all;
    }
    return { byTier, total };
  }

  /** Everything on the dashboard that does not depend on who reads it (cached for 60 s). */
  private async dashboard(
    access: WorkspaceAccess,
    range: RangeKey,
    scope: StatsScope,
  ): Promise<Dashboard> {
    const w = await this.stats.window(access.workspaceId);
    const { current, previous } = dayRanges(RANGE_DAYS[range], w.timezone, new Date());
    const [byDay, peopleNow, peopleBefore, leadsNow, leadsBefore] = await Promise.all([
      this.stats.counts(w, { from: previous.from, to: current.to }, 'day', scope),
      this.stats.people(w, current, 'all', scope),
      this.stats.people(w, previous, 'all', scope),
      this.newLeadsByTier(access, w, current),
      this.newLeadsByTier(access, w, previous),
    ]);
    const now = toEventCounts(sumDays(byDay, current), peopleNow.get('all') ?? NO_PEOPLE);
    const before = toEventCounts(sumDays(byDay, previous), peopleBefore.get('all') ?? NO_PEOPLE);
    return {
      from: current.from,
      to: current.to,
      timezone: w.timezone,
      kpis: toKpis(
        { counts: now, newLeads: leadsNow.total },
        { counts: before, newLeads: leadsBefore.total },
      ),
      newLeadsByTier: leadsNow.byTier,
      series: toSeries(byDay, current),
      performance: await this.performance(w, { current, previous }, byDay, { now, before }, scope),
    };
  }

  /**
   * Dashboard performance cards (ADR-0036): totals, previous period, change and a daily series.
   * Hot leads counts distinct contacts with a positive reply. Credits used sums settled ledger
   * rows, workspace-wide because the ledger has no campaign link.
   */
  private async performance(
    w: StatsWindow,
    ranges: { current: DayRange; previous: DayRange },
    byDay: ReadonlyMap<string, DailyCounts>,
    totals: { now: EventCounts; before: EventCounts },
    scope: StatsScope,
  ): Promise<PerformanceMetric[]> {
    const { current, previous } = ranges;
    const [hotNow, hotBefore, ledger] = await Promise.all([
      this.stats.hotLeads(w, current, scope),
      this.stats.hotLeads(w, previous, scope),
      this.stats.credits(w, { from: previous.from, to: current.to }),
    ]);
    const spent = new Map<string, number>();
    for (const row of ledger) {
      spent.set(row.day, (spent.get(row.day) ?? 0) + row.millicredits / 1000);
    }
    const spentIn = (range: DayRange) =>
      roundCredits(eachDay(range.from, range.to).reduce((sum, d) => sum + (spent.get(d) ?? 0), 0));

    const days = eachDay(current.from, current.to);
    const metric = (
      key: PerformanceMetric['key'],
      label: string,
      value: number | null,
      before: number | null,
      daily: (day: string) => number,
      extra: Partial<PerformanceMetric> = {},
    ): PerformanceMetric => ({
      key,
      label,
      format: 'count',
      higherIsBetter: true,
      scope: 'filtered',
      value,
      previous: before,
      change: relativeChange(value, before),
      series: days.map((date) => ({ date, value: daily(date) })),
      ...extra,
    });
    // No sends means nothing could be delivered: show "no data", not 0.
    const deliveredOf = (c: EventCounts) => (c.sent > 0 ? delivered(c) : null);
    return [
      metric('sent', 'Sent', totals.now.sent, totals.before.sent, (d) => byDay.get(d)?.sent ?? 0),
      metric('delivered', 'Delivered', deliveredOf(totals.now), deliveredOf(totals.before), (d) =>
        delivered(byDay.get(d) ?? NO_COUNTS),
      ),
      metric(
        'hotLeads',
        'Hot leads',
        hotNow.total,
        hotBefore.total,
        (d) => hotNow.byDay.get(d) ?? 0,
      ),
      metric(
        'creditsUsed',
        'Credits used',
        spentIn(current),
        spentIn(previous),
        (d) => roundCredits(spent.get(d) ?? 0),
        {
          format: 'credits',
          higherIsBetter: false,
          scope: scope.campaignIds ? 'workspace' : 'filtered',
        },
      ),
    ];
  }

  async overview(
    access: WorkspaceAccess,
    query: OverviewQuery,
    user: { emailVerified: boolean },
  ): Promise<Overview> {
    const { range } = query;
    const campaignIds = await resolveCampaignScope(access, query);
    const db = access.db;
    const [
      dashboard,
      repliesWaiting,
      draftsToReview,
      pendingApprovals,
      mailboxIssues,
      analyzedProfiles,
      activeIcps,
      leads,
      connectedMailboxes,
      verifiedDomains,
      launched,
      milestones,
    ] = await Promise.all([
      this.cache.remember(
        access.workspaceId,
        'overview',
        { range, project: query.project, campaign: query.campaign },
        () => this.dashboard(access, range, { campaignIds }),
      ),
      db.task.count({ where: { status: 'OPEN', type: 'RESPOND_TO_REPLY' } }),
      db.messageDraft.count({ where: { status: 'NEEDS_REVIEW' } }),
      db.campaignApproval.count({ where: { status: 'PENDING' } }),
      db.inboxConnection.count({
        where: { deletedAt: null, status: { in: ['ERROR', 'DISCONNECTED', 'PAUSED'] } },
      }),
      db.businessProfile.count({
        where: { deletedAt: null, archivedAt: null, lastAnalyzedAt: { not: null } },
      }),
      db.icp.count({ where: { deletedAt: null, status: 'ACTIVE' } }),
      db.lead.count(),
      db.inboxConnection.count({ where: { deletedAt: null, status: 'CONNECTED' } }),
      db.sendingDomain.count({
        where: { spfStatus: 'PASS', dkimStatus: 'PASS', dmarcStatus: 'PASS' },
      }),
      db.campaign.count({ where: { deletedAt: null, launchedAt: { not: null } } }),
      this.onboarding.pendingMilestones(access),
    ]);
    return {
      range,
      ...dashboard,
      attention: { repliesWaiting, draftsToReview, pendingApprovals, mailboxIssues },
      projectId: query.project ?? null,
      campaignId: query.campaign ?? null,
      // WS-08 onboarding checklist, derived from real records. The first steps deep-link into
      // the guided setup until they are done (ADR-0043).
      checklistDismissed: access.settings.onboardingDismissedAt !== null,
      milestones,
      checklist: [
        {
          key: 'verify_email',
          label: 'Verify your email',
          done: user.emailVerified,
          href: 'settings',
        },
        {
          key: 'analyze_website',
          label: 'Analyze your website',
          done: analyzedProfiles > 0,
          href: analyzedProfiles > 0 ? 'business-profiles' : 'onboarding',
        },
        {
          key: 'activate_icp',
          label: 'Activate an ICP',
          done: activeIcps > 0,
          href: activeIcps > 0 ? 'icp' : 'onboarding',
        },
        { key: 'add_leads', label: 'Add leads', done: leads > 0, href: 'find-leads' },
        {
          key: 'connect_mailbox',
          label: 'Connect a mailbox',
          done: connectedMailboxes > 0,
          href: 'integrations',
        },
        {
          key: 'verify_domain',
          label: 'Verify domain records',
          done: verifiedDomains > 0,
          href: 'integrations',
        },
        {
          key: 'launch_campaign',
          label: 'Launch your first campaign',
          done: launched > 0,
          // Quick start (CAM-13, ADR-0064) is the shortest path to a first campaign.
          href: 'campaigns/new',
        },
      ],
    };
  }

  async analytics(access: WorkspaceAccess, range: RangeKey): Promise<Analytics> {
    return this.cache.remember(access.workspaceId, 'analytics', { range }, async () => {
      const w = await this.stats.window(access.workspaceId);
      const { current } = dayRanges(RANGE_DAYS[range], w.timezone, new Date());
      const [dashboard, campaigns, mailboxes, credits, balance] = await Promise.all([
        this.dashboard(access, range, {}),
        access.db.campaign.findMany({
          where: { deletedAt: null },
          select: { id: true, name: true, status: true },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: ANALYTICS_CAMPAIGN_LIMIT,
        }),
        access.db.inboxConnection.findMany({
          where: { deletedAt: null },
          select: { id: true, emailAddress: true, status: true, dailyLimit: true },
          orderBy: { createdAt: 'asc' },
        }),
        this.stats.credits(w, current),
        this.credits.balance(access.workspaceId),
      ]);
      const scope = { campaignIds: campaigns.map((c) => c.id) };
      const [byCampaign, peopleByCampaign, byMailbox] = await Promise.all([
        this.stats.counts(w, current, 'campaign', scope),
        this.stats.people(w, current, 'campaign', scope),
        this.stats.counts(w, current, 'mailbox'),
      ]);
      const { from, to, timezone, kpis, series } = dashboard;
      return {
        range,
        from,
        to,
        timezone,
        kpis,
        series,
        campaigns: campaigns.map((c) => ({
          ...c,
          ...figures(byCampaign.get(c.id), peopleByCampaign.get(c.id)),
        })),
        mailboxes: mailboxes.map((m) => {
          const { sent, hardBounced, hardBounceRate } = figures(byMailbox.get(m.id));
          return { ...m, sent, hardBounced, hardBounceRate };
        }),
        credits: {
          usedByAction: creditsByAction(credits),
          remaining: Number(balance.availableMillicredits) / 1000,
        },
      };
    });
  }
}

/** Credits per action, most used first. */
export function creditsByAction(
  rows: ReadonlyArray<{ action: string | null; millicredits: number }>,
): Array<{ action: string; credits: number }> {
  const sums = new Map<string, number>();
  for (const r of rows) {
    if (r.action) sums.set(r.action, (sums.get(r.action) ?? 0) + r.millicredits);
  }
  return [...sums]
    .map(([action, millicredits]) => ({ action, credits: roundCredits(millicredits / 1000) }))
    .sort((a, b) => b.credits - a.credits);
}
