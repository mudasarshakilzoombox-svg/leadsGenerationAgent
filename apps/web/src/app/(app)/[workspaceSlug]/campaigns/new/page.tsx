import type { Metadata } from 'next';
import { Suspense } from 'react';
import { NewCampaignTabs } from '@/features/campaign-quick-start';

export const metadata: Metadata = { title: 'New campaign' };

/** CAM-13 Quick start (default) or CAM-01 step 1, the basics (`?mode=step`). */
export default function NewCampaignPage() {
  return (
    <Suspense>
      <NewCampaignTabs />
    </Suspense>
  );
}
