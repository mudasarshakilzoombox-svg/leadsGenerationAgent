import type { Metadata } from 'next';
import { NewBusinessProfileView } from '@/features/business-profiles';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'Add your website' };

export default async function NewBusinessProfilePage({
  params,
}: {
  params: Promise<{ workspaceSlug: string }>;
}) {
  await loadWorkspace(params);
  return <NewBusinessProfileView />;
}
