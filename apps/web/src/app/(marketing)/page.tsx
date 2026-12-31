import { CREDIT_COSTS_MILLI, PLANS } from '@lga/contracts';
import { APP_NAME } from '@lga/shared';
import { cn } from '@lga/ui/lib/utils';
import {
  ArrowRight,
  BadgeCheck,
  Check,
  Globe,
  KeyRound,
  Mail,
  Send,
  ShieldCheck,
  Target,
  UserCheck,
} from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { HeroDemo } from '@/components/site/hero-demo';
import { ReviewDemo } from '@/components/site/review-demo';
import { PolicyChecklist, SendDay } from '@/components/site/send-safety';
import { SiteButton } from '@/components/site/site-button';
import { PLAN_AUDIENCE } from '@/components/site/site-config';
import { credits, formatCount, formatUsd } from '@/components/site/site-lib';

export const metadata: Metadata = {
  title: { absolute: `${APP_NAME}: AI lead generation and cold email for B2B teams` },
  description:
    'Paste your website. Get an ideal customer profile, verified B2B leads and first emails written from real facts. You approve each one, and it sends from your own mailbox.',
};

const trial = PLANS.trial;

export default function LandingPage() {
  return (
    <>
      <Hero />
      <HowItWorks />
      <Review />
      <SafeSending />
      <Connections />
      <PricingTeaser />
      <Closing />
    </>
  );
}

// ------------------------------------------------------------------ hero

