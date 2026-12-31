'use client';

import { LocalTime, useLocalDates } from '@/components/local-time';
import {
  CONTACTS_WARN_PERCENT,
  type Billing,
  ChangeResultSchema,
  type CreditBalance,
  type CreditHistoryPage,
  type PlanChoice,
  type SubscriptionState,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { cn } from '@lga/ui/lib/utils';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { CalendarClock, Check, Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { Meter, PageHeader, StatusBadge } from '@/components/data';
import { CreditsSection } from '@/features/billing-credits';
import { api, idempotencyKey } from '@/lib/api/client';
import { emailsLabel, formatMoney, humanize } from '@/lib/format';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { PacksDialog } from './packs-dialog';
import { PlanDialog } from './plan-dialog';
import { billingError, isPaidPlan, subscriptionKey, usePortal, useSubscription } from './shared';

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * Plans, payment and credits (BIL-01 to BIL-06, ADR-0069). Every member sees it; only the Owner
 * acts. Cards, invoices and cancelling live on Stripe's portal; plan changes live here.
 */
export function BillingView({
  data,
  state: initialState,
  credits,
  history,
}: {
  data: Billing;
  state: SubscriptionState;
  credits: CreditBalance;
  history: CreditHistoryPage;
}) {
  const { localDate } = useLocalDates();
  const isOwner = useCan('billing.manage');
  const state = useSubscription(initialState).data;
  const portal = usePortal();
  const [dialog, setDialog] = useState<PlanChoice | 'packs' | null>(null);
  const [yearly, setYearly] = useState(state.subscription?.interval === 'ANNUAL');
  const { usage, plan } = data;
  const sub = state.subscription;
  const running = sub !== null && sub.status !== 'CANCELED' && sub.status !== 'INCOMPLETE';
  const online = running && sub.selfService;
  const current: PlanChoice | null =
    online && isPaidPlan(sub.planKey)
      ? {
          planKey: sub.planKey,
          interval: sub.interval,
          extraSeats: sub.extraSeats,
          extraMailboxes: sub.extraMailboxes,
        }
      : null;
  const canPay = isOwner && state.paymentsAvailable;
  /** Why plans cannot be chosen right now; null when they can. */
  const blocked = !isOwner
    ? 'Only the workspace Owner can change the plan.'
    : !state.paymentsAvailable
      ? 'Online payments are not set up yet. Contact us to change your plan.'
      : running && !sub.selfService
        ? 'Your plan is arranged with us directly. Contact us to change it.'
        : online && sub.status !== 'ACTIVE'
          ? 'Pay the open invoice first. Then you can change the plan.'
          : online && sub.cancelAt
            ? 'Your plan is ending. Keep it first, then you can change it.'
            : null;
  const canBuyPacks = canPay && state.workspaceStatus === 'ACTIVE';

  const facts = [
    running && `${sub.interval === 'ANNUAL' ? 'Billed yearly' : 'Billed monthly'}`,
    running && sub.extraSeats > 0 && plural(sub.extraSeats, 'extra seat'),
    running &&
      sub.extraMailboxes > 0 &&
      plural(sub.extraMailboxes, 'extra mailbox', 'extra mailboxes'),
  ].filter(Boolean);

  return (
    <div className="space-y-6">
      <PageHeader title="Billing" description="Your plan, usage this period and available plans." />
      {running && <PlannedChange state={state} canUndo={isOwner && state.paymentsAvailable} />}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        <Card className="gap-4">
          <CardHeader>
            <CardDescription>
              {state.readOnly?.reason === 'CANCELED' ? 'Last plan' : 'Current plan'}
            </CardDescription>
            <CardTitle className="text-2xl">{plan.name}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p className="text-muted-foreground">
              {state.workspaceStatus === 'TRIALING' && state.trialEndsAt
                ? `Trial ends ${localDate(state.trialEndsAt)}.`
                : running
                  ? `${facts.join(' · ')} · ${sub.cancelAt ? 'ends' : 'renews'} ${localDate(sub.cancelAt ?? sub.currentPeriodEnd)}`
                  : state.readOnly
                    ? `Ended ${localDate(state.readOnly.since)}.`
                    : `${formatMoney(plan.priceMonthlyCents)} per month`}
            </p>
            <StatusBadge status={state.workspaceStatus} />
            <div className="flex flex-wrap gap-2 pt-2">
              {current && blocked === null && (
                <Button className="h-11 sm:h-9" onClick={() => setDialog(current)}>
                  Change seats or mailboxes
                </Button>
              )}
              {!running && blocked === null && (
                <Button asChild className="h-11 sm:h-9">
                  <a href="#plans">Choose a plan</a>
                </Button>
              )}
              {canPay && sub?.selfService && (
                <Button
                  variant="outline"
                  className="h-11 sm:h-9"
                  disabled={portal.isPending || portal.isSuccess}
                  onClick={() => portal.mutate()}
                >
                  {(portal.isPending || portal.isSuccess) && (
                    <Loader2 className="animate-spin" aria-hidden />
                  )}
                  Card, invoices and cancelling
                </Button>
              )}
            </div>
            {blocked && <p className="text-xs text-muted-foreground">{blocked}</p>}
          </CardContent>
        </Card>
        <Card className="gap-4 lg:col-span-2">
          <CardHeader>
            <CardTitle className="text-base">Usage</CardTitle>
            <CardDescription>What you use of your plan right now.</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-1 gap-5 sm:grid-cols-2">
            <Meter
              label="Seats (incl. pending invites)"
              used={usage.seats.used}
              limit={usage.seats.limit}
            />
            <Meter label="Mailboxes" {...usage.mailboxes} />
            <Meter label="Businesses" {...usage.businessProfiles} />
            <Meter label="Active campaigns" {...usage.activeCampaigns} />
            <Meter
              label="Contacts stored"
              {...usage.contacts}
              warnPercent={CONTACTS_WARN_PERCENT}
            />
            <Meter
              label={emailsLabel(usage.emails.period)}
              used={usage.emails.used}
              limit={usage.emails.limit}
            />
          </CardContent>
        </Card>
      </div>
      <CreditsSection
        initialBalance={credits}
        initialHistory={history}
        action={
          isOwner ? (
            <div className="space-y-2">
              <Button
                variant="outline"
                className="h-11 sm:h-9"
                disabled={!canBuyPacks}
                aria-describedby={canBuyPacks ? undefined : 'packs-why'}
                onClick={() => setDialog('packs')}
              >
                Buy credits
              </Button>
              {!canBuyPacks && (
                <p id="packs-why" className="text-xs text-muted-foreground">
                  {!state.paymentsAvailable
                    ? 'Online payments are not set up yet.'
                    : state.workspaceStatus === 'PAST_DUE'
                      ? 'Pay the open invoice first.'
                      : 'Credit packs are for paid plans. Choose a plan first.'}
                </p>
              )}
            </div>
          ) : null
        }
      />
      <section className="space-y-3" aria-labelledby="plans">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 id="plans" className="scroll-mt-20 text-base font-semibold">
            Plans
          </h2>
          <fieldset className="flex rounded-lg border p-1">
            <legend className="sr-only">Show prices</legend>
            {[false, true].map((value) => (
              <button
                key={String(value)}
                type="button"
                aria-pressed={yearly === value}
                onClick={() => setYearly(value)}
                className={cn(
                  'min-h-11 rounded-md px-4 text-sm font-medium sm:min-h-9',
                  yearly === value ? 'bg-primary text-primary-foreground' : 'text-muted-foreground',
                )}
              >
                {value ? 'Yearly' : 'Monthly'}
              </button>
            ))}
          </fieldset>
        </div>
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
          {data.catalog.map((p) => (
            <PlanCard
              key={p.key}
              plan={p}
              yearly={yearly}
              isCurrent={p.key === state.planKey && !state.readOnly}
              switching={running}
              blocked={blocked !== null}
              onChoose={() =>
                isPaidPlan(p.key) &&
                setDialog({
                  planKey: p.key,
                  interval: yearly ? 'ANNUAL' : 'MONTHLY',
                  extraSeats: current?.extraSeats ?? 0,
                  extraMailboxes: current?.extraMailboxes ?? 0,
                })
              }
            />
          ))}
        </div>
      </section>
      {dialog === 'packs' ? (
        <PacksDialog packs={data.packs} onClose={() => setDialog(null)} />
      ) : dialog ? (
        <PlanDialog
          catalog={data.catalog}
          start={dialog}
          current={current}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </div>
  );
}

function PlanCard({
  plan: p,
  yearly,
  isCurrent,
  switching,
  blocked,
  onChoose,
}: {
  plan: Billing['catalog'][number];
  yearly: boolean;
  isCurrent: boolean;
  switching: boolean;
  blocked: boolean;
  onChoose: () => void;
}) {
  const price = yearly ? p.priceAnnualPerMonthCents : p.priceMonthlyCents;
  return (
    <div
      className={cn(
        'flex flex-col gap-4 rounded-lg border bg-card p-5',
        isCurrent && 'border-brand ring-1 ring-brand',
      )}
    >
      <div className="space-y-1">
        <h3 className="font-semibold">{p.name}</h3>
        <p className="text-2xl font-semibold tracking-tight">
          {formatMoney(price)}
          {price !== null && (
            <span className="text-sm font-normal text-muted-foreground"> / month</span>
          )}
        </p>
        {price !== null && (
          <p className="text-xs text-muted-foreground">
            {yearly ? `${formatMoney(price * 12)} billed yearly` : 'Billed monthly'}, before tax
          </p>
        )}
      </div>
      <ul className="flex-1 space-y-1.5 text-sm text-muted-foreground">
        {[
          plural(p.seats, 'seat'),
          plural(p.mailboxes, 'mailbox', 'mailboxes'),
          plural(p.businessProfiles, 'business', 'businesses'),
          p.emailsPerMonth
            ? `${p.emailsPerMonth.toLocaleString('en-US')} emails / month`
            : '100 emails total',
          `${p.monthlyCredits.toLocaleString('en-US')} credits${p.priceMonthlyCents === null ? '' : ' / month'}`,
          `${p.contactsStored.toLocaleString('en-US')} contacts`,
        ].map((f) => (
          <li key={f} className="flex items-center gap-2">
            <Check className="size-3.5 shrink-0 text-success" aria-hidden />
            {f}
          </li>
        ))}
      </ul>
      {isCurrent ? (
        <p className="text-sm font-medium text-brand-text">Current plan</p>
      ) : isPaidPlan(p.key) ? (
        <Button
          variant="outline"
          className="h-11 w-full sm:h-9"
          disabled={blocked}
          onClick={onChoose}
        >
          {switching ? `Change to ${p.name}` : `Choose ${p.name}`}
        </Button>
      ) : null}
    </div>
  );
}

/** A change or an end that is already decided, and the way back. */
function PlannedChange({ state, canUndo }: { state: SubscriptionState; canUndo: boolean }) {
  const { base, membership } = useWorkspace();
  const client = useQueryClient();
  const router = useRouter();
  const sub = state.subscription!;
  const undo = useMutation({
    mutationFn: () =>
      api(`${base}/billing/change`, ChangeResultSchema, {
        method: 'DELETE',
        headers: { 'Idempotency-Key': idempotencyKey() },
      }),
    onSuccess: (result) => {
      client.setQueryData(subscriptionKey(membership.workspace.id), result.state);
      toast.success('You keep your current plan.');
      router.refresh();
    },
    onError: (error) => toast.error(billingError(error)),
  });
  const change = sub.pendingChange;
  if (!change && !sub.cancelAt) return null;
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-warning/40 bg-warning/5 p-4 text-sm sm:flex-row sm:items-center sm:justify-between">
      <p className="flex items-start gap-2">
        <CalendarClock className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
        <span>
          {sub.cancelAt ? (
            <>
              <span className="font-medium">
                Your plan ends on <LocalTime iso={sub.cancelAt} />.
              </span>{' '}
              Everything works until then. After that you can view and export, but not send.
            </>
          ) : (
            <>
              <span className="font-medium">
                Your plan changes to {humanize(change!.planKey)} (
                {change!.interval === 'ANNUAL' ? 'yearly' : 'monthly'}) on{' '}
                <LocalTime iso={change!.at} />.
              </span>{' '}
              {plural(change!.extraSeats, 'extra seat')} and{' '}
              {plural(change!.extraMailboxes, 'extra mailbox', 'extra mailboxes')}.
            </>
          )}
        </span>
      </p>
      {canUndo && sub.selfService && (
        <Button
          variant="outline"
          className="h-11 shrink-0 sm:h-9"
          disabled={undo.isPending}
          onClick={() => undo.mutate()}
        >
          {undo.isPending && <Loader2 className="animate-spin" aria-hidden />}
          Keep my plan
        </Button>
      )}
    </div>
  );
}
