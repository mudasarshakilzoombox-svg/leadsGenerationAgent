import type { Metadata } from 'next';
import { AuditLogView } from '@/features/audit-log';

export const metadata: Metadata = { title: 'Audit log' };

/** PRD CMP-06 (ADR-0071): who changed what in this workspace (Owners and Admins). */
export default function AuditLogPage() {
  return <AuditLogView />;
}
