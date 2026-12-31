import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { z } from 'zod';
import { WorkspaceDetailView } from '@/features/admin/workspace-detail';

export const metadata: Metadata = { title: 'Workspace' };

export default async function AdminWorkspacePage({
  params,
}: {
  params: Promise<{ workspaceId: string }>;
}) {
  const { workspaceId } = await params;
  if (!z.uuid().safeParse(workspaceId).success) notFound();
  return <WorkspaceDetailView workspaceId={workspaceId} />;
}
