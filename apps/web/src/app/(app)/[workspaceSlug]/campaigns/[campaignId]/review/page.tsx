import { CampaignSetupSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { DraftReviewView } from '@/features/draft-review';
import { loadDetail } from '@/lib/load-detail';

export const metadata: Metadata = { title: 'Review drafts' };

/** APR-01 review queue for one campaign (ADR-0058). */
export default async function DraftReviewPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string; campaignId: string }>;
}) {
  const campaign = await loadDetail(
    params,
    (p) => `campaigns/${p.campaignId}/setup`,
    CampaignSetupSchema,
  );
  return <DraftReviewView campaign={campaign} />;
}
