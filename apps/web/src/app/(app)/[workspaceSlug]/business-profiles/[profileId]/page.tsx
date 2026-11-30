import { BusinessProfileDetailSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { BusinessProfileView } from '@/features/business-profiles';
import { ApiError, serverApi, wsPath } from '@/lib/api/server';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'Business profile' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function BusinessProfilePage({
  params,
}: {
  params: Promise<{ workspaceSlug: string; profileId: string }>;
}) {
  const { membership } = await loadWorkspace(params);
  const { profileId } = await params;
  if (!UUID.test(profileId)) notFound();
  const profile = await serverApi(
    wsPath(membership.workspace.id, `business-profiles/${profileId}`),
    BusinessProfileDetailSchema,
  ).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) notFound();
    throw error;
  });
  return <BusinessProfileView initial={profile} />;
}
