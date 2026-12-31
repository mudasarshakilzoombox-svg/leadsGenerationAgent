import {
  CREDIT_COSTS_MILLI,
  CREDIT_PACK_VALIDITY_MONTHS,
  MAILBOX_DAILY_LIMIT,
  PLANS,
} from '@lga/contracts';
import { ChevronDown } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHero } from '@/components/site/page-hero';
import { PricingPlans } from '@/components/site/pricing-plans';
import { creditPacks, credits, formatCount, formatUsd } from '@/components/site/site-lib';

export const metadata: Metadata = {
  title: 'Pricing',
  description: `Plans from ${formatUsd(PLANS.starter.prices.monthly)} a month, with a ${PLANS.trial.trialDays}-day free trial. Credits pay for verification, AI drafts and research; reply sorting and compliance are free.`,
};

const C = CREDIT_COSTS_MILLI;

const CREDIT_ROWS: Array<{ action: string; cost: string; note: string }> = [
  {
    action: 'Email verification',
    cost: `${credits(C.VERIFICATION)} per address`,
    note: 'Not charged again for 60 days',
  },
  {
    action: 'AI email draft',
    cost: `${credits(C.AI_DRAFT)} per draft`,
    note: 'Each generate or regenerate',
  },
  { action: 'AI suggested reply', cost: credits(C.AI_REPLY), note: 'Made when you open a thread' },
  {
    action: 'Company research',
    cost: `${credits(C.RESEARCH)} per company`,
    note: 'Facts with sources, kept 90 days',
  },
  {
    action: 'Website analysis',
    cost: credits(C.WEBSITE_ANALYSIS),
    note: 'The first one for each business is free',
  },
  {
    action: 'Ideal customer profile',
    cost: credits(C.ICP_GENERATION),
    note: 'The first three for each business are free',
  },
  {
    action: 'Lead discovery on our Hunter key',
    cost: `${credits(C.DISCOVERY_CONTACT)} per new contact`,
    note: 'Free on your own key. Duplicates are free',
  },
  {
    action: 'Find email on our Hunter key',
    cost: `${credits(C.EMAIL_FINDER)} per email found`,
    note: 'Nothing found, nothing charged',
  },
  {
    action: 'Company enrichment on our Hunter key',
    cost: `${credits(C.COMPANY_ENRICHMENT)} per company`,
    note: 'Only when a field was filled in',
  },
];

const FREE = [
  'Reply sorting',
  'Unsubscribes',
  'Bounce handling',
  'DNS checks',
  'Analytics',
  'Your own data-provider key',
];

const FAQ = [
  {
    q: 'Do I need a card to start?',
    a: `No. The trial runs for ${PLANS.trial.trialDays} days and only needs a verified email address. It includes ${PLANS.trial.limits.trialCredits} credits, one mailbox and up to ${PLANS.trial.limits.emailsTotal} emails (${PLANS.trial.limits.emailsPerDay} a day).`,
  },
  {
    q: 'Do sent emails use credits?',
    a: 'No. Sent emails count against your plan’s monthly email allowance. Credits pay for verification, AI drafts, research and data from our Hunter key.',
  },
  {
    q: 'What happens when I reach my monthly email limit?',
    a: 'New sends pause until the next month or until you upgrade, and your sequences pick up again on their own. Replies you send from the inbox never count.',
  },
  {
    q: 'What happens when I run out of credits?',
    a: 'Actions that cost credits stop until you add a pack or your monthly credits renew. Reply sorting, unsubscribes and bounce handling keep working.',
  },
  {
    q: 'Can I use my own data-provider key?',
    a: 'Yes. Connect your own Hunter key and discovery costs no credits; Hunter bills you directly. Without a key, we use ours and charge 1 credit per new contact found.',
  },
  {
    q: 'How many emails can one mailbox send?',
    a: `${MAILBOX_DAILY_LIMIT.default} a day by default. Above ${MAILBOX_DAILY_LIMIT.softMax} you confirm you understand the deliverability risk, and ${MAILBOX_DAILY_LIMIT.hardMax} is the hard maximum. New mailboxes ramp up gradually.`,
  },
  {
    q: 'Do credit packs expire?',
    a: `Pack credits are valid for ${CREDIT_PACK_VALIDITY_MONTHS} months. Included credits are used first, then the pack that expires soonest.`,
  },
];

