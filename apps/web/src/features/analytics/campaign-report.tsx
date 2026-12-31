'use client';

import type { CampaignReport } from '@lga/contracts';
import { Card, CardContent, CardHeader, CardTitle } from '@lga/ui/components/card';
import { BarChart3 } from 'lucide-react';
import { KpiTile, TrendChart } from '@/components/charts/charts';
import { DataTable } from '@/components/data-table';
import { StatusBadge } from '@/components/data';
import { EmptyState } from '@/components/states';
import { humanize } from '@/lib/format';
import { CampaignReportHeader, figureColumns } from './shared';

/** ANA-02: one campaign overall, per step and per mailbox. */
export function CampaignReportView({ data }: { data: CampaignReport }) {
  const hasActivity = data.series.some((p) => p.sent || p.replies);
  return (
    <div className="space-y-6">
      <CampaignReportHeader dates={data} campaign={data.campaign} />
      <StatusBadge status={data.campaign.status} />
      <section
        aria-label="Key metrics"
        className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6"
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
              description="Choose a longer range, or come back after this campaign has sent."
            />
          )}
        </CardContent>
      </Card>
      <section className="space-y-3" aria-labelledby="report-steps">
        <div className="space-y-1">
          <h2 id="report-steps" className="text-base font-semibold">
            Steps
          </h2>
          <p className="text-sm text-muted-foreground">
            A reply, bounce or meeting counts for the last step the person received.
          </p>
        </div>
        {data.steps.length === 0 ? (
          <p className="text-sm text-muted-foreground">This campaign has no steps yet.</p>
        ) : (
          <DataTable
            caption="Results by step"
            rows={data.steps}
            columns={[
              {
                key: 'step',
                header: 'Step',
                mobile: 'title',
                cell: (s) => `${s.stepOrder}. ${humanize(s.intent)}`,
              },
              ...figureColumns<CampaignReport['steps'][number]>(),
            ]}
          />
        )}
      </section>
      <section className="space-y-3" aria-labelledby="report-mailboxes">
        <h2 id="report-mailboxes" className="text-base font-semibold">
          Mailboxes
        </h2>
        {data.mailboxes.length === 0 ? (
          <p className="text-sm text-muted-foreground">No mailbox is assigned to this campaign.</p>
        ) : (
          <DataTable
            caption="Results by mailbox"
            rows={data.mailboxes}
            columns={[
              { key: 'mailbox', header: 'Mailbox', mobile: 'title', cell: (m) => m.emailAddress },
              ...figureColumns<CampaignReport['mailboxes'][number]>(),
            ]}
          />
        )}
      </section>
    </div>
  );
}
