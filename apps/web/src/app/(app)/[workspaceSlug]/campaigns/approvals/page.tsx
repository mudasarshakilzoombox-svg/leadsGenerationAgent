import type { Metadata } from 'next';
import { LaunchApprovalsView } from '@/features/launch-approvals';

export const metadata: Metadata = { title: 'Launch requests' };

/** APR-04: launch requests, approved or rejected by Owners and Admins (ADR-0017). */
export default function LaunchApprovalsPage() {
  return <LaunchApprovalsView />;
}
