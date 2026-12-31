'use client';

// Shared by the reports (PRD ANA-01 to ANA-04, ANA-08; ADR-0068).
import type { CampaignFigures, RangeKey } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@lga/ui/components/dropdown-menu';
import { cn } from '@lga/ui/lib/utils';
import { Download, Loader2 } from 'lucide-react';
import Link from 'next/link';
import type { Column } from '@/components/data-table';
import { PageHeader } from '@/components/data';
import { RangeSwitch } from '@/components/range-switch';
import { formatCount, formatDay, formatPercent } from '@/lib/format';
import { useCsvExport } from '@/lib/use-csv-export';
import { useCan, useWorkspace } from '@/lib/workspace-context';

export interface ReportDates {
  range: RangeKey;
  from: string;
  to: string;
  timezone: string;
}

const period = (d: ReportDates) => `${formatDay(d.from)} – ${formatDay(d.to)} (${d.timezone})`;

const TABS = [
  { path: 'analytics', label: 'Overview' },
  { path: 'analytics/deliverability', label: 'Deliverability' },
  { path: 'analytics/usage', label: 'Usage' },
] as const;

export function AnalyticsHeader({
  dates,
  path,
}: {
  dates: ReportDates;
  path: (typeof TABS)[number]['path'];
}) {
  const { href } = useWorkspace();
  return (
    <div className="space-y-4">
      <PageHeader
        title="Analytics"
        description={period(dates)}
        actions={
          <>
            <RangeSwitch value={dates.range} basePath={href(path)} />
            <ExportMenu range={dates.range} />
          </>
        }
      />
      <nav aria-label="Reports" className="flex gap-1 border-b">
        {TABS.map((t) => (
          <Link
            key={t.path}
            href={`${href(t.path)}?range=${dates.range}`}
            aria-current={t.path === path ? 'page' : undefined}
            className={cn(
              '-mb-px inline-flex min-h-11 items-center border-b-2 px-3 text-sm font-medium transition-colors',
              t.path === path
                ? 'border-foreground'
                : 'border-transparent text-muted-foreground hover:text-foreground',
            )}
          >
            {t.label}
          </Link>
        ))}
      </nav>
    </div>
  );
}

export function CampaignReportHeader({
  dates,
  campaign,
}: {
  dates: ReportDates;
  campaign: { id: string; name: string };
}) {
  const { href } = useWorkspace();
  return (
    <PageHeader
      title={campaign.name}
      description={period(dates)}
      back={{ href: `${href('analytics')}?range=${dates.range}`, label: 'Analytics' }}
      actions={
        <>
          <RangeSwitch value={dates.range} basePath={href(`analytics/campaigns/${campaign.id}`)} />
          <Button asChild variant="outline" className="min-h-11 sm:min-h-9">
            <Link href={href(`campaigns/${campaign.id}`)}>Open campaign</Link>
          </Button>
        </>
      }
    />
  );
}

/** Three CSV files for Owners and Admins; Members and Read-only do not see it. */
function ExportMenu({ range }: { range: RangeKey }) {
  const canExport = useCan('contacts.export');
  const { run, pending, dialog } = useCsvExport();
  if (!canExport) return null;
  const files = [
    { label: 'Campaign results (this range)', path: 'exports/campaign-results', noun: 'row' },
    { label: 'All leads', path: 'exports/leads', noun: 'lead' },
    { label: 'All meetings', path: 'exports/meetings', noun: 'meeting' },
  ];
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" className="min-h-11 sm:min-h-9" disabled={pending}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Download aria-hidden />}
            {pending ? 'Exporting…' : 'Export CSV'}
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {files.map(({ label, path, noun }) => (
            <DropdownMenuItem
              key={path}
              className="min-h-11 sm:min-h-8"
              onSelect={() =>
                void run({ path, noun, body: path === 'exports/campaign-results' ? { range } : {} })
              }
            >
              {label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      {dialog}
    </>
  );
}

/** The figure columns of a campaign, step or mailbox table: cards show the first ones. */
export function figureColumns<T extends CampaignFigures>(): Column<T>[] {
  const count = (
    key: keyof CampaignFigures,
    header: string,
    priority: 1 | 2 | 3,
    mobile?: 'meta',
  ): Column<T> => ({
    key,
    header,
    align: 'right',
    priority,
    ...(mobile ? { mobile } : {}),
    cell: (r) => (
      <>
        {formatCount(r[key])}
        {mobile && <span className="sm:hidden"> {header.toLowerCase()}</span>}
      </>
    ),
  });
  const percent = (
    key: keyof CampaignFigures,
    header: string,
    priority: 1 | 2 | 3,
    mobile?: 'meta',
  ): Column<T> => ({
    ...count(key, header, priority, mobile),
    cell: (r) => (
      <>
        {formatPercent(r[key])}
        {mobile && <span className="sm:hidden"> {header.toLowerCase()}</span>}
      </>
    ),
  });
  return [
    count('sent', 'Sent', 1, 'meta'),
    percent('replyRate', 'Reply rate', 1, 'meta'),
    percent('positiveReplyRate', 'Positive', 2),
    count('meetings', 'Meetings', 2, 'meta'),
    percent('hardBounceRate', 'Bounce (hard)', 2, 'meta'),
    percent('unsubscribeRate', 'Unsubscribed', 3),
  ];
}
