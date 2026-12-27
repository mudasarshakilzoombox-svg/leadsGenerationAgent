import { BusinessProfileListSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { BusinessProfilesListView } from '@/features/business-profiles-list';
import { serverApi, wsPath } from '@/lib/api/server';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'Businesses' };

export default async function BusinessProfilesPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string }>;
}) {
  const { membership } = await loadWorkspace(params);
  const list = await serverApi(
    wsPath(membership.workspace.id, 'business-profiles?archived=false'),
    BusinessProfileListSchema,
  );
  return <BusinessProfilesListView initial={list} />;
}
