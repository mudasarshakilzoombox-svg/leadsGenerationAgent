import {
  type Billing,
  HostedPageSchema,
  type PaidPlanKey,
  PAID_PLAN_KEYS,
  type PlanChoice,
  type StartCheckoutInput,
  type SubscriptionState,
  SubscriptionStateSchema,
} from '@lga/contracts';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { hardNavigate } from '@/lib/navigate';
import { useWorkspace } from '@/lib/workspace-context';

/** Cents with their decimals ("$24.50"), unlike the whole-dollar list prices. */
export function exactMoney(cents: number, currency = 'usd'): string {
  return new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(cents / 100);
}

export const LIMIT_LABEL: Record<string, string> = {
  seats: 'Seats (including pending invites)',
  mailboxes: 'Mailboxes',
  businessProfiles: 'Businesses',
  contactsStored: 'Contacts stored',
  activeCampaigns: 'Active campaigns',
};

type CatalogPlan = Billing['catalog'][number];

export const isPaidPlan = (key: string): key is PaidPlanKey =>
  (PAID_PLAN_KEYS as readonly string[]).includes(key);

/** The list price per billing period, before tax. */
export function listPrice(plan: CatalogPlan, choice: Omit<PlanChoice, 'planKey'>): number {
  const yearly = choice.interval === 'ANNUAL';
  const base = (yearly ? plan.priceAnnualPerMonthCents : plan.priceMonthlyCents) ?? 0;
  const extras = plan.addOns
    ? choice.extraSeats * plan.addOns.seat + choice.extraMailboxes * plan.addOns.mailbox
    : 0;
  return (base + extras) * (yearly ? 12 : 1);
}

/** Payment errors say what to do; the general "on our side" text would hide it. */
export function billingError(error: unknown): string {
  if (
    error instanceof ApiError &&
    (error.code === 'PROVIDER_ERROR' || error.code === 'SERVICE_UNAVAILABLE')
  ) {
    return error.message;
  }
  return errorMessage(error);
}

export const subscriptionKey = (workspaceId: string) => ['ws', workspaceId, 'subscription'];

export function useSubscription(initialData: SubscriptionState) {
  const { base, membership } = useWorkspace();
  return useQuery({
    queryKey: subscriptionKey(membership.workspace.id),
    queryFn: () => api(`${base}/billing/subscription`, SubscriptionStateSchema),
    initialData,
    staleTime: 30_000,
    // Back from the payment portal in another tab.
    refetchOnWindowFocus: true,
  });
}

/** Opens the hosted payment page. The key stays the same for a retry of the same click. */
export function useCheckout() {
  const { base } = useWorkspace();
  const [key, setKey] = useState(idempotencyKey);
  return useMutation({
    mutationFn: (body: StartCheckoutInput) =>
      api(`${base}/billing/checkout`, HostedPageSchema, {
        method: 'POST',
        body,
        headers: { 'Idempotency-Key': key },
      }),
    onSuccess: ({ url }) => hardNavigate(url),
    onError: (error) => {
      setKey(idempotencyKey());
      toast.error(billingError(error));
    },
  });
}

export function usePortal() {
  const { base } = useWorkspace();
  return useMutation({
    mutationFn: () =>
      api(`${base}/billing/portal`, HostedPageSchema, {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey() },
      }),
    onSuccess: ({ url }) => hardNavigate(url),
    onError: (error) => toast.error(billingError(error)),
  });
}
