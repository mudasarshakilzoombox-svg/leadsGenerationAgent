'use client';

// Whose data-provider key discovery, Find email and Enrich company use (ADR-0055): the
// workspace's own key (its provider bills it, 0 credits here), ours (credits per result found),
// or none. Every screen that offers those actions reads it to show the cost before acting.

import { type DataSourceInfo, DataSourceInfoSchema } from '@lga/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';

function useKey() {
  const { membership } = useWorkspace();
  return {
    key: ['ws', membership.workspace.id, 'data-source'] as const,
    url: `/workspaces/${membership.workspace.id}/integrations/data-source`,
  };
}

export function useDataSource(initial?: DataSourceInfo, enabled = true) {
  const { key, url } = useKey();
  return useQuery({
    queryKey: key,
    queryFn: () => api(url, DataSourceInfoSchema),
    ...(initial ? { initialData: initial } : {}),
    staleTime: 60_000,
    enabled,
  });
}

/** After a key is added, replaced or revoked: the source may have changed. */
export function useInvalidateDataSource() {
  const queryClient = useQueryClient();
  const { key } = useKey();
  return () => queryClient.invalidateQueries({ queryKey: key });
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** One line on what using the source costs, for dialogs and panels. */
export function dataSourceCostLine(info: DataSourceInfo): string {
  if (info.source === 'PLATFORM') {
    return `Uses our ${info.providerName} account: ${plural(info.creditsPerContact, 'credit')} per contact found, nothing when nothing is found.`;
  }
  if (info.source === 'BYOK') {
    return `Uses your own ${info.providerName} key: your provider bills you, no credits here.`;
  }
  return `Connect a ${info.providerName} key on the Channels page, or import a CSV.`;
}
