import { CURRENT_TERMS_VERSION, PLANS } from '@lga/contracts';
import { APP_NAME } from '@lga/shared';
import type { Metadata } from 'next';
import Link from 'next/link';
import { LegalPage } from '@/components/site/legal-page';
import { SITE_CONTACT } from '@/components/site/site-config';

export const metadata: Metadata = {
  title: 'Terms of Service',
  description: `The terms for using ${APP_NAME}, including the acceptable use rules for outreach.`,
};

export default function TermsPage() {
  return (
    <LegalPage
      eyebrow="Legal"
      title="Terms of Service and acceptable use"
      intro="The rules for using the service, what you can expect from us, and what we expect from every team that sends email with it."
      updated={CURRENT_TERMS_VERSION}
      note={
        <>
          This is a plain-language summary of terms version {CURRENT_TERMS_VERSION}, the version you
          accept at sign-up. The full legal text will replace it before paid plans open. Questions:{' '}
          <a href={`mailto:${SITE_CONTACT.general}`}>{SITE_CONTACT.general}</a>.
        </>
      }
      sections={[
        {
          id: 'service',
          title: 'The service',
          body: (
            <p>
              {APP_NAME} analyses your website, proposes an ideal customer profile, finds and
              verifies business contacts through data providers, writes draft emails with AI and
              sends the ones your team approves from mailboxes you connect.
            </p>
          ),
        },
        {
          id: 'accounts',
          title: 'Accounts and workspaces',
          body: (
            <ul>
              <li>
                Give accurate details and keep your sign-in to yourself. One person per login.
              </li>
              <li>
                Each workspace has one Owner, who is responsible for its use, its plan and the
                people they invite.
              </li>
              <li>Some actions need a verified email or a recent sign-in.</li>
            </ul>
          ),
        },
        {
          id: 'plans',
          title: 'Trial, plans and credits',
          body: (
            <ul>
              <li>
                The trial lasts {PLANS.trial.trialDays} days and needs no card. It has its own
                limits, including {PLANS.trial.limits.emailsPerDay} emails a day.
              </li>
              <li>
                Plans, limits, prices and credit costs are those on the{' '}
                <Link href="/pricing">pricing page</Link> when you subscribe.
              </li>
              <li>
                Credits are reserved before a paid action and only charged when it produces a
                result. Pack credits last 12 months.
              </li>
            </ul>
          ),
        },
        {
          id: 'your-data',
          title: 'Your data',
          body: (
            <>
              <p>
                Your workspace data belongs to your organisation. You let us process it only to run
                the service for you. You can export your contacts, and delete records or the whole
                workspace.
              </p>
              <p>
                You are responsible for having a lawful basis for the contacts you import or
                discover, and for following the email and privacy laws that apply where you and your
                recipients are. The product helps, with suppression, country rules and data request
                tools, but it does not replace your own legal advice.
              </p>
            </>
          ),
        },
        {
          id: 'acceptable-use',
          title: 'Acceptable use',
          body: (
            <>
              <p>When you use the service to contact people, you agree to:</p>
              <ul>
                <li>
                  Email business addresses about business matters only. No personal addresses.
                </li>
                <li>Say honestly who you are, in the sender name, subject and body.</li>
                <li>
                  Use only contacts you have a lawful basis to email, and never contact anyone who
                  unsubscribed or asked not to be contacted.
                </li>
                <li>
                  Send nothing deceptive, abusive, illegal, or containing malware or phishing.
                </li>
                <li>
                  Not scrape or automate LinkedIn or any other site against its terms, and not probe
                  mail servers to guess addresses.
                </li>
                <li>
                  Not try to get around sending limits, suppression, country rules, approval or any
                  other safeguard, and not test or attack the service&apos;s security without our
                  written permission.
                </li>
              </ul>
              <p>
                We may pause sending, or suspend a workspace, when we see high bounce or complaint
                rates or a breach of these rules. We tell the Owner why.
              </p>
            </>
          ),
        },
        {
          id: 'availability',
          title: 'Availability and changes',
          body: (
            <p>
              We work to keep the service available and your data backed up, but cannot promise it
              will never be interrupted. When these terms change in a way that matters, we tell
              Owners in advance and ask for acceptance of the new version.
            </p>
          ),
        },
        {
          id: 'ending',
          title: 'Ending the service',
          body: (
            <p>
              You can stop at any time. After a plan ends, your workspace stays read-only with
              export for 30 days, then it is deleted as described in the{' '}
              <Link href="/privacy#retention">privacy summary</Link>.
            </p>
          ),
        },
      ]}
    />
  );
}
