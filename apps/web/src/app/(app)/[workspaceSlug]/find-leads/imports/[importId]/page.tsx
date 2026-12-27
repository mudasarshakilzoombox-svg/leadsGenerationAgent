import { ImportBatchSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { ImportRunView } from '@/features/imports';
import { loadDetail } from '@/lib/load-detail';

export const metadata: Metadata = { title: 'CSV import' };

export default async function ImportRunPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string; importId: string }>;
}) {
  const batch = await loadDetail(params, (p) => `imports/${p.importId}`, ImportBatchSchema);
  return <ImportRunView initial={batch} />;
}
