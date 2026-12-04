import type { Metadata } from 'next';
import { ComplianceView } from '@/features/compliance';

export const metadata: Metadata = { title: 'Compliance' };

/** PRD CMP-01 and CMP-02 (ADR-0051): suppression list and country policy (Owners and Admins). */
export default function CompliancePage() {
  return <ComplianceView />;
}
