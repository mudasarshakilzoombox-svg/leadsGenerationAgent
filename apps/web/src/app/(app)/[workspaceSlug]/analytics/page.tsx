import { AnalyticsSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { AnalyticsView } from '@/features/analytics/overview';
import { loadReport } from '@/lib/load-report';

export const metadata: Metadata = { title: 'Analytics' };

export default async function AnalyticsPage(props: {
  params: Promise<{ workspaceSlug: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  return <AnalyticsView data={await loadReport(props, () => 'analytics', AnalyticsSchema)} />;
}
