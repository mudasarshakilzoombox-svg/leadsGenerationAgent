import { IcpOverviewSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { ImportView } from '@/features/imports';
import { serverApi, wsPath } from '@/lib/api/server';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'Import CSV' };

export default async function ImportPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string }>;
}) {
  const { membership } = await loadWorkspace(params);
  const overview = await serverApi(wsPath(membership.workspace.id, 'icps'), IcpOverviewSchema);
  return <ImportView overview={overview} />;
}
