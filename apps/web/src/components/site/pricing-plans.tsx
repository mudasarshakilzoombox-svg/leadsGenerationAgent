'use client';

import { PLAN_KEYS, type PlanDefinition, PLANS, type PlanKey } from '@lga/contracts';
import { cn } from '@lga/ui/lib/utils';
import { Check } from 'lucide-react';
import Link from 'next/link';
import { useId, useState } from 'react';
import { siteButtonClass } from './site-button';
import { PLAN_AUDIENCE } from './site-config';
import {
  annualSavingPercent,
  type Billing,
  formatCount,
  formatUsd,
  monthlyPrice,
} from './site-lib';

function features(key: PlanKey): string[] {
  const { limits, addOns } = PLANS[key];
  return [
    limits.emailsTotal !== null
      ? `${formatCount(limits.emailsTotal)} emails in total, up to ${limits.emailsPerDay} a day`
      : `${formatCount(limits.emailsPerMonth ?? 0)} emails a month`,
    limits.trialCredits > 0
      ? `${formatCount(limits.trialCredits)} credits to try everything`
      : `${formatCount(limits.monthlyCredits)} credits a month`,
    `${limits.mailboxes} connected ${limits.mailboxes === 1 ? 'mailbox' : 'mailboxes'}${addOns ? `, +${formatUsd(addOns.mailbox)} each` : ''}`,
    `${limits.seats} seats${addOns ? `, +${formatUsd(addOns.seat)} each` : ''}`,
    `${limits.businessProfiles} ${limits.businessProfiles === 1 ? 'business' : 'businesses'} to market`,
    `${formatCount(limits.contactsStored)} contacts stored`,
    limits.activeCampaigns === null
      ? 'Unlimited active campaigns'
      : `${limits.activeCampaigns} active ${limits.activeCampaigns === 1 ? 'campaign' : 'campaigns'}`,
  ];
}

/** Plan cards with a monthly/annual switch. Every number comes from the plan catalog. */
export function PricingPlans() {
  const [billing, setBilling] = useState<Billing>('monthly');
  const name = useId();
  const saving = annualSavingPercent();
  return (
    <div>
      <fieldset className="mx-auto flex w-fit flex-col items-center gap-3">
        <legend className="sr-only">Billing period</legend>
        <div className="relative grid grid-cols-2 rounded-full border bg-muted/60 p-1">
          <span
            aria-hidden
            className={cn(
              'absolute inset-y-1 left-1 w-[calc(50%-0.25rem)] rounded-full bg-card shadow-sm ring-1 ring-black/5 transition-transform duration-300 ease-[cubic-bezier(0.2,0.8,0.2,1)]',
              billing === 'annual' && 'translate-x-full',
            )}
          />
          {(['monthly', 'annual'] as const).map((value) => (
            <label
              key={value}
              className={cn(
                'relative z-10 flex h-11 min-w-32 cursor-pointer items-center justify-center rounded-full px-5 text-sm font-medium transition-colors has-[:focus-visible]:ring-[3px] has-[:focus-visible]:ring-ring sm:h-10',
                billing === value
                  ? 'text-foreground'
                  : 'text-muted-foreground hover:text-foreground',
              )}
            >
              <input
                type="radio"
                name={name}
                value={value}
                checked={billing === value}
                onChange={() => setBilling(value)}
                className="sr-only"
              />
              {value === 'monthly' ? 'Monthly' : 'Annual'}
            </label>
          ))}
        </div>
        <p className="text-sm text-muted-foreground">
          Pay yearly and save <span className="font-medium text-brand-text">{saving}%</span> or
          more.
        </p>
      </fieldset>

      <ul className="mt-12 grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-4">
        {PLAN_KEYS.filter((key) => PLANS[key].isPublic).map((key) => {
          const plan: PlanDefinition = PLANS[key];
          const price = monthlyPrice(key, billing);
          return (
            <li
              key={key}
              className={cn(
                'group flex flex-col rounded-2xl border bg-card p-6 shadow-sm transition-[transform,box-shadow] duration-300 hover:-translate-y-0.5 hover:shadow-lg',
                key === 'trial' && 'bg-muted/40',
              )}
            >
              <h2 className="text-lg font-semibold">{plan.name}</h2>
              <p className="mt-1 min-h-10 text-sm text-muted-foreground">{PLAN_AUDIENCE[key]}</p>
              <div className="mt-6 flex h-12 items-baseline gap-1 overflow-hidden">
                <span
                  key={`${key}-${billing}`}
                  className="mk-rise text-4xl font-semibold tracking-tight tabular"
                >
                  {price === null ? 'Free' : formatUsd(price)}
                </span>
                <span className="text-sm text-muted-foreground">
                  {price === null ? `for ${plan.trialDays} days` : '/ month'}
                </span>
              </div>
              <p className="h-5 text-xs text-muted-foreground">
                {price === null
                  ? 'No card required'
                  : billing === 'annual'
                    ? `${formatUsd(price * 12)} billed yearly`
                    : 'Billed monthly'}
              </p>
              <Link
                href="/signup"
                className={cn(siteButtonClass(key === 'trial' ? 'brand' : 'solid'), 'mt-6 w-full')}
              >
                {key === 'trial' ? 'Start a free trial' : 'Start with a trial'}
              </Link>
              <ul className="mt-6 space-y-2.5 border-t pt-6 text-sm">
                {features(key).map((f) => (
                  <li key={f} className="flex gap-2.5">
                    <Check className="mt-0.5 size-4 shrink-0 text-brand-text" aria-hidden />
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
