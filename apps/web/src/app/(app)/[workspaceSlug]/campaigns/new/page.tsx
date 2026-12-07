import type { Metadata } from 'next';
import { NewCampaignView } from '@/features/campaign-wizard';

export const metadata: Metadata = { title: 'New campaign' };

/** CAM-01 step 1: the basics; the first save creates the Draft and opens the editor. */
export default function NewCampaignPage() {
  return <NewCampaignView />;
}
