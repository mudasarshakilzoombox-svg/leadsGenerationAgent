'use client';

// PRD WS-08 (P1.4, ADR-0043): the guided first run. Website → review the profile → review the
// proposed ICPs → activate one, with a one-time milestone at the end. The step comes from the
// server on every load (derived from the records), so leaving and coming back resumes.
import { type OnboardingState } from '@lga/contracts';
import { ArrowRight } from 'lucide-react';
import Link from 'next/link';
import { FormMessage } from '@/components/forms';
import { Milestones } from '@/components/milestone';
import { useWorkspace } from '@/lib/workspace-context';

// ------------------------------------------------------------------ done

export function DoneStep({ state }: { state: OnboardingState }) {
  const { href } = useWorkspace();
  return (
    <section aria-label="Setup complete" className="space-y-4">
      {state.milestones.length > 0 ? (
        <Milestones items={state.milestones} />
      ) : (
        <FormMessage tone="success">Your ICP is active.</FormMessage>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <NextLink
          href={href('icp')}
          title="Project docs"
          text="Your business, offers and ICPs in one place."
        />
        {state.activeIcpId && (
          <NextLink
            href={href(`icps/${state.activeIcpId}`)}
            title="Fine-tune your ICP"
            text="Edit industries, sizes, countries and personas."
          />
        )}
        <NextLink
          href={href('campaigns/new')}
          title="Start your first campaign"
          text="Quick start finds leads and drafts emails for you to review."
        />
      </div>
    </section>
  );
}

function NextLink({ href, title, text }: { href: string; title: string; text: string }) {
  return (
    <Link
      href={href}
      className="group flex min-h-11 flex-col gap-1 rounded-xl border bg-card p-4 transition-transform hover:-translate-y-0.5 hover:border-brand/60"
    >
      <span className="flex items-center justify-between gap-2 font-medium">
        {title}
        <ArrowRight
          className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5"
          aria-hidden
        />
      </span>
      <span className="text-sm text-muted-foreground">{text}</span>
    </Link>
  );
}
