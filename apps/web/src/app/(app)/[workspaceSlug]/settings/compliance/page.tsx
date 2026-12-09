import type { Metadata } from 'next';
import { ComplianceView } from '@/features/compliance';

export const metadata: Metadata = { title: 'Compliance' };

/** PRD CMP-01, CMP-02 and CMP-04 (ADR-0051, ADR-0059): suppression list, country policy and data requests (Owners and Admins). */
export default function CompliancePage() {
  return <ComplianceView />;
}
