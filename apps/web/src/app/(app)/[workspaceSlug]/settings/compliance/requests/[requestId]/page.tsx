import type { Metadata } from 'next';
import { DataRequestView } from '@/features/dsar';

export const metadata: Metadata = { title: 'Data request' };

/** PRD CMP-04 (ADR-0059): one data subject request, worked through step by step. */
export default async function DataRequestPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string; requestId: string }>;
}) {
  const { requestId } = await params;
  return <DataRequestView requestId={requestId} />;
}
