'use client';

import { LocalTime } from '@/components/local-time';
import {
  type Billing,
  ChangePreviewSchema,
  ChangeResultSchema,
  MAX_ADD_ONS,
  type OverLimit,
  type PlanChoice,
  type SubscriptionState,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Input } from '@lga/ui/components/input';
import { Label } from '@lga/ui/components/label';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { formatCredits } from '@/features/credit-balance';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import { formatDate, formatMoney } from '@/lib/format';
import { useWorkspace } from '@/lib/workspace-context';
import {
  billingError,
  exactMoney,
  LIMIT_LABEL,
  listPrice,
  subscriptionKey,
  useCheckout,
} from './shared';

const same = (a: PlanChoice, b: PlanChoice) =>
  a.planKey === b.planKey &&
  a.interval === b.interval &&
  a.extraSeats === b.extraSeats &&
  a.extraMailboxes === b.extraMailboxes;

function useDebounced<T>(value: T, ms = 400): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

function Quantity({
  id,
  label,
  hint,
  value,
  onChange,
}: {
  id: string;
  label: string;
  hint: string;
  value: number;
  onChange: (n: number) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={0}
        max={MAX_ADD_ONS}
        value={value}
        aria-describedby={`${id}-hint`}
        className="h-11 sm:h-9"
        onFocus={(e) => e.target.select()}
        onChange={(e) => {
          const n = Math.trunc(Number(e.target.value));
          onChange(Number.isFinite(n) ? Math.min(MAX_ADD_ONS, Math.max(0, n)) : 0);
        }}
      />
      <p id={`${id}-hint`} className="text-xs text-muted-foreground">
        {hint}
      </p>
    </div>
  );
}

