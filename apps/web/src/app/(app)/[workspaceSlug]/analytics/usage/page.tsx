import { UsageSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { UsageView } from '@/features/analytics/usage';
import { loadReport } from '@/lib/load-report';

export const metadata: Metadata = { title: 'Usage' };

export default async function UsagePage(props: {
  params: Promise<{ workspaceSlug: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  return <UsageView data={await loadReport(props, () => 'analytics/usage', UsageSchema)} />;
}
