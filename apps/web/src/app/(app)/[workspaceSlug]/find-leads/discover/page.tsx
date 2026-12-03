import { IcpOverviewSchema, IntegrationsSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { DiscoverView } from '@/features/discovery';
import { serverApi, wsPath } from '@/lib/api/server';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'Run discovery' };

export default async function DiscoverPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string }>;
}) {
  const { membership } = await loadWorkspace(params);
  const id = membership.workspace.id;
  const [overview, integrations] = await Promise.all([
    serverApi(wsPath(id, 'icps'), IcpOverviewSchema),
    serverApi(wsPath(id, 'integrations'), IntegrationsSchema),
  ]);
  return <DiscoverView overview={overview} integrations={integrations} />;
}
