import { DiscoveryRunSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { DiscoveryRunView } from '@/features/discovery';
import { loadDetail } from '@/lib/load-detail';

export const metadata: Metadata = { title: 'Discovery run' };

export default async function DiscoveryRunPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string; runId: string }>;
}) {
  const run = await loadDetail(params, (p) => `discovery-runs/${p.runId}`, DiscoveryRunSchema);
  return <DiscoveryRunView initial={run} />;
}
