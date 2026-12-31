'use client';

import { Button } from '@lga/ui/components/button';
import Link from 'next/link';
import { useCan, useWorkspace } from '@/lib/workspace-context';

/** Shown on the campaign detail page: editable campaigns open the wizard. */
export function EditCampaignLink({ campaignId, status }: { campaignId: string; status: string }) {
  const { href } = useWorkspace();
  const canEdit = useCan('campaigns.edit');
  if (!canEdit || status === 'COMPLETED' || status === 'ARCHIVED') return null;
  return (
    <Button asChild variant="outline" className="h-11 sm:h-9">
      <Link href={href(`campaigns/${campaignId}/edit`)}>Edit</Link>
    </Button>
  );
}
