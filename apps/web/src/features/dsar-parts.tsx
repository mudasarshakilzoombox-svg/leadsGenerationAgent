'use client';

import { type DsarItem, type DsarStatus, type DsarType, dsarDueState } from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { cn } from '@lga/ui/lib/utils';

// ------------------------------------------------------------------ labels

export const DSAR_TYPE_LABEL: Record<DsarType, string> = {
  ACCESS: 'Access',
  ERASURE: 'Erasure',
  OBJECTION: 'Objection',
};

export const DSAR_STATUS_LABEL: Record<DsarStatus, string> = {
  RECEIVED: 'Received',
  VERIFYING: 'Waiting for identity',
  IN_PROGRESS: 'Identity confirmed',
  COMPLETED: 'Completed',
  REJECTED: 'Rejected',
};

export function DueBadge({ request }: { request: Pick<DsarItem, 'status' | 'dueAt'> }) {
  const state = dsarDueState(request, new Date());
  if (state.kind === 'closed') return null;
  const text =
    state.kind === 'overdue'
      ? `Overdue by ${state.days} ${state.days === 1 ? 'day' : 'days'}`
      : state.days === 0
        ? 'Due today'
        : `Due in ${state.days} ${state.days === 1 ? 'day' : 'days'}`;
  return (
    <Badge
      variant="outline"
      suppressHydrationWarning
      className={cn(
        'font-medium',
        state.kind === 'due_soon' &&
          'border-amber-500/60 bg-amber-50 text-amber-900 dark:bg-amber-950 dark:text-amber-200',
        state.kind === 'overdue' &&
          'border-red-500/60 bg-red-50 text-red-900 dark:bg-red-950 dark:text-red-200',
      )}
    >
      {text}
    </Badge>
  );
}

export function DsarStatusBadge({ status }: { status: DsarStatus }) {
  return (
    <Badge
      variant={status === 'COMPLETED' ? 'secondary' : 'outline'}
      className={cn('font-medium', status === 'REJECTED' && 'text-muted-foreground')}
    >
      {DSAR_STATUS_LABEL[status]}
    </Badge>
  );
}

export function AddressCell({ email }: { email: string | null }) {
  return email ? (
    <span className="break-all">{email}</span>
  ) : (
    <span className="text-muted-foreground italic">Address removed</span>
  );
}

export const DSAR_TYPE_HINT: Record<DsarType, string> = {
  ACCESS: 'The person wants a copy of the data you hold about them.',
  ERASURE:
    'The person wants their data deleted. Only a one-way hash is kept so they are never re-added.',
  OBJECTION: 'The person objects to being contacted. They are suppressed and outreach stops.',
};
