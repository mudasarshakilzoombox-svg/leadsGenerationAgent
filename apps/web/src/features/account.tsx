'use client';

import type { Billing, CreditBalance, CreditHistoryPage } from '@lga/contracts';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { cn } from '@lga/ui/lib/utils';
import { Check } from 'lucide-react';
import { Meter, PageHeader, StatusBadge } from '@/components/data';
import { ComingSoon, PhaseNote } from '@/components/states';
import { formatDate, formatMoney, humanize } from '@/lib/format';
import { PHASE } from '@/lib/navigation';
import { useCan } from '@/lib/workspace-context';
import { CreditsSection } from './billing-credits';

// ------------------------------------------------------------------ billing

export function BillingView({
  data,
  credits,
  history,
}: {
  data: Billing;
  credits: CreditBalance;
  history: CreditHistoryPage;
}) {
  const isOwner = useCan('billing.manage');
  const { usage, plan } = data;
  return (
    <div className="space-y-6">
      <PageHeader title="Billing" description="Your plan, usage this period and available plans." />
      <div className="grid-cols-1 grid gap-6 lg:grid-cols-3">
        <Card className="gap-4">
          <CardHeader>
            <CardDescription>Current plan</CardDescription>
            <CardTitle className="text-2xl">{plan.name}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p className="text-muted-foreground">
              {plan.status === 'TRIALING' && plan.trialEndsAt
                ? `Trial ends ${formatDate(plan.trialEndsAt)}.`
                : data.subscription
                  ? `${humanize(data.subscription.billingInterval)} · renews ${formatDate(data.subscription.currentPeriodEnd)}`
                  : `${formatMoney(plan.priceMonthlyCents)} per month`}
            </p>
            <StatusBadge status={plan.status} />
            <div className="flex flex-wrap gap-2 pt-2">
              {isOwner ? (
                <>
                  <ComingSoon
                    phase={PHASE.billing}
                    label="Upgrade plan"
                    variant="default"
                    size="sm"
                  />
                  <ComingSoon phase={PHASE.billing} label="Buy credits" size="sm" />
                </>
              ) : (
                <p className="text-xs text-muted-foreground">
                  Only the workspace Owner can change the plan.
                </p>
              )}
            </div>
          </CardContent>
        </Card>
        <Card className="gap-4 lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">Usage</CardTitle>
            <CardDescription>Period {usage.emails.period}</CardDescription>
          </CardHeader>
          <CardContent className="grid-cols-1 grid gap-5 sm:grid-cols-2">
            <Meter
              label="Seats (incl. pending invites)"
              used={usage.seats.used}
              limit={usage.seats.limit}
            />
            <Meter
              label="Contacts stored"
              used={usage.contacts.used}
              limit={usage.contacts.limit}
            />
            <Meter label="Emails sent" used={usage.emails.used} limit={usage.emails.limit} />
          </CardContent>
        </Card>
      </div>
      <CreditsSection initialBalance={credits} initialHistory={history} />
      <section className="space-y-3" aria-labelledby="plans">
        <h2 id="plans" className="text-base font-semibold">
          Plans
        </h2>
        <div className="grid-cols-1 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {data.catalog.map((p) => {
            const current = p.key === plan.key;
            return (
              <div
                key={p.key}
                className={cn(
                  'flex flex-col gap-4 rounded-lg border bg-card p-5',
                  current && 'border-brand ring-1 ring-brand',
                )}
              >
                <div className="space-y-1">
                  <p className="font-semibold">{p.name}</p>
                  <p className="text-2xl font-semibold tracking-tight">
                    {formatMoney(p.priceMonthlyCents)}
                    {p.priceMonthlyCents !== null && (
                      <span className="text-sm font-normal text-muted-foreground"> / month</span>
                    )}
                  </p>
                </div>
                <ul className="flex-1 space-y-1.5 text-sm text-muted-foreground">
                  {[
                    `${p.seats} seats`,
                    `${p.mailboxes} mailboxes`,
                    p.emailsPerMonth
                      ? `${p.emailsPerMonth.toLocaleString('en-US')} emails / month`
                      : '100 emails total',
                    `${p.monthlyCredits.toLocaleString('en-US')} credits${p.priceMonthlyCents === null ? '' : ' / month'}`,
                    `${p.contactsStored.toLocaleString('en-US')} contacts`,
                  ].map((f) => (
                    <li key={f} className="flex items-center gap-2">
                      <Check className="size-3.5 text-success" aria-hidden />
                      {f}
                    </li>
                  ))}
                </ul>
                {current ? (
                  <p className="text-sm font-medium text-brand">Current plan</p>
                ) : (
                  <ComingSoon
                    phase={PHASE.billing}
                    label={`Choose ${p.name}`}
                    size="sm"
                    className="w-full"
                    reason={isOwner ? undefined : 'Only the Owner can change plans.'}
                  />
                )}
              </div>
            );
          })}
        </div>
        <PhaseNote phase={PHASE.billing}>
          Checkout, invoices and credit packs arrive with the billing module.
        </PhaseNote>
      </section>
    </div>
  );
}
