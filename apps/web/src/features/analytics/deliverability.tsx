'use client';

import { LocalTime } from '@/components/local-time';
import {
  type Deliverability,
  INBOX_STATUS_LABELS,
  MAILBOX_BOUNCE_PAUSE,
  MAILBOX_STATUS_REASON_TEXT,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { TrendChart } from '@/components/charts/charts';
import { type Column, DataTable } from '@/components/data-table';
import { StatusBadge } from '@/components/data';
import { EmptyState } from '@/components/states';
import { formatCount, formatPercent } from '@/lib/format';
import { useWorkspace } from '@/lib/workspace-context';
import { AnalyticsHeader } from './shared';

const ALL = 'all';
const RECORDS = [
  ['spf', 'SPF'],
  ['dkim', 'DKIM'],
  ['dmarc', 'DMARC'],
  ['mx', 'MX'],
] as const;

type Bounces = Pick<
  Deliverability['mailboxes'][number],
  'sent' | 'hardBounced' | 'softBounced' | 'rejected' | 'hardBounceRate'
>;

function bounceColumns<T extends Bounces>(): Column<T>[] {
  const count = (key: 'hardBounced' | 'rejected' | 'softBounced', header: string): Column<T> => ({
    key,
    header,
    align: 'right',
    priority: 3,
    cell: (r) => formatCount(r[key]),
  });
  return [
    {
      key: 'sent',
      header: 'Sent',
      align: 'right',
      mobile: 'meta',
      cell: (r) => (
        <>
          {formatCount(r.sent)}
          <span className="sm:hidden"> sent</span>
        </>
      ),
    },
    {
      key: 'rate',
      header: 'Bounce (hard)',
      align: 'right',
      mobile: 'meta',
      cell: (r) => (
        <>
          {formatPercent(r.hardBounceRate)}
          <span className="sm:hidden"> bounce</span>
        </>
      ),
    },
    count('hardBounced', 'Hard bounces'),
    count('rejected', 'Refused at once'),
    count('softBounced', 'Soft bounces'),
  ];
}

/** ANA-03: bounces, DNS records and why mailboxes stopped. */
export function DeliverabilityView({ data }: { data: Deliverability }) {
  const { href } = useWorkspace();
  const [mailbox, setMailbox] = useState(ALL);
  const chosen = data.mailboxes.find((m) => m.id === mailbox);
  const series = chosen?.series ?? data.series;
  return (
    <div className="space-y-6">
      <AnalyticsHeader dates={data} path="analytics/deliverability" />
      {data.mailboxes.length === 0 && data.domains.length === 0 ? (
        <EmptyState
          icon={ShieldCheck}
          title="No mailbox connected"
          description="Bounces and DNS checks appear once a mailbox is connected."
          action={
            <Button asChild className="min-h-11 sm:min-h-9">
              <Link href={href('integrations')}>Open channels</Link>
            </Button>
          }
        />
      ) : (
        <>
          <Card className="gap-4">
            <CardHeader>
              <CardTitle className="text-base">Sent vs hard bounces</CardTitle>
              <CardDescription>
                A mailbox pauses by itself when more than{' '}
                {formatPercent(MAILBOX_BOUNCE_PAUSE.maxRate)} of its emails hard-bounce within{' '}
                {MAILBOX_BOUNCE_PAUSE.windowDays} days (from {MAILBOX_BOUNCE_PAUSE.minSends} emails
                sent).
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {data.mailboxes.length > 1 && (
                <Select value={chosen ? mailbox : ALL} onValueChange={setMailbox}>
                  <SelectTrigger
                    className="min-h-11 w-full sm:min-h-9 sm:w-72"
                    aria-label="Mailbox"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={ALL}>All mailboxes</SelectItem>
                    {data.mailboxes.map((m) => (
                      <SelectItem key={m.id} value={m.id}>
                        {m.emailAddress}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              {series.some((p) => p.sent || p.hardBounced) ? (
                <TrendChart
                  data={series.map((p) => ({ date: p.date, sent: p.sent, bounces: p.hardBounced }))}
                  second={{ key: 'bounces', name: 'Hard bounces', color: 'var(--chart-4)' }}
                />
              ) : (
                <p className="text-sm text-muted-foreground">Nothing was sent in this range.</p>
              )}
            </CardContent>
          </Card>
          <section className="space-y-3" aria-labelledby="deliverability-mailboxes">
            <h2 id="deliverability-mailboxes" className="text-base font-semibold">
              Mailboxes
            </h2>
            {data.mailboxes.length === 0 ? (
              <p className="text-sm text-muted-foreground">No mailbox connected.</p>
            ) : (
              <DataTable
                caption="Bounces by mailbox"
                rows={data.mailboxes}
                columns={[
                  {
                    key: 'mailbox',
                    header: 'Mailbox',
                    mobile: 'title',
                    cell: (m) => m.emailAddress,
                  },
                  {
                    key: 'status',
                    header: 'Status',
                    mobile: 'meta',
                    cell: (m) => (
                      <StatusBadge status={m.status} label={INBOX_STATUS_LABELS[m.status]} />
                    ),
                  },
                  ...bounceColumns<Deliverability['mailboxes'][number]>(),
                ]}
              />
            )}
          </section>
          <section className="space-y-3" aria-labelledby="deliverability-domains">
            <h2 id="deliverability-domains" className="text-base font-semibold">
              Sending domains
            </h2>
            {data.domains.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                No own domain. Mailbox providers like Gmail manage these records themselves.
              </p>
            ) : (
              <DataTable
                caption="Bounces and DNS records by sending domain"
                rows={data.domains}
                columns={[
                  { key: 'domain', header: 'Domain', mobile: 'title', cell: (d) => d.domain },
                  {
                    key: 'dns',
                    header: 'DNS records',
                    mobile: 'meta',
                    cell: (d) => (
                      <span className="flex flex-wrap gap-1">
                        {RECORDS.map(([key, label]) => (
                          <StatusBadge
                            key={key}
                            status={d[key]}
                            label={`${label} ${d[key].toLowerCase()}`}
                          />
                        ))}
                      </span>
                    ),
                  },
                  ...bounceColumns<Deliverability['domains'][number]>(),
                ]}
              />
            )}
          </section>
          <section className="space-y-3" aria-labelledby="deliverability-pauses">
            <h2 id="deliverability-pauses" className="text-base font-semibold">
              Interruptions
            </h2>
            {data.pauses.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                Every mailbox kept sending in this range.
              </p>
            ) : (
              <ul className="divide-y rounded-lg border bg-card">
                {data.pauses.map((p) => (
                  <li key={p.id} className="space-y-1 p-4 text-sm">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium break-all">{p.emailAddress}</span>
                      <StatusBadge status={p.status} label={INBOX_STATUS_LABELS[p.status]} />
                      <span className="text-muted-foreground">
                        <LocalTime iso={p.at} time />
                        {p.automatic ? ' · automatic' : ''}
                      </span>
                    </div>
                    {p.reason && (
                      <p className="text-muted-foreground">
                        {MAILBOX_STATUS_REASON_TEXT[p.reason]}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </div>
  );
}
