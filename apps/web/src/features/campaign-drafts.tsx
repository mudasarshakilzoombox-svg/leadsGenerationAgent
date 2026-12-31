'use client';

import { LocalTime } from '@/components/local-time';
import { DraftSummarySchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { useQuery } from '@tanstack/react-query';
import { CreditCard } from 'lucide-react';
import Link from 'next/link';
import { api } from '@/lib/api/client';

import { useWorkspace } from '@/lib/workspace-context';

export const draftSummaryKey = (campaignId: string) => ['campaign-drafts', campaignId, 'summary'];
export const launchChecksKey = (campaignId: string) => ['campaign-launch-checks', campaignId];

/** The draft summary, polled while drafts are being written. */
export function useDraftSummary(campaignId: string) {
  const { base } = useWorkspace();
  return useQuery({
    queryKey: draftSummaryKey(campaignId),
    queryFn: () => api(`${base}/campaigns/${campaignId}/drafts/summary`, DraftSummarySchema),
    refetchInterval: (q) => ((q.state.data?.byStatus.PENDING_GENERATION ?? 0) > 0 ? 3000 : false),
  });
}

/** "Paused: out of credits" (CAM-04 AC4): drafting resumes by itself once credits are back. */
export function OutOfCreditsBanner({ since }: { since: string }) {
  const { href } = useWorkspace();
  return (
    <div
      role="alert"
      className="flex flex-col gap-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm sm:flex-row sm:items-center sm:justify-between"
    >
      <p className="flex items-start gap-2">
        <CreditCard className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
        <span>
          <span className="font-medium">Paused: out of credits.</span> Drafting stopped on{' '}
          <LocalTime iso={since} time />. It resumes by itself when credits are available.
        </span>
      </p>
      <Button asChild className="h-11 shrink-0 sm:h-9">
        <Link href={href('billing')}>Buy credits</Link>
      </Button>
    </div>
  );
}
