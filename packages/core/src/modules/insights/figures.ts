import {
  type CampaignFigures,
  computeMetrics,
  type EventCounts,
  hardBounceRate,
  type Kpi,
  METRIC_KEYS,
  type MetricKey,
  METRICS,
  rate,
  relativeChange,
  type SeriesPoint,
} from '@lga/contracts';
import {
  type DailyCounts,
  type DayRange,
  eachDay,
  NO_COUNTS,
  NO_PEOPLE,
  type PeopleCounts,
} from '../analytics/index.js';

export function toEventCounts(c: DailyCounts, p: PeopleCounts): EventCounts {
  return {
    sent: c.sent,
    hardBounced: c.hardBounced,
    rejected: c.rejected,
    unsubscribed: c.unsubscribed,
    meetingsBooked: c.meetings,
    enrollmentsSent: p.contacted,
    enrollmentsReplied: p.replied,
    enrollmentsPositive: p.positive,
  };
}

/** One report row. Counts are events; rates are per person (11-analytics §3). */
export function figures(c: DailyCounts = NO_COUNTS, p: PeopleCounts = NO_PEOPLE): CampaignFigures {
  return {
    sent: c.sent,
    hardBounced: c.hardBounced,
    contacted: p.contacted,
    replies: c.replied,
    positive: c.positive,
    unsubscribed: c.unsubscribed,
    meetings: c.meetings,
    replyRate: rate(p.replied, p.contacted),
    positiveReplyRate: rate(p.positive, p.contacted),
    hardBounceRate: hardBounceRate(c),
    unsubscribeRate: rate(c.unsubscribed, p.contacted),
  };
}

export interface PeriodFigures {
  counts: EventCounts;
  newLeads: number;
}

export function toKpis(
  now: PeriodFigures,
  before: PeriodFigures,
  keys: readonly MetricKey[] = METRIC_KEYS,
): Kpi[] {
  const current = computeMetrics(now.counts, now.newLeads);
  const previous = computeMetrics(before.counts, before.newLeads);
  return keys.map((key) => ({
    key,
    ...METRICS[key],
    value: current[key],
    previous: previous[key],
    change: relativeChange(current[key], previous[key]),
  }));
}

export function toSeries(byDay: ReadonlyMap<string, DailyCounts>, range: DayRange): SeriesPoint[] {
  return eachDay(range.from, range.to).map((date) => ({
    date,
    sent: byDay.get(date)?.sent ?? 0,
    replies: byDay.get(date)?.replied ?? 0,
  }));
}
