import { CampaignReportSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { CampaignReportView } from '@/features/analytics/campaign-report';
import { loadReport } from '@/lib/load-report';

export const metadata: Metadata = { title: 'Campaign report' };

export default async function CampaignReportPage(props: {
  params: Promise<{ workspaceSlug: string; campaignId: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  return (
    <CampaignReportView
      data={await loadReport(
        props,
        (p) => `analytics/campaigns/${p.campaignId}`,
        CampaignReportSchema,
      )}
    />
  );
}
