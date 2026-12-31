import { APP_NAME } from '@lga/shared';
import {
  Bot,
  Building2,
  DatabaseBackup,
  Globe,
  KeyRound,
  Lock,
  Mail,
  ShieldCheck,
  UserCog,
} from 'lucide-react';
import type { Metadata } from 'next';
import { PageHero } from '@/components/site/page-hero';
import { serverEnv } from '@/env';

export const metadata: Metadata = {
  title: 'Security',
  description: `How ${APP_NAME} protects your workspace, your mailboxes and the people you contact.`,
};

const ITEMS = [
  {
    icon: Building2,
    title: 'Workspaces kept apart',
    text: 'Every record belongs to one workspace and every query is scoped to it. Automated tests check that one workspace can never read or change another’s data.',
  },
  {
    icon: Lock,
    title: 'Encrypted credentials',
    text: 'Mailbox passwords, sign-in tokens and API keys are encrypted field by field with AES-256-GCM and versioned keys. They are never shown again, logged or sent to the browser.',
  },
  {
    icon: Mail,
    title: 'Least-privilege mailbox access',
    text: 'Microsoft and Google connections ask only to send and read mail. Connections can be revoked at any time, and a broken one stops sending at once.',
  },
  {
    icon: UserCog,
    title: 'Roles and approvals',
    text: 'Owner, Admin, Member and Read-only roles decide who can launch, export or spend credits. Owners can require approval before any campaign launches.',
  },
  {
    icon: KeyRound,
    title: 'Careful sign-in',
    text: 'Long passwords or Google and Microsoft sign-in, a fresh sign-in for sensitive actions, and a list of active sessions you can sign out of.',
  },
  {
    icon: Bot,
    title: 'AI with guardrails',
    text: 'Website and email text is always treated as data, never as instructions. AI output is checked and never takes an action on its own.',
  },
  {
    icon: Globe,
    title: 'Safe website reading',
    text: 'When we read a website we follow robots.txt and refuse internal or private network addresses.',
  },
  {
    icon: DatabaseBackup,
    title: 'Encrypted backups',
    text: 'Nightly backups are encrypted before they leave the server, stored off-site, and checked with timed restore drills.',
  },
  {
    icon: ShieldCheck,
    title: 'Audited actions',
    text: 'Exports, role changes, key changes and other sensitive actions are written to an audit log. Error reports carry IDs, not personal data.',
  },
] as const;

export default function SecurityPage() {
  return (
    <>
      <PageHero
        eyebrow="Security"
        title="Security for your workspace and your mailboxes"
        text="Your team trusts us with mailbox access and prospect data. These are the safeguards built into the product."
      />
      <section className="mx-auto max-w-7xl px-5 pb-20 sm:px-8">
        <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {ITEMS.map(({ icon: Icon, title, text }) => (
            <li
              key={title}
              className="group rounded-2xl border bg-card p-6 shadow-sm transition-[transform,box-shadow] duration-300 hover:-translate-y-0.5 hover:shadow-md"
            >
              <span className="flex size-10 items-center justify-center rounded-xl bg-brand/10 text-brand-text transition-transform duration-300 group-hover:scale-105">
                <Icon className="size-5" aria-hidden />
              </span>
              <h2 className="mt-5 font-semibold">{title}</h2>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">{text}</p>
            </li>
          ))}
        </ul>
      </section>
      <section className="border-t bg-muted/40 py-16">
        <div className="mx-auto flex max-w-7xl flex-col gap-4 px-5 sm:px-8 md:flex-row md:items-center md:justify-between">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight">Report a vulnerability</h2>
            <p className="mt-2 max-w-2xl text-muted-foreground">
              Found a security issue? Tell us privately, with the steps to reproduce it. Please do
              not access other people&apos;s data or disrupt the service while testing.
            </p>
          </div>
          {serverEnv.SUPPORT_EMAIL && (
            <a
              href={`mailto:${serverEnv.SUPPORT_EMAIL}?subject=Security`}
              className="inline-flex h-12 shrink-0 items-center justify-center rounded-full bg-foreground px-6 text-[0.9375rem] font-medium text-background transition-transform hover:-translate-y-px focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
            >
              {serverEnv.SUPPORT_EMAIL}
            </a>
          )}
        </div>
      </section>
    </>
  );
}
