import { DiscoveryRunPageSchema, ImportPageSchema, LeadItemSchema, Page } from '@lga/contracts';
import type { Metadata } from 'next';
import { FindLeadsView } from '@/features/records/find-leads';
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
  const [initial, runs, imports] = await Promise.all([
    serverApi(wsPath(id, 'leads'), Page(LeadItemSchema)),
    // The run and import histories are secondary: the page still renders if they fail.
    serverApi(wsPath(id, 'discovery-runs?limit=5'), DiscoveryRunPageSchema).catch(() => null),
    serverApi(wsPath(id, 'imports?limit=5'), ImportPageSchema).catch(() => null),
  ]);
  return <FindLeadsView initial={initial} runs={runs} imports={imports} />;
}
