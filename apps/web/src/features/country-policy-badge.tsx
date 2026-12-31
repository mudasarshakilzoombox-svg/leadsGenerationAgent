'use client';

import { type CountryPolicyStatus } from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { cn } from '@lga/ui/lib/utils';
import { Ban } from 'lucide-react';

export const COUNTRY_STATUS_LABEL: Record<CountryPolicyStatus, string> = {
  ALLOWED: 'Allowed',
  NEEDS_ATTESTATION: 'Needs attestation',
  BLOCKED: 'Blocked: needs consent',
};

const STATUS_TONE: Record<CountryPolicyStatus, string> = {
  ALLOWED: 'border-transparent bg-success/12 text-success-text',
  NEEDS_ATTESTATION: 'border-transparent bg-warning/15 text-warning-text',
  BLOCKED: 'border-transparent bg-destructive/10 text-destructive-text',
};

/** Country policy status of a contact or country (CMP-02). */
export function CountryPolicyBadge({ status }: { status: CountryPolicyStatus }) {
  return (
    <Badge variant="outline" className={cn('font-medium', STATUS_TONE[status])}>
      {COUNTRY_STATUS_LABEL[status]}
    </Badge>
  );
}

/** The contact's address or domain is on the suppression list (CMP-01). */
export function SuppressedBadge() {
  return (
    <Badge
      variant="outline"
      className="gap-1 border-transparent bg-destructive/10 font-medium text-destructive-text"
    >
      <Ban className="size-3" aria-hidden />
      Suppressed
    </Badge>
  );
}
