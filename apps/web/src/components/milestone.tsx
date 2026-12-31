'use client';

// One-time celebration cards (PRD §9 "Success: milestone", 01-frontend §159, ADR-0043). The
// server decides which milestones are pending for this member; the card marks itself seen as
// soon as it appears, so it shows once and a reload does not bring it back.
import { type Milestone, type MilestoneKey, OnboardingStateSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { useQuery } from '@tanstack/react-query';
import { ArrowRight, PartyPopper, X } from 'lucide-react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';

const COPY: Record<
  MilestoneKey,
  { title: string; text: string; next: { label: string; href: string } }
> = {
  FIRST_ICP_ACTIVATED: {
    title: 'Your first ICP is live',
    text: 'The agent now knows who you sell to. Next, find the companies and people that match it.',
    next: { label: 'Find leads', href: 'find-leads' },
  },
  FIRST_CAMPAIGN_LAUNCHED: {
    title: 'Your first campaign is launched',
    text: 'Approved emails go out in the send window. Replies appear in the inbox within 5 minutes.',
    next: { label: 'See campaigns', href: 'campaigns' },
  },
  FIRST_MEETING_BOOKED: {
    title: 'Your first meeting is booked',
    text: 'A lead said yes to talking. Every email sequence to this person has stopped.',
    next: { label: 'See meetings', href: 'meetings' },
  },
};

export function MilestoneCard({ milestone }: { milestone: Milestone }) {
  const { base, href } = useWorkspace();
  const [open, setOpen] = useState(true);
  const sent = useRef(false);
  useEffect(() => {
    if (sent.current) return;
    sent.current = true;
    // Best effort: if this fails the card simply shows once more next time.
    api(`${base}/milestones/${milestone.key}/seen`, null, { method: 'POST' }).catch(() => {});
  }, [base, milestone.key]);
  if (!open) return null;
  const copy = COPY[milestone.key];
  return (
    <section
      aria-labelledby={`milestone-${milestone.key}`}
      className="relative flex flex-col gap-4 overflow-hidden rounded-xl border border-success/30 bg-brand-soft/60 p-5 sm:flex-row sm:items-center"
    >
      <span
        className="flex size-11 shrink-0 items-center justify-center rounded-full bg-success text-white"
        aria-hidden
      >
        <PartyPopper className="size-5" />
      </span>
      <div className="min-w-0 flex-1 pr-8 sm:pr-0">
        <h2 id={`milestone-${milestone.key}`} className="text-base font-semibold">
          {copy.title}
        </h2>
        <p className="text-sm text-muted-foreground">{copy.text}</p>
      </div>
      <Button asChild className="min-h-11 sm:min-h-9 sm:mr-8">
        <Link href={href(copy.next.href)}>
          {copy.next.label} <ArrowRight aria-hidden />
        </Link>
      </Button>
      <Button
        variant="ghost"
        size="icon"
        className="absolute top-2 right-2 size-11 sm:size-9"
        onClick={() => setOpen(false)}
        aria-label="Close"
      >
        <X aria-hidden />
      </Button>
    </section>
  );
}

/** One milestone right where it was reached, if this member has not seen it yet. */
export function PendingMilestone({ milestone }: { milestone: MilestoneKey }) {
  const { base, membership } = useWorkspace();
  const { data } = useQuery({
    queryKey: ['ws', membership.workspace.id, 'milestones', milestone],
    queryFn: () => api(`${base}/onboarding`, OnboardingStateSchema),
    staleTime: Infinity,
  });
  return <Milestones items={(data?.milestones ?? []).filter((m) => m.key === milestone)} />;
}

/** Every pending milestone, newest first. */
export function Milestones({ items }: { items: Milestone[] }) {
  if (items.length === 0) return null;
  return (
    <div className="space-y-3">
      {[...items]
        .sort((a, b) => b.achievedAt.localeCompare(a.achievedAt))
        .map((m) => (
          <MilestoneCard key={m.key} milestone={m} />
        ))}
    </div>
  );
}
