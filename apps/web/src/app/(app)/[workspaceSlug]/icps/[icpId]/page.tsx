import { BusinessProfileDetailSchema, IcpDetailSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { IcpEditorView } from '@/features/icps';
import { ApiError, serverApi, wsPath } from '@/lib/api/server';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'ICP' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const orNotFound = (error: unknown): never => {
  if (error instanceof ApiError && error.status === 404) notFound();
  throw error;
};

export default async function IcpPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceSlug: string; icpId: string }>;
  searchParams: Promise<{ from?: string }>;
}) {
  const { membership } = await loadWorkspace(params);
  const { icpId } = await params;
  if (!UUID.test(icpId)) notFound();
  const icp = await serverApi(
    wsPath(membership.workspace.id, `icps/${icpId}`),
    IcpDetailSchema,
  ).catch(orNotFound);
  const profile = await serverApi(
    wsPath(membership.workspace.id, `business-profiles/${icp.businessProfileId}`),
    BusinessProfileDetailSchema,
  ).catch(orNotFound);
  return (
    <IcpEditorView
      key={icp.id}
      initial={icp}
      offerings={profile.offerings.filter((o) => !o.archived)}
      fromSetup={(await searchParams).from === 'onboarding'}
    />
  );
}
