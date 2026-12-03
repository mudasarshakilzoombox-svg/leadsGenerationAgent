import { DiscoveryRunPageSchema, LeadItemSchema, Page } from '@lga/contracts';
import type { Metadata } from 'next';
import { FindLeadsView } from '@/features/records';
import { serverApi, wsPath } from '@/lib/api/server';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'Find Leads' };

export default async function FindLeadsPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string }>;
}) {
  const { membership } = await loadWorkspace(params);
  const id = membership.workspace.id;
  const [initial, runs] = await Promise.all([
    serverApi(wsPath(id, 'leads'), Page(LeadItemSchema)),
    // The run history is secondary: the page still renders if it fails.
    serverApi(wsPath(id, 'discovery-runs?limit=5'), DiscoveryRunPageSchema).catch(() => null),
  ]);
  return <FindLeadsView initial={initial} runs={runs} />;
}
