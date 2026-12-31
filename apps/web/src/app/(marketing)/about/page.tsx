import { APP_NAME } from '@lga/shared';
import { ArrowRight, BadgeCheck, Coins, Mail, Scale, ShieldCheck, UserCheck } from 'lucide-react';
import type { Metadata } from 'next';
import { PageHero } from '@/components/site/page-hero';
import { SiteButton } from '@/components/site/site-button';
import { StrikeList } from '@/components/site/strike-list';

export const metadata: Metadata = {
  title: 'About',
  description: `Why we built ${APP_NAME}: fewer, better cold emails, grounded in real facts, approved by a person and sent from your own mailbox.`,
};

const PRINCIPLES = [
  {
    icon: Mail,
    title: 'Your mailbox, your reputation',
    text: 'Email goes out from the mailboxes your team already uses, at a human pace, inside working hours. Never from our servers.',
  },
  {
    icon: BadgeCheck,
    title: 'Facts, not guesses',
    text: 'Every personal line in a draft points to the page it came from. A draft that invents a fact never reaches your queue.',
  },
  {
    icon: UserCheck,
    title: 'A person approves',
    text: 'Someone on your team reads each first email before it is sent. Owners can require approval before any campaign launches.',
  },
  {
    icon: Scale,
    title: 'Compliance built in',
    text: 'Suppression lists, one-click unsubscribe, a footer with your address, country rules and data requests are part of the product, not an add-on.',
  },
  {
    icon: Coins,
    title: 'Pay for results',
    text: 'Credits are charged for work that produced something: a verified address, a draft, a fact found. Nothing is charged twice.',
  },
  {
    icon: ShieldCheck,
    title: 'Safe by default',
    text: 'Workspaces are isolated, credentials are encrypted, and AI output never triggers an action on its own.',
  },
] as const;

const WONT = [
  'Scraping or automating LinkedIn.',
  'Guessing addresses by probing mail servers.',
  'Collecting personal email addresses.',
  'Sending cold email from our own servers.',
] as const;

export default function AboutPage() {
  return (
    <>
      <PageHero
        eyebrow="About"
        title="Prospecting software that respects the people it writes to"
        text={`${APP_NAME} helps B2B teams find the right buyers and write to them one at a time, from their own mailboxes, with a person approving every first email.`}
      />

      <section className="py-20 sm:py-24">
        <div className="mx-auto grid grid-cols-1 max-w-7xl gap-10 px-5 sm:px-8 lg:grid-cols-2 lg:gap-20">
          <h2 className="text-3xl leading-tight font-semibold tracking-[-0.03em] text-balance sm:text-4xl">
            Cold email has a volume problem. We built the opposite.
          </h2>
          <div className="space-y-5 text-base leading-relaxed text-muted-foreground sm:text-lg">
            <p>
              Most outreach tools reward sending more. More sends burn domains, fill inboxes with
              templates nobody reads, and teach buyers to ignore the next email, including the good
              ones.
            </p>
            <p>
              We start from your own website, agree who your buyer is with you, and write each first
              email around something true about the person&apos;s company. Then we send it slowly,
              from your mailbox, and stop the moment they reply or ask us to.
            </p>
            <p className="text-foreground">
              Fewer emails, each one worth opening. That is the whole idea.
            </p>
          </div>
        </div>
      </section>

      <section className="border-y bg-muted/40 py-20 sm:py-24">
        <div className="mx-auto max-w-7xl px-5 sm:px-8">
          <h2 className="text-3xl font-semibold tracking-[-0.03em]">How we work</h2>
          <ul className="mt-10 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {PRINCIPLES.map(({ icon: Icon, title, text }) => (
              <li
                key={title}
                className="group rounded-2xl border bg-card p-6 shadow-sm transition-[transform,box-shadow] duration-300 hover:-translate-y-0.5 hover:shadow-md"
              >
                <span className="flex size-10 items-center justify-center rounded-xl bg-brand/10 text-brand-text transition-transform duration-300 group-hover:scale-105">
                  <Icon className="size-5" aria-hidden />
                </span>
                <h3 className="mt-5 font-semibold">{title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{text}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="py-20 sm:py-28">
        <div className="mx-auto max-w-7xl px-5 sm:px-8">
          <h2 className="text-sm font-medium text-brand-text">What we will not build</h2>
          <div className="mt-8">
            <StrikeList items={WONT} />
          </div>
          <p className="mt-10 max-w-2xl text-muted-foreground">
            Where LinkedIn helps, it stays compliant: profile links come from licensed data
            providers, and any message is sent by you, from your own account.
          </p>
        </div>
      </section>

      <section className="dark bg-background py-20 text-foreground sm:py-24">
        <div className="mx-auto flex max-w-7xl flex-col items-start justify-between gap-8 px-5 sm:px-8 md:flex-row md:items-center">
          <div>
            <h2 className="text-3xl font-semibold tracking-[-0.03em]">
              See it on your own website
            </h2>
            <p className="mt-3 text-muted-foreground">
              The trial covers the whole flow, from your website to the first approved email.
            </p>
          </div>
          <div className="flex w-full flex-col gap-3 sm:w-auto sm:flex-row">
            <SiteButton href="/signup" variant="brand" size="lg">
              Start a free trial <ArrowRight aria-hidden className="size-4" />
            </SiteButton>
            <SiteButton href="/contact" variant="outline" size="lg">
              Contact us
            </SiteButton>
          </div>
        </div>
      </section>
    </>
  );
}