function Hero() {
  return (
    <section className="dark relative isolate overflow-hidden bg-background text-foreground">
      <div aria-hidden className="mk-glow absolute inset-0 -z-10" />
      <div aria-hidden className="mk-grid absolute inset-0 -z-10" />
      <div className="mx-auto flex min-h-dvh max-w-7xl flex-col px-5 pt-28 pb-16 sm:px-8 sm:pt-32 lg:pt-36">
        <div className="mx-auto max-w-4xl text-center">
          <p className="mk-rise inline-flex items-center gap-2 rounded-full border bg-white/[0.03] px-3 py-1 text-xs text-muted-foreground">
            <span className="size-1.5 rounded-full bg-brand" aria-hidden />
            Written by AI · approved by you · sent from your mailbox
          </p>
          <h1
            className="mk-rise mt-6 text-[2.5rem] leading-[1.05] font-semibold tracking-[-0.035em] text-balance sm:text-6xl lg:text-7xl"
            style={{ ['--mk-delay' as string]: '80ms' }}
          >
            AI lead generation and cold email for{' '}
            <span className="bg-gradient-to-r from-brand to-emerald-200 bg-clip-text text-transparent">
              B2B teams
            </span>
          </h1>
          <p
            className="mk-rise mx-auto mt-6 max-w-2xl text-base leading-relaxed text-muted-foreground text-pretty sm:text-lg"
            style={{ ['--mk-delay' as string]: '160ms' }}
          >
            Paste your website. {APP_NAME} builds your ideal customer profile, finds and verifies
            the right people, and writes each first email from facts on their own site. You approve
            it. Your mailbox sends it.
          </p>
          <div
            className="mk-rise mt-9 flex flex-col items-center justify-center gap-3 sm:flex-row"
            style={{ ['--mk-delay' as string]: '240ms' }}
          >
            <SiteButton href="/signup" variant="brand" size="lg" className="w-full sm:w-auto">
              Start a free trial
              <ArrowRight
                aria-hidden
                className="size-4 transition-transform group-hover/btn:translate-x-0.5"
              />
            </SiteButton>
            <SiteButton href="/pricing" variant="outline" size="lg" className="w-full sm:w-auto">
              See pricing
            </SiteButton>
          </div>
          <p
            className="mk-rise mt-5 text-sm text-muted-foreground"
            style={{ ['--mk-delay' as string]: '300ms' }}
          >
            {trial.trialDays}-day trial with {formatCount(trial.limits.trialCredits)} credits. No
            card required.
          </p>
        </div>
        <div
          className="mk-rise mx-auto mt-14 w-full max-w-6xl"
          style={{ ['--mk-delay' as string]: '420ms' }}
        >
          <HeroDemo />
        </div>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ how it works

function SectionHead({
  eyebrow,
  title,
  children,
  align = 'left',
}: {
  eyebrow: string;
  title: ReactNode;
  children?: ReactNode;
  align?: 'left' | 'center';
}) {
  return (
    <div className={cn('max-w-2xl', align === 'center' && 'mx-auto text-center')}>
      <p className="text-sm font-medium text-brand-text">{eyebrow}</p>
      <h2 className="mt-3 text-3xl font-semibold tracking-[-0.03em] text-balance sm:text-[2.6rem] sm:leading-[1.1]">
        {title}
      </h2>
      {children && (
        <p className="mt-4 text-base leading-relaxed text-muted-foreground text-pretty sm:text-lg">
          {children}
        </p>
      )}
    </div>
  );
}

function StepCard({
  n,
  icon: Icon,
  title,
  text,
  children,
}: {
  n: number;
  icon: typeof Globe;
  title: string;
  text: string;
  children: ReactNode;
}) {
  return (
    <li className="mk-card group flex flex-col rounded-2xl border bg-card p-2 shadow-sm transition-[transform,box-shadow] duration-300 hover:-translate-y-0.5 hover:shadow-lg">
      <div
        aria-hidden
        className="relative h-44 overflow-hidden rounded-xl bg-muted/70 p-4 ring-1 ring-black/[0.03] ring-inset"
      >
        {children}
      </div>
      <div className="flex flex-1 flex-col p-4">
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="font-mono">0{n}</span>
          <Icon className="size-3.5" aria-hidden />
        </div>
        <h3 className="mt-2 text-base font-semibold tracking-tight">{title}</h3>
        <p className="mt-1.5 text-sm leading-relaxed text-muted-foreground">{text}</p>
      </div>
    </li>
  );
}

const delay = (ms: number) => ({ ['--mk-delay' as string]: `${ms}ms` });

function HowItWorks() {
  return (
    <section id="how-it-works" className="scroll-mt-16 bg-background py-24 sm:py-32">
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        <SectionHead eyebrow="How it works" title="From your website to a reviewed first email">
          Four steps, each one you can check and change. Nothing reaches a prospect until you say
          so.
        </SectionHead>
        <ol className="mt-14 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <StepCard
            n={1}
            icon={Globe}
            title="Read your website"
            text={`We read up to 25 pages and write down what you sell, to whom and why it works. The first analysis is free.`}
          >
            <div className="flex h-9 items-center gap-2 rounded-lg border bg-card px-3 text-xs">
              <Globe className="size-3.5 text-muted-foreground" />
              routewise.example
            </div>
            <div className="mt-3 flex items-center justify-between text-[0.6875rem] text-muted-foreground">
              <span>Reading pages</span>
              <span className="tabular">25 / 25</span>
            </div>
            <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-card">
              <div className="mk-loop mk-loop-fill h-full rounded-full bg-brand" />
            </div>
            <ul className="mt-3 space-y-1.5 text-[0.6875rem]">
              {['Offer: route planning for fleets', 'Buyers: operations leads'].map((t, i) => (
                <li
                  key={t}
                  className="mk-loop mk-loop-pop flex items-center gap-1.5"
                  style={delay(300 + i * 250)}
                >
                  <Check className="size-3 text-brand-text" /> {t}
                </li>
              ))}
            </ul>
          </StepCard>
          <StepCard
            n={2}
            icon={Target}
            title="Agree your ideal customer"
            text="A profile of industries, titles, company size and countries that you edit freely. The first three versions are free."
          >
            {[
              ['Industry', ['Logistics', 'Wholesale', 'Food']],
              ['Titles', ['Head of Ops', 'COO']],
              ['Countries', ['UK', 'IE', 'NL']],
            ].map(([label, chips], row) => (
              <div key={label as string} className="mb-2.5">
                <p className="text-[0.625rem] tracking-wide text-muted-foreground uppercase">
                  {label}
                </p>
                <div className="mt-1 flex flex-wrap gap-1">
                  {(chips as string[]).map((chip, i) => (
                    <span
                      key={chip}
                      className="mk-loop mk-loop-pop rounded-full border bg-card px-2 py-0.5 text-[0.6875rem]"
                      style={delay(row * 300 + i * 120)}
                    >
                      {chip}
                    </span>
                  ))}
                </div>
              </div>
            ))}
          </StepCard>
          <StepCard
            n={3}
            icon={UserCheck}
            title="Find and verify people"
            text={`Discovery through Hunter, then every address verified at ${credits(CREDIT_COSTS_MILLI.VERIFICATION)} credit. Leads are scored A to C.`}
          >
            <ul className="space-y-2">
              {[
                ['GL', 'Grace Lin', 'A'],
                ['OH', 'Omar Haddad', 'B'],
                ['ER', 'Elena Rossi', 'A'],
              ].map(([initials, name, tier], i) => (
                <li
                  key={name}
                  className="flex items-center gap-2 rounded-lg border bg-card px-2.5 py-1.5 text-[0.6875rem]"
                >
                  <span className="flex size-6 items-center justify-center rounded-full bg-accent text-[0.5625rem] font-semibold">
                    {initials}
                  </span>
                  <span className="flex-1 truncate">{name}</span>
                  <span className="relative inline-flex h-5 w-16 items-center justify-end">
                    <span
                      className="mk-loop mk-loop-swap-a absolute right-0 text-muted-foreground"
                      style={delay(i * 200)}
                    >
                      Checking…
                    </span>
                    <span
                      className="mk-loop mk-loop-swap-b absolute right-0 inline-flex items-center gap-1 rounded-full bg-success/15 px-1.5 py-px font-medium text-success-text"
                      style={delay(i * 200)}
                    >
                      <BadgeCheck className="size-3" /> Valid
                    </span>
                  </span>
                  <span className="w-4 text-right font-semibold">{tier}</span>
                </li>
              ))}
            </ul>
          </StepCard>
          <StepCard
            n={4}
            icon={Send}
            title="Approve and send"
            text={`Drafts cite their sources and pass a lint check. You approve them; your mailbox sends them on schedule.`}
          >
            <div className="rounded-lg border bg-card p-3 text-[0.6875rem] leading-relaxed">
              <p className="font-medium">Charging stops on Northgate routes</p>
              <p className="mt-1 text-muted-foreground">
                Hi Grace, I read that Northgate{' '}
                <mark className="rounded bg-brand/15 px-0.5 text-foreground">
                  added forty electric vans
                </mark>
                …
              </p>
            </div>
            <div className="mt-3 flex items-center gap-2">
              <span className="inline-flex h-7 items-center gap-1 rounded-full bg-brand px-3 text-[0.6875rem] font-medium text-zinc-950">
                <Check className="size-3" /> Approved
              </span>
              <span className="mk-loop mk-loop-fly inline-flex size-7 items-center justify-center rounded-full border bg-card">
                <Send className="size-3.5 text-brand-text" />
              </span>
              <span className="ml-auto truncate text-[0.625rem] text-muted-foreground">
                from sam@routewise.example
              </span>
            </div>
          </StepCard>
        </ol>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ review moment

function Review() {
  const points = [
    {
      icon: BadgeCheck,
      title: 'Every claim has a source',
      text: 'Each draft names the page its fact came from. Drafts that invent facts are blocked before you see them.',
    },
    {
      icon: ShieldCheck,
      title: 'A lint check reads it first',
      text: 'Length, placeholders, links you did not allow and spam phrases are flagged on every draft.',
    },
    {
      icon: KeyRound,
      title: 'Fast from the keyboard',
      text: 'Approve with A, reject with R, edit with E. Rejecting a draft stops that lead for good.',
    },
  ];
  return (
    <section className="border-y bg-muted/40 py-24 sm:py-32">
      <div className="mx-auto grid grid-cols-1 max-w-7xl items-center gap-14 px-5 sm:px-8 lg:grid-cols-2 lg:gap-20">
        <div>
          <SectionHead eyebrow="Review queue" title="Nothing sends until you approve it">
            Your team reads each first email before it goes out. Try it: approve or reject these
            sample drafts.
          </SectionHead>
          <ul className="mt-10 space-y-6">
            {points.map(({ icon: Icon, title, text }) => (
              <li key={title} className="flex gap-4">
                <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border bg-card shadow-sm">
                  <Icon className="size-5 text-brand-text" aria-hidden />
                </span>
                <div>
                  <h3 className="font-medium">{title}</h3>
                  <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{text}</p>
                </div>
              </li>
            ))}
          </ul>
        </div>
        <div className="pb-8">
          <ReviewDemo />
        </div>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ safe sending

function SafeSending() {
  return (
    <section className="bg-background py-24 sm:py-32">
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        <SectionHead
          eyebrow="Sending rules"
          title="Thirteen checks run again right before every email"
        >
          Approval is not the last word. At the moment of sending we check suppression, replies,
          verification, country rules, caps and your send window again, and hold the email if
          anything changed.
        </SectionHead>
        <div className="mt-14 grid grid-cols-1 gap-4 lg:grid-cols-[1.1fr_1fr]">
          <PolicyChecklist />
          <SendDay />
        </div>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ connections

const DATA = [
  { name: 'Hunter', note: 'Your key, or ours at 1 credit per contact found' },
  { name: 'Apollo', note: 'Your own key (coming soon)' },
  { name: 'MillionVerifier', note: 'Email verification, built in' },
];
const MAILBOXES = [
  { name: 'Microsoft 365', note: 'Sign in with Microsoft' },
  { name: 'Gmail', note: 'Google sign-in or app password' },
  { name: 'Outlook.com', note: 'Sign in with Microsoft' },
  { name: 'Zoho, Fastmail, Hostinger', note: 'SMTP and IMAP presets' },
  { name: 'Any SMTP and IMAP', note: 'TLS required' },
];

function ProviderRow({ name, note, side }: { name: string; note: string; side: 'left' | 'right' }) {
  return (
    <li className="group relative">
      <div className="flex items-center gap-3 rounded-xl border bg-card px-4 py-3 shadow-sm transition-[transform,box-shadow] duration-300 group-hover:-translate-y-0.5 group-hover:shadow-md">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted text-sm font-semibold">
          {name.charAt(0)}
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{name}</p>
          <p className="truncate text-xs text-muted-foreground">{note}</p>
        </div>
      </div>
      <span
        aria-hidden
        className={cn(
          'absolute top-1/2 hidden h-px w-16 bg-gradient-to-r lg:block',
          side === 'left'
            ? '-right-16 from-border to-brand/60'
            : '-left-16 from-brand/60 to-border',
        )}
      />
    </li>
  );
}

function Connections() {
  return (
    <section className="dark relative isolate overflow-hidden bg-background py-24 text-foreground sm:py-32">
      <div aria-hidden className="mk-grid absolute inset-0 -z-10 opacity-60" />
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        <SectionHead
          eyebrow="Data and mailboxes"
          title="Works with the data and mailboxes you already use"
          align="center"
        >
          Leads come from licensed data providers. Email leaves from the mailboxes your team already
          sends from, never from our servers.
        </SectionHead>
        <div className="mt-16 grid grid-cols-1 items-center gap-10 lg:grid-cols-[1fr_auto_1fr] lg:gap-16">
          <div>
            <h3 className="mb-4 flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <UserCheck className="size-4" aria-hidden /> Lead data
            </h3>
            <ul className="space-y-3">
              {DATA.map((p) => (
                <ProviderRow key={p.name} {...p} side="left" />
              ))}
            </ul>
          </div>
          <div className="relative mx-auto flex size-40 items-center justify-center">
            <span aria-hidden className="absolute inset-0 rounded-full border border-brand/20" />
            <span aria-hidden className="absolute inset-5 rounded-full border border-brand/30" />
            <span className="relative flex size-20 items-center justify-center rounded-2xl border bg-card shadow-[0_0_60px_-10px] shadow-brand/50">
              <svg viewBox="0 0 32 32" className="size-10" aria-hidden>
                <rect width="32" height="32" rx="7" className="fill-foreground" />
                <path d="M9 22V10h3v9.5h6V22z" className="fill-background" />
                <circle cx="22.5" cy="11.5" r="2.5" fill="#34d399" />
              </svg>
              <span className="sr-only">{APP_NAME}</span>
            </span>
          </div>
          <div>
            <h3 className="mb-4 flex items-center gap-2 text-sm font-medium text-muted-foreground">
              <Mail className="size-4" aria-hidden /> Your mailboxes
            </h3>
            <ul className="space-y-3">
              {MAILBOXES.map((p) => (
                <ProviderRow key={p.name} {...p} side="right" />
              ))}
            </ul>
          </div>
        </div>
        <ul className="mx-auto mt-16 grid grid-cols-1 max-w-4xl gap-x-8 gap-y-3 text-sm text-muted-foreground sm:grid-cols-2">
          {[
            'No LinkedIn scraping or automation',
            'No probing of mail servers to guess addresses',
            'Business addresses only, never personal ones',
            'Mailbox passwords and keys encrypted at rest',
          ].map((t) => (
            <li key={t} className="flex items-center gap-2">
              <ShieldCheck className="size-4 shrink-0 text-brand" aria-hidden /> {t}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ pricing teaser

function PricingTeaser() {
  const plans = (['starter', 'growth', 'agency'] as const).map((key) => ({ key, ...PLANS[key] }));
  return (
    <section className="bg-background py-24 sm:py-32">
      <div className="mx-auto max-w-7xl px-5 sm:px-8">
        <div className="flex flex-col justify-between gap-6 md:flex-row md:items-end">
          <SectionHead eyebrow="Pricing" title="Plans that grow with your outreach">
            Every plan starts with a {trial.trialDays}-day trial. Credits pay for verification,
            drafts and research. Reply sorting and compliance are always free.
          </SectionHead>
          <Link
            href="/pricing"
            className="group inline-flex min-h-11 items-center gap-1.5 text-sm font-medium"
          >
            Compare all plans
            <ArrowRight
              aria-hidden
              className="size-4 transition-transform group-hover:translate-x-0.5"
            />
          </Link>
        </div>
        <ul className="mt-12 grid grid-cols-1 gap-4 md:grid-cols-3">
          {plans.map((plan) => (
            <li key={plan.key}>
              <Link
                href="/pricing"
                className={cn(
                  'group flex h-full flex-col rounded-2xl border bg-card p-6 shadow-sm transition-[transform,box-shadow] duration-300 hover:-translate-y-0.5 hover:shadow-lg focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                  plan.key === 'growth' && 'ring-1 ring-brand/50',
                )}
              >
                <div className="flex items-center justify-between">
                  <h3 className="font-semibold">{plan.name}</h3>
                  <ArrowRight
                    aria-hidden
                    className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5"
                  />
                </div>
                <p className="mt-1 text-sm text-muted-foreground">{PLAN_AUDIENCE[plan.key]}</p>
                <p className="mt-6">
                  <span className="text-4xl font-semibold tracking-tight">
                    {formatUsd(plan.prices.monthly)}
                  </span>
                  <span className="text-sm text-muted-foreground"> / month</span>
                </p>
                <ul className="mt-6 space-y-2 text-sm">
                  {[
                    `${formatCount(plan.limits.emailsPerMonth)} emails a month`,
                    `${formatCount(plan.limits.monthlyCredits)} credits a month`,
                    `${plan.limits.mailboxes} mailboxes, ${plan.limits.seats} seats`,
                  ].map((f) => (
                    <li key={f} className="flex items-center gap-2">
                      <Check className="size-4 shrink-0 text-brand-text" aria-hidden /> {f}
                    </li>
                  ))}
                </ul>
              </Link>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

// ------------------------------------------------------------------ closing

function Closing() {
  return (
    <section className="dark relative isolate overflow-hidden bg-background text-foreground">
      <div aria-hidden className="mk-glow absolute inset-0 -z-10 rotate-180" />
      <div className="mx-auto flex max-w-7xl flex-col items-center px-5 py-28 text-center sm:px-8 sm:py-36">
        <h2 className="max-w-4xl text-4xl leading-[1.05] font-semibold tracking-[-0.04em] text-balance sm:text-6xl lg:text-7xl">
          Start with your website.
        </h2>
        <p className="mt-6 max-w-xl text-base text-muted-foreground sm:text-lg">
          Paste your address and review your ideal customer profile before you add a single lead.
        </p>
        <div className="mt-10 flex w-full flex-col justify-center gap-3 sm:w-auto sm:flex-row">
          <SiteButton href="/signup" variant="brand" size="lg">
            Start a free trial
            <ArrowRight
              aria-hidden
              className="size-4 transition-transform group-hover/btn:translate-x-0.5"
            />
          </SiteButton>
          <SiteButton href="/contact" variant="outline" size="lg">
            Talk to us
          </SiteButton>
        </div>
      </div>
    </section>
  );
}
