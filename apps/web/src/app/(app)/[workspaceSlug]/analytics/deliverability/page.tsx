import { DeliverabilitySchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { DeliverabilityView } from '@/features/analytics/deliverability';
import { loadReport } from '@/lib/load-report';

export const metadata: Metadata = { title: 'Deliverability' };

export default async function DeliverabilityPage(props: {
  params: Promise<{ workspaceSlug: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  return (
    <DeliverabilityView
      data={await loadReport(props, () => 'analytics/deliverability', DeliverabilitySchema)}
    />
  );
}
