import { BookOpen, LifeBuoy, Lock, Mail } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { ContactForm } from '@/components/site/contact-form';
import { PageHero } from '@/components/site/page-hero';
import { serverEnv } from '@/env';

export const metadata: Metadata = {
  title: 'Contact',
  description:
    'Questions about plans, help with your workspace, privacy or security: contact the team.',
};

const CHANNELS = [
  {
    icon: Mail,
    title: 'Plans and partnerships',
    text: 'Pricing, agency plans and working together.',
  },
  {
    icon: LifeBuoy,
    title: 'Support',
    text: 'Help with mailboxes, campaigns or your account.',
  },
  {
    icon: BookOpen,
    title: 'Privacy',
    text: 'Data requests, including from people we emailed.',
  },
  {
    icon: Lock,
    title: 'Security',
    text: 'Report a vulnerability privately.',
  },
] as const;

export default function ContactPage() {
  const email = serverEnv.SUPPORT_EMAIL;
  return (
    <>
      <PageHero
        eyebrow="Contact"
        title="Contact the team"
        text={
          email
            ? 'Questions about plans, help with your workspace, or a privacy request. Write to us and a person on the team will answer.'
            : 'We publish our contact address here before the service opens to everyone.'
        }
      />
      <section className="mx-auto grid grid-cols-1 max-w-7xl gap-10 px-5 pb-24 sm:px-8 lg:grid-cols-[1fr_1.4fr] lg:gap-14">
        <div className="space-y-6">
          {email && (
            <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-1">
              {CHANNELS.map(({ icon: Icon, title, text }) => (
                <li key={title}>
                  <a
                    href={`mailto:${email}?subject=${encodeURIComponent(title)}`}
                    className="group flex h-full gap-4 rounded-2xl border bg-card p-5 shadow-sm transition-[transform,box-shadow] duration-300 hover:-translate-y-0.5 hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-brand/10 text-brand-text">
                      <Icon className="size-5" aria-hidden />
                    </span>
                    <span className="min-w-0">
                      <span className="block font-medium">{title}</span>
                      <span className="mt-0.5 block text-sm text-muted-foreground">{text}</span>
                      <span className="mt-2 block truncate text-sm font-medium text-brand-text underline-offset-4 group-hover:underline">
                        {email}
                      </span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          )}
          <p className="text-sm text-muted-foreground">
            Received an email sent with our software and want it to stop? Use the unsubscribe link
            in that email, or write to us. See the{' '}
            <Link
              href="/privacy"
              className="font-medium text-foreground underline underline-offset-4"
            >
              privacy summary
            </Link>
            .
          </p>
        </div>
        {email && <ContactForm to={email} />}
      </section>
    </>
  );
}
