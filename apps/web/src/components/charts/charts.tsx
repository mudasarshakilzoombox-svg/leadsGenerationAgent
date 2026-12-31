'use client';

import type { Kpi } from '@lga/contracts';
import { cn } from '@lga/ui/lib/utils';
import { ArrowDownRight, ArrowUpRight, Minus } from 'lucide-react';
import dynamic from 'next/dynamic';
import { ChartSkeleton } from '@/components/states';
import type { TrendPoint, TrendSeries } from './recharts-impl';
import { formatChange, formatCount, formatPercent } from '@/lib/format';

const TrendChartImpl = dynamic(() => import('./recharts-impl'), {
  ssr: false,
  loading: () => <ChartSkeleton className="h-full" />,
});
const MiniLineChartImpl = dynamic(
  () => import('./recharts-impl').then((m) => m.MiniLineChartImpl),
  { ssr: false, loading: () => <ChartSkeleton className="h-full" /> },
);
const BarChartImpl = dynamic(() => import('./recharts-impl').then((m) => m.BarChartImpl), {
  ssr: false,
  loading: () => <ChartSkeleton className="h-full" />,
});

export function KpiTile({ kpi }: { kpi: Kpi }) {
  const value = kpi.format === 'percent' ? formatPercent(kpi.value) : formatCount(kpi.value);
  const good =
    kpi.change === null || kpi.change === 0 ? null : kpi.change > 0 === kpi.higherIsBetter;
  const Icon =
    kpi.change === null || kpi.change === 0
      ? Minus
      : kpi.change > 0
        ? ArrowUpRight
        : ArrowDownRight;
  return (
    <div className="flex flex-col gap-1 rounded-lg border bg-card p-4">
      <p className="text-xs font-medium text-muted-foreground">{kpi.label}</p>
      <p className="tabular text-2xl font-semibold tracking-tight">{value}</p>
      <p
        className={cn(
          'flex items-center gap-1 text-xs',
          good === null
            ? 'text-muted-foreground'
            : good
              ? 'text-success-text'
              : 'text-destructive-text',
        )}
      >
        <Icon className="size-3.5" aria-hidden />
        {formatChange(kpi.change)}
      </p>
    </div>
  );
}

const REPLIES: TrendSeries = { key: 'replies', name: 'Replies', color: 'var(--chart-1)' };

/** Sent per day against replies or bounces, with a table for screen readers (PRD §10.3). */
export function TrendChart({
  data,
  second = REPLIES,
  className,
}: {
  data: TrendPoint[];
  second?: TrendSeries;
  className?: string;
}) {
  return (
    <figure className={cn('space-y-3', className)}>
      <div className="h-64" aria-hidden>
        <TrendChartImpl data={data} second={second} />
      </div>
      <figcaption className="flex items-center gap-4 text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-chart-2" /> Sent
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="size-2 rounded-full" style={{ background: second.color }} />{' '}
          {second.name}
        </span>
      </figcaption>
      <table className="sr-only">
        <caption>Emails sent and {second.name.toLowerCase()} per day</caption>
        <thead>
          <tr>
            <th scope="col">Date</th>
            <th scope="col">Sent</th>
            <th scope="col">{second.name}</th>
          </tr>
        </thead>
        <tbody>
          {data.map((p) => (
            <tr key={p.date}>
              <td>{p.date}</td>
              <td>{p.sent}</td>
              <td>{p[second.key]}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

export function BarBreakdown({
  data,
  caption,
  className,
}: {
  data: { label: string; value: number }[];
  caption: string;
  className?: string;
}) {
  return (
    <figure className={cn('space-y-2', className)}>
      <div className="h-48" aria-hidden>
        <BarChartImpl data={data} />
      </div>
      <table className="sr-only">
        <caption>{caption}</caption>
        <tbody>
          {data.map((d) => (
            <tr key={d.label}>
              <th scope="row">{d.label}</th>
              <td>{d.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/** A small daily line for one metric, with a screen-reader table alternative. */
export function MiniLineChart({
  data,
  name,
  color,
  className,
}: {
  data: { date: string; value: number }[];
  name: string;
  color?: string;
  className?: string;
}) {
  return (
    <figure className={cn('m-0', className)}>
      <div className="h-full" aria-hidden>
        <MiniLineChartImpl data={data} name={name} {...(color ? { color } : {})} />
      </div>
      <table className="sr-only">
        <caption>{name} per day</caption>
        <tbody>
          {data.map((d) => (
            <tr key={d.date}>
              <th scope="row">{d.date}</th>
              <td>{d.value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}
