'use client';

import type { Usage } from '@lga/contracts';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import Link from 'next/link';
import { MiniLineChart } from '@/components/charts/charts';
import { Meter } from '@/components/data';
import { creditActionLabel } from '@/features/billing-credits';
import { useWorkspace } from '@/lib/workspace-context';
import { AnalyticsHeader } from './shared';

const credits = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 1 });

/** ANA-04: credits in the range, and what the plan allows now. */
export function UsageView({ data }: { data: Usage }) {
  const { href } = useWorkspace();
  const { emails, mailboxes, seats } = data.limits;
  return (
    <div className="space-y-6">
      <AnalyticsHeader dates={data} path="analytics/usage" />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Card className="gap-4">
          <CardHeader>
            <CardTitle className="text-base">Credits used</CardTitle>
            <CardDescription>{credits(data.credits.remaining)} credits remaining</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="tabular text-3xl font-semibold tracking-tight">
              {credits(data.credits.used)}
            </p>
            {data.credits.byAction.length === 0 ? (
              <p className="text-sm text-muted-foreground">No credits used in this range.</p>
            ) : (
              <>
                <MiniLineChart
                  data={data.credits.series}
                  name="Credits used"
                  color="var(--chart-2)"
                  className="h-40"
                />
                <ul className="divide-y" aria-label="Credits by type">
                  {data.credits.byAction.map((a) => (
                    <li key={a.action} className="flex justify-between gap-3 py-2.5 text-sm">
                      <span>{creditActionLabel(a.action)}</span>
                      <span className="tabular font-medium">{credits(a.credits)}</span>
                    </li>
                  ))}
                </ul>
              </>
            )}
          </CardContent>
        </Card>
        <Card className="gap-4">
          <CardHeader>
            <CardTitle className="text-base">Plan limits</CardTitle>
            <CardDescription>What you use of your plan right now.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <Meter
              label={`Emails sent (${emails.period})`}
              used={emails.used}
              limit={emails.limit}
            />
            <Meter label="Mailboxes" used={mailboxes.used} limit={mailboxes.limit} />
            <Meter label="Seats (incl. pending invites)" used={seats.used} limit={seats.limit} />
            <Link
              href={href('billing')}
              className="inline-flex min-h-11 items-center text-sm font-medium underline underline-offset-4 sm:min-h-0"
            >
              Open billing
            </Link>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
