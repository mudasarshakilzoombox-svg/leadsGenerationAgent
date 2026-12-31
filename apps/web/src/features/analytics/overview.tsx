'use client';

import { ANALYTICS_CAMPAIGN_LIMIT, type Analytics, MAILBOX_BOUNCE_PAUSE } from '@lga/contracts';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { BarChart3 } from 'lucide-react';
import { BarBreakdown, KpiTile, TrendChart } from '@/components/charts/charts';
import { DataTable } from '@/components/data-table';
import { StatusBadge } from '@/components/data';
import { EmptyState } from '@/components/states';
import { formatPercent, humanize } from '@/lib/format';
import { useWorkspace } from '@/lib/workspace-context';
import { AnalyticsHeader, figureColumns } from './shared';

/** ANA-01: the whole workspace, then a row per campaign. */
export function AnalyticsView({ data }: { data: Analytics }) {
  const { href } = useWorkspace();
  const hasActivity = data.series.some((p) => p.sent || p.replies);
  return (
    <div className="space-y-6">
      <AnalyticsHeader dates={data} path="analytics" />
      <section
        aria-label="Key metrics"
        className="grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7"
      >
        {data.kpis.map((k) => (
          <KpiTile key={k.key} kpi={k} />
        ))}
      </section>
      <Card className="gap-4">
        <CardHeader>
          <CardTitle className="text-base">Sent vs replies</CardTitle>
        </CardHeader>
        <CardContent>
          {hasActivity ? (
            <TrendChart data={data.series} />
          ) : (
            <EmptyState
              icon={BarChart3}
              title="No activity in this range"
              description="Analytics appear after your first emails are sent."
            />
          )}
        </CardContent>
      </Card>
      <section className="space-y-3" aria-labelledby="campaign-report">
        <h2 id="campaign-report" className="text-base font-semibold">
          Campaigns
        </h2>
        {data.campaigns.length === 0 ? (
          <EmptyState
            icon={BarChart3}
            title="No campaigns yet"
            description="Per-campaign results appear once a campaign sends."
          />
        ) : (
          <DataTable
            caption="Campaign results"
            rows={data.campaigns}
            href={(c) => `${href(`analytics/campaigns/${c.id}`)}?range=${data.range}`}
            columns={[
              { key: 'name', header: 'Campaign', mobile: 'title', cell: (c) => c.name },
              {
                key: 'status',
                header: 'Status',
                mobile: 'meta',
                cell: (c) => <StatusBadge status={c.status} />,
              },
              ...figureColumns<Analytics['campaigns'][number]>(),
            ]}
            footer={
              data.campaigns.length >= ANALYTICS_CAMPAIGN_LIMIT && (
                <p className="text-sm text-muted-foreground">
                  The {ANALYTICS_CAMPAIGN_LIMIT} newest campaigns are listed. The campaign results
                  export has all of them.
                </p>
              )
            }
          />
        )}
      </section>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Mailbox health</CardTitle>
            <CardDescription>
              A mailbox pauses by itself when more than{' '}
              {formatPercent(MAILBOX_BOUNCE_PAUSE.maxRate)} of its emails hard-bounce within{' '}
              {MAILBOX_BOUNCE_PAUSE.windowDays} days (from {MAILBOX_BOUNCE_PAUSE.minSends} emails
              sent).
            </CardDescription>
          </CardHeader>
          <CardContent>
            {data.mailboxes.length === 0 ? (
              <p className="text-sm text-muted-foreground">No mailbox connected.</p>
            ) : (
              <ul className="divide-y">
                {data.mailboxes.map((m) => (
                  <li key={m.id} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                    <span className="min-w-0 truncate">{m.emailAddress}</span>
                    <span className="tabular shrink-0 text-muted-foreground">
                      {m.sent} sent · {formatPercent(m.hardBounceRate)} bounce
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Credits used</CardTitle>
            <CardDescription>
              {data.credits.remaining.toLocaleString('en-US')} credits remaining
            </CardDescription>
          </CardHeader>
          <CardContent>
            {data.credits.usedByAction.length === 0 ? (
              <p className="text-sm text-muted-foreground">No credits used in this range.</p>
            ) : (
              <BarBreakdown
                caption="Credits used by action"
                data={data.credits.usedByAction.map((c) => ({
                  label: humanize(c.action),
                  value: c.credits,
                }))}
              />
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
