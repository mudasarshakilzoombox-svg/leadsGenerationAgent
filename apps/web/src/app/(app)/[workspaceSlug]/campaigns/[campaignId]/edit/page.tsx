import { CampaignSetupSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { CampaignEditor } from '@/features/campaign-wizard';
import { loadDetail } from '@/lib/load-detail';

export const metadata: Metadata = { title: 'Edit campaign' };

/** CAM-01 wizard for an existing campaign (autosave with If-Match, ADR-0057). */
export default async function EditCampaignPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string; campaignId: string }>;
}) {
  const setup = await loadDetail(
    params,
    (p) => `campaigns/${p.campaignId}/setup`,
    CampaignSetupSchema,
  );
  return <CampaignEditor initial={setup} />;
}
