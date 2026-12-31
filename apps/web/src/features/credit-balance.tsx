'use client';

import { type CreditBalance, CreditBalanceSchema } from '@lga/contracts';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';

/**
 * PRD BIL-03 (P2.2, ADR-0046): credits available now, credits held by running work, the grants
 * in the order they are spent, and the credit history.
 */

export const formatCredits = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 1 });

export function useCreditBalance(initialData?: CreditBalance) {
  const { membership } = useWorkspace();
  return useQuery({
    queryKey: ['ws', membership.workspace.id, 'credits'],
    queryFn: () =>
      api(`/workspaces/${membership.workspace.id}/billing/credits`, CreditBalanceSchema),
    ...(initialData ? { initialData } : {}),
    staleTime: 60_000,
  });
}
