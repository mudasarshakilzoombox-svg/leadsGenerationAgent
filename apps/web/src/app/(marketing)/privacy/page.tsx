import { CURRENT_TERMS_VERSION } from '@lga/contracts';
import { APP_NAME } from '@lga/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { LegalPage } from '@/components/site/legal-page';
import { SITE_CONTACT } from '@/components/site/site-config';

export const metadata: Metadata = {
  title: 'Privacy',
  description: `How ${APP_NAME} handles account data and the business contact data in your workspace.`,
};

export default function PrivacyPage() {
  return (
    <LegalPage
      eyebrow="Privacy"
      title="Privacy summary"
      intro="What we collect, why, who helps us run the service, how long we keep data, and the rights of the people your team contacts."
      updated={CURRENT_TERMS_VERSION}
      note={
        <>
          This is a plain-language summary of how the service handles data today. The full Privacy
          Policy and a Data Processing Agreement will be published before paid plans open.
          Questions: <a href={`mailto:${SITE_CONTACT.privacy}`}>{SITE_CONTACT.privacy}</a>.
        </>
      }
      sections={[
        {
          id: 'roles',
          title: 'Who is responsible',
          body: (
            <>
              <p>
                For your account (your name, email and sign-in details) we decide how the data is
                used, so we are the <strong>controller</strong>.
              </p>
              <p>
                For the business contacts in your workspace, whether you imported them or found them
                through a data provider, your organisation is the controller. We process them on
                your behalf, only to run the features you use, as your <strong>processor</strong>.
              </p>
            </>
          ),
        },
        {
          id: 'collect',
          title: 'What we collect',
          body: (
            <ul>
              <li>
                <strong>Account data:</strong> name, email, a hash of your password (never the
                password itself), time zone and the sign-in provider you use.
              </li>
              <li>
                <strong>Workspace data:</strong> your business profiles, ideal customer profiles,
                campaigns, drafts, settings and team members.
              </li>
              <li>
                <strong>Business contact data:</strong> names, job titles, work email addresses and
                company details, each recorded with where it came from.
              </li>
              <li>
                <strong>Email data:</strong> the emails your campaigns send and their delivery
                status.
              </li>
              <li>
                <strong>Technical data:</strong> sign-in sessions, audit records of sensitive
                actions and error reports. Logs carry record IDs, not names, addresses or message
                text.
              </li>
            </ul>
          ),
        },
        {
          id: 'use',
          title: 'How we use it',
          body: (
            <>
              <p>
                To provide the service, keep it secure, meter credits and usage, and contact you
                about your account. We do not sell data and we do not show advertising.
              </p>
              <p>
                AI features send only the text a task needs, such as the pages of a website you
                asked us to analyse. Website and email content is always handled as data, never as
                instructions, and AI output never takes an action on its own.
              </p>
            </>
          ),
        },
        {
          id: 'providers',
          title: 'Who helps us',
          body: (
            <>
              <p>We use a small number of service providers, each for a specific job:</p>
              <ul>
                <li>Hosting on a virtual server, with encrypted backups stored off-site.</li>
                <li>AI model providers, for analysis, drafts and research.</li>
                <li>
                  Hunter for lead data when you use our key, and MillionVerifier for email
                  verification. If you connect your own data-provider key, that provider works for
                  you directly.
                </li>
                <li>Error monitoring, with personal data removed before reports leave the app.</li>
                <li>A transactional email service for sign-in and account emails only.</li>
              </ul>
              <p>
                Your cold email is never sent through these providers. It is sent from your own
                mailbox.
              </p>
            </>
          ),
        },
        {
          id: 'retention',
          title: 'How long we keep it',
          body: (
            <ul>
              <li>Text read from websites: 90 days. Company research facts: 90 days.</li>
              <li>Deleted contacts and companies: restorable for 30 days, then deleted.</li>
              <li>AI request and response records: 30 days.</li>
              <li>
                Trials that end without a plan: data kept for 30 days, with reminders, then deleted.
              </li>
              <li>
                Cancelled plans: read-only with export for 30 days after the period ends, then
                deleted after a further 30 days.
              </li>
              <li>A deleted workspace can be restored for 30 days, then it is purged.</li>
            </ul>
          ),
        },
        {
          id: 'contacts',
          title: 'People your team contacts',
          body: (
            <>
              <p>
                Every campaign email carries a one-click unsubscribe and a footer with the
                sender&apos;s address and a link to their privacy notice. An unsubscribe is honoured
                across the whole workspace and never undone.
              </p>
              <p>
                If you received an email sent with our software, you can ask the sender for access
                to your data, to erase it or to stop processing it. Workspaces handle these requests
                within 30 days. An erased address is kept only as a one-way hash, so it is never
                contacted again. You can also write to{' '}
                <a href={`mailto:${SITE_CONTACT.privacy}`}>{SITE_CONTACT.privacy}</a> and we will
                pass the request to the right workspace.
              </p>
            </>
          ),
        },
        {
          id: 'security',
          title: 'Security',
          body: (
            <p>
              Mailbox passwords, sign-in tokens and API keys are encrypted field by field. Each
              workspace&apos;s data is kept apart from every other&apos;s. More detail is on the{' '}
              <Link href="/security">security page</Link>.
            </p>
          ),
        },
        {
          id: 'cookies',
          title: 'Cookies',
          body: (
            <p>
              We use essential cookies only: one to keep you signed in, and short-lived ones that
              protect sign-in and mailbox connection steps. Sign-up and sign-in may show a bot
              check. We do not use advertising cookies.
            </p>
          ),
        },
        {
          id: 'contact',
          title: 'Contact',
          body: (
            <p>
              Privacy questions and requests:{' '}
              <a href={`mailto:${SITE_CONTACT.privacy}`}>{SITE_CONTACT.privacy}</a>.
            </p>
          ),
        },
      ]}
    />
  );
}