/** What must be reduced before a smaller plan is possible (BIL-02 AC2). */
export function OverLimits({ items }: { items: OverLimit[] }) {
  return (
    <div role="alert" className="rounded-lg border border-warning/40 bg-warning/5 p-4 text-sm">
      <p className="font-medium">You use more than this plan includes. Reduce this first:</p>
      <ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">
        {items.map((o) => (
          <li key={o.key}>
            {LIMIT_LABEL[o.key] ?? o.key}: {o.used.toLocaleString('en-US')} in use, the plan
            includes {o.limit.toLocaleString('en-US')}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Choosing a plan with its add-ons (BIL-01, BIL-02). Without a running plan it opens the payment
 * page. With one it shows the provider's price before anything changes.
 */
export function PlanDialog({
  catalog,
  start,
  current,
  onClose,
}: {
  catalog: Billing['catalog'];
  start: PlanChoice;
  /** The running plan; null opens the payment page instead of changing one. */
  current: PlanChoice | null;
  onClose: () => void;
}) {
  const { base, membership } = useWorkspace();
  const router = useRouter();
  const client = useQueryClient();
  const [choice, setChoice] = useState(start);
  const settled = useDebounced(choice);
  const [payUrl, setPayUrl] = useState<string | null>(null);
  const plan = catalog.find((p) => p.key === choice.planKey)!;
  const checkout = useCheckout();
  const changed = current ? !same(choice, current) : true;
  const asking = current !== null && !same(settled, current);

  const preview = useQuery({
    queryKey: ['ws', membership.workspace.id, 'change-preview', settled],
    queryFn: () =>
      api(`${base}/billing/change/preview`, ChangePreviewSchema, {
        method: 'POST',
        body: settled,
      }),
    enabled: asking && payUrl === null,
    staleTime: 60_000,
    gcTime: 0,
    retry: false,
  });
  const ready = same(choice, settled) && asking ? preview.data : undefined;

  const change = useMutation({
    mutationFn: () =>
      api(`${base}/billing/change`, ChangeResultSchema, {
        method: 'POST',
        body: { ...choice, pricedAt: ready!.pricedAt },
        headers: { 'Idempotency-Key': idempotencyKey() },
      }),
    onSuccess: ({ result, paymentUrl, state }) => {
      client.setQueryData<SubscriptionState>(subscriptionKey(membership.workspace.id), state);
      if (result === 'PAYMENT_NEEDED') {
        setPayUrl(paymentUrl);
        return;
      }
      toast.success(
        result === 'CHANGED'
          ? 'Your plan is changed.'
          : `Your plan changes on ${formatDate(state.subscription?.pendingChange?.at)}.`,
      );
      void client.invalidateQueries({ queryKey: ['ws', membership.workspace.id, 'credits'] });
      router.refresh();
      onClose();
    },
    onError: (error) => {
      if (error instanceof ApiError && error.extensions.reason === 'PRICE_EXPIRED') {
        void preview.refetch();
      }
      toast.error(billingError(error));
    },
  });

  const per = choice.interval === 'ANNUAL' ? 'year' : 'month';
  const set = (patch: Partial<PlanChoice>) => setChoice((c) => ({ ...c, ...patch }));
  const busy = change.isPending || checkout.isPending || checkout.isSuccess;

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{current ? `Change to ${plan.name}` : `Choose ${plan.name}`}</DialogTitle>
          <DialogDescription>
            {plan.seats} seats and {plan.mailboxes} mailboxes are included. Add more if you need
            them.
          </DialogDescription>
        </DialogHeader>
        {payUrl ? (
          <div role="alert" className="space-y-3 text-sm">
            <p>
              The payment did not go through, so nothing has changed yet. Finish it on the payment
              page; the new plan starts as soon as it is paid.
            </p>
            <Button asChild className="h-11 sm:h-9">
              <a href={payUrl} target="_blank" rel="noreferrer">
                Finish the payment <ExternalLink aria-hidden />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            </Button>
          </div>
        ) : (
          <div className="space-y-5">
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium">Billing</legend>
              <div className="flex flex-wrap gap-x-6">
                {(['MONTHLY', 'ANNUAL'] as const).map((interval) => (
                  <label key={interval} className="flex min-h-11 items-center gap-2 text-sm">
                    <input
                      type="radio"
                      name="interval"
                      className="size-4 accent-brand"
                      checked={choice.interval === interval}
                      onChange={() => set({ interval })}
                    />
                    {interval === 'MONTHLY' ? 'Monthly' : 'Yearly'}
                  </label>
                ))}
              </div>
            </fieldset>
            {plan.addOns && (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <Quantity
                  id="extra-seats"
                  label="Extra seats"
                  hint={`${formatMoney(plan.addOns.seat)} each per month`}
                  value={choice.extraSeats}
                  onChange={(extraSeats) => set({ extraSeats })}
                />
                <Quantity
                  id="extra-mailboxes"
                  label="Extra mailboxes"
                  hint={`${formatMoney(plan.addOns.mailbox)} each per month`}
                  value={choice.extraMailboxes}
                  onChange={(extraMailboxes) => set({ extraMailboxes })}
                />
              </div>
            )}
            <p className="flex items-baseline justify-between gap-3 border-t pt-4">
              <span className="text-sm text-muted-foreground">Price, before tax</span>
              <span className="tabular text-lg font-semibold">
                {formatMoney(listPrice(plan, choice))} / {per}
              </span>
            </p>
            {current && (
              <div aria-live="polite" className="text-sm">
                {!changed ? (
                  <p className="text-muted-foreground">This is the plan you have now.</p>
                ) : preview.isError && asking ? (
                  <p className="text-destructive-text">
                    {billingError(preview.error)}{' '}
                    <button
                      type="button"
                      className="min-h-11 font-medium underline underline-offset-4"
                      onClick={() => void preview.refetch()}
                    >
                      Try again
                    </button>
                  </p>
                ) : !ready ? (
                  <p className="flex items-center gap-2 text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" aria-hidden /> Checking the price…
                  </p>
                ) : ready.when === 'NOW' ? (
                  <p>
                    You pay{' '}
                    <strong className="tabular">
                      {exactMoney(ready.dueNowMinor, ready.currency)}
                    </strong>{' '}
                    today, tax included, and the change starts at once.
                    {ready.creditsNow > 0 && (
                      <> You get {formatCredits(ready.creditsNow)} credits right away.</>
                    )}
                  </p>
                ) : (
                  <p>
                    You pay nothing today. The change starts on{' '}
                    <strong>
                      <LocalTime iso={ready.effectiveAt} />
                    </strong>
                    , when the period you paid for ends. You can undo it until then.
                  </p>
                )}
              </div>
            )}
            {ready && ready.overLimits.length > 0 && <OverLimits items={ready.overLimits} />}
            {!current && (
              <p className="text-sm text-muted-foreground">
                You pay on a secure page of our payment provider, Stripe. Tax is added there.
              </p>
            )}
          </div>
        )}
        <DialogFooter>
          <Button variant="outline" className="h-11 sm:h-9" onClick={onClose} disabled={busy}>
            {payUrl ? 'Close' : 'Cancel'}
          </Button>
          {payUrl ? null : current ? (
            <Button
              className="h-11 sm:h-9"
              disabled={!ready || ready.overLimits.length > 0 || busy}
              onClick={() => change.mutate()}
            >
              {busy && <Loader2 className="animate-spin" aria-hidden />}
              {ready?.when === 'PERIOD_END' ? 'Schedule the change' : 'Pay and change'}
            </Button>
          ) : (
            <Button
              className="h-11 sm:h-9"
              disabled={busy}
              onClick={() => checkout.mutate({ kind: 'SUBSCRIPTION', ...choice })}
            >
              {busy && <Loader2 className="animate-spin" aria-hidden />}
              Continue to payment
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
