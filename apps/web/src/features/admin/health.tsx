'use client';

// System health (PRD SA-06): services, queues, providers, AI spend and payment webhooks.
import { SystemHealthSchema } from '@lga/contracts';
import { Card, CardContent, CardHeader, CardTitle } from '@lga/ui/components/card';
import { useQuery } from '@tanstack/react-query';
import { type Column, DataTable } from '@/components/data-table';
import { DetailList, StatusBadge } from '@/components/data';
import { ErrorPanel, PageSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';
import { formatCount, formatPercent, humanize } from '@/lib/format';
import { reasonOf } from './admin-data';

const SERVICE = { database: 'Database', valkey: 'Queue store', worker: 'Worker' } as const;

const duration = (seconds: number | null): string => {
  if (seconds === null) return '—';
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3_600) return `${Math.round(seconds / 60)} min`;
  return `${Math.round(seconds / 3_600)} h`;
};

type Queue = { id: string } & (typeof SystemHealthSchema)['_output']['queues'][number];
type Provider = { id: string } & (typeof SystemHealthSchema)['_output']['providers'][number];

const alarming = (value: number) => (
  <span className={value > 0 ? 'font-medium text-destructive-text' : undefined}>
    {formatCount(value)}
  </span>
);
const QUEUES: Column<Queue>[] = [
  { key: 'name', header: 'Queue', cell: (q) => q.name, mobile: 'title' },
  { key: 'waiting', header: 'Waiting', align: 'right', cell: (q) => formatCount(q.waiting) },
  {
    key: 'oldest',
    header: 'Longest wait',
    align: 'right',
    cell: (q) => duration(q.oldestWaitingSeconds),
  },
  { key: 'active', header: 'Running', align: 'right', cell: (q) => formatCount(q.active) },
  { key: 'delayed', header: 'Planned', align: 'right', cell: (q) => formatCount(q.delayed) },
  { key: 'failed', header: 'Failed', align: 'right', cell: (q) => alarming(q.failed) },
];
const PROVIDERS: Column<Provider>[] = [
  { key: 'name', header: 'Provider', cell: (p) => humanize(p.provider), mobile: 'title' },
  { key: 'calls', header: 'Calls', align: 'right', cell: (p) => formatCount(p.calls) },
  { key: 'errors', header: 'Errors', align: 'right', cell: (p) => alarming(p.errors) },
  { key: 'rate', header: 'Error rate', align: 'right', cell: (p) => formatPercent(p.errorRate) },
  { key: 'ms', header: 'Average time', align: 'right', cell: (p) => `${p.averageMs} ms` },
];

export function HealthView() {
  const query = useQuery({
    queryKey: ['admin', 'system-health'],
    queryFn: () => api('/admin/system-health', SystemHealthSchema),
    refetchInterval: 15_000,
  });
  if (query.isPending) return <PageSkeleton kpis />;
  if (!query.data)
    return <ErrorPanel message={reasonOf(query.error)} onRetry={() => void query.refetch()} />;
  const health = query.data;
  return (
    <div className="space-y-6">
      <div className="grid-cols-1 grid gap-4 md:grid-cols-2">
        <Card className="gap-4">
          <CardHeader>
            <CardTitle className="text-base">Services</CardTitle>
          </CardHeader>
          <CardContent>
            <ul className="space-y-3 text-sm">
              {health.checks.map((c) => (
                <li key={c.name} className="flex items-center justify-between gap-3">
                  <span>
                    {SERVICE[c.name]}
                    {c.detail && <span className="text-muted-foreground"> · {c.detail}</span>}
                  </span>
                  <StatusBadge status={c.ok ? 'READY' : 'FAILED'} label={c.ok ? 'Works' : 'Down'} />
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
        <Card className="gap-4">
          <CardHeader>
            <CardTitle className="text-base">Today</CardTitle>
          </CardHeader>
          <CardContent>
            <DetailList
              items={[
                { label: 'AI spend', value: `$${health.ai.costUsd.toFixed(2)}` },
                {
                  label: 'AI calls',
                  value: `${formatCount(health.ai.runs)}, ${formatCount(health.ai.failed)} without a usable answer`,
                },
                {
                  label: 'Payment webhooks waiting',
                  value: formatCount(health.webhooks.waiting),
                },
                { label: 'Payment webhooks failed', value: alarming(health.webhooks.failed) },
              ]}
            />
            <p className="mt-3 text-xs text-muted-foreground">AI counts start at midnight UTC.</p>
          </CardContent>
        </Card>
      </div>
      <section className="space-y-3" aria-labelledby="queues">
        <div className="flex items-baseline justify-between gap-3">
          <h2 id="queues" className="text-base font-semibold">
            Queues
          </h2>
          <a href="/admin/queues" className="text-sm underline" target="_blank" rel="noreferrer">
            Open the job dashboard
          </a>
        </div>
        <DataTable
          columns={QUEUES}
          rows={health.queues.map((q) => ({ ...q, id: q.name }))}
          caption="Queues"
        />
      </section>
      <section className="space-y-3" aria-labelledby="providers">
        <h2 id="providers" className="text-base font-semibold">
          Providers, last 24 hours
        </h2>
        {health.providers.length === 0 ? (
          <p className="text-sm text-muted-foreground">No provider was called.</p>
        ) : (
          <DataTable
            columns={PROVIDERS}
            rows={health.providers.map((p) => ({ ...p, id: p.provider }))}
            caption="Providers"
          />
        )}
      </section>
    </div>
  );
}