export default function PricingPage() {
  return (
    <>
      <PageHero
        eyebrow="Pricing"
        title="Pricing for B2B prospecting and outreach"
        text={`Start with a ${PLANS.trial.trialDays}-day free trial. No card required. Prices in US dollars, before tax.`}
      />

      <section aria-label="Plans" className="mx-auto max-w-7xl px-5 pb-24 sm:px-8">
        <PricingPlans />
      </section>

      <section className="border-y bg-muted/40 py-24">
        <div className="mx-auto grid grid-cols-1 max-w-7xl gap-12 px-5 sm:px-8 lg:grid-cols-[1fr_1.6fr]">
          <div>
            <h2 className="text-3xl font-semibold tracking-[-0.03em]">What credits pay for</h2>
            <p className="mt-4 text-muted-foreground">
              Credits cover the work that costs us money: verification, AI and data. You are only
              charged for results, and nothing is charged twice for the same request.
            </p>
            <h3 className="mt-8 text-sm font-medium">Always free</h3>
            <ul className="mt-3 flex flex-wrap gap-2">
              {FREE.map((f) => (
                <li key={f} className="rounded-full border bg-card px-3 py-1 text-sm">
                  {f}
                </li>
              ))}
            </ul>
          </div>
          <div className="overflow-hidden rounded-2xl border bg-card shadow-sm">
            <table className="w-full text-left text-sm">
              <caption className="sr-only">Credit cost per action</caption>
              <thead className="bg-muted/50 text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="px-5 py-3 font-medium">
                    Action
                  </th>
                  <th scope="col" className="px-5 py-3 font-medium whitespace-nowrap">
                    Credits
                  </th>
                  <th scope="col" className="hidden px-5 py-3 font-medium sm:table-cell">
                    Note
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {CREDIT_ROWS.map((row) => (
                  <tr key={row.action} className="transition-colors hover:bg-muted/40">
                    <th scope="row" className="px-5 py-3.5 font-medium">
                      {row.action}
                      <span className="mt-0.5 block text-xs font-normal text-muted-foreground sm:hidden">
                        {row.note}
                      </span>
                    </th>
                    <td className="px-5 py-3.5 tabular">{row.cost}</td>
                    <td className="hidden px-5 py-3.5 text-muted-foreground sm:table-cell">
                      {row.note}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <section className="py-24">
        <div className="mx-auto max-w-7xl px-5 sm:px-8">
          <h2 className="text-3xl font-semibold tracking-[-0.03em]">Credit packs</h2>
          <p className="mt-4 max-w-2xl text-muted-foreground">
            One-time top-ups, valid for {CREDIT_PACK_VALIDITY_MONTHS} months.
          </p>
          <ul className="mt-10 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {creditPacks().map((pack) => (
              <li
                key={pack.key}
                className="rounded-2xl border bg-card p-6 shadow-sm transition-[transform,box-shadow] duration-300 hover:-translate-y-0.5 hover:shadow-md"
              >
                <p className="text-sm text-muted-foreground">{formatCount(pack.credits)} credits</p>
                <p className="mt-2 text-3xl font-semibold tracking-tight">
                  {formatUsd(pack.price)}
                </p>
                <p className="mt-1 text-sm text-muted-foreground">{pack.perCredit} per credit</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="border-t bg-muted/40 py-24">
        <div className="mx-auto grid grid-cols-1 max-w-7xl gap-12 px-5 sm:px-8 lg:grid-cols-[1fr_1.6fr]">
          <div>
            <h2 className="text-3xl font-semibold tracking-[-0.03em]">Pricing questions</h2>
            <p className="mt-4 text-muted-foreground">
              Something else?{' '}
              <Link
                href="/contact"
                className="font-medium text-foreground underline underline-offset-4"
              >
                Ask us
              </Link>
              .
            </p>
          </div>
          <div className="divide-y rounded-2xl border bg-card shadow-sm">
            {FAQ.map((item) => (
              <details key={item.q} className="mk-details group px-5">
                <summary className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 py-4 font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                  {item.q}
                  <ChevronDown
                    aria-hidden
                    className="size-4 shrink-0 text-muted-foreground transition-transform duration-300 group-open:rotate-180"
                  />
                </summary>
                <p className="pb-5 text-sm leading-relaxed text-muted-foreground">{item.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>
    </>
  );
}
