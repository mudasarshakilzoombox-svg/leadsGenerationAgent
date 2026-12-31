'use client';

// Channels page (PRD DISC-01, ADR-0044): mailboxes, sending domains, data providers and
// calendars. Provider keys are write-only: the page sends them once and only ever shows the last
// 4 characters. Owners and Admins add, test, replace and revoke keys; everyone else reads. A data
// provider key is optional: without one, our own key is used and paid in credits (ADR-0055).
// With several data keys, Owners and Admins mark the one every data action uses (ADR-0056).

import { type Integrations, type ProviderConnection } from '@lga/contracts';
import { useQueryClient } from '@tanstack/react-query';
import { useInvalidateDataSource } from '@/features/data-source';
import { useWorkspace } from '@/lib/workspace-context';

// ------------------------------------------------------------------ data providers

/** Keeps the cached Channels data in step after a mutation. */
export function useProviderCache() {
  const { membership } = useWorkspace();
  const queryClient = useQueryClient();
  const key = ['ws', membership.workspace.id, 'integrations'];
  const invalidateSource = useInvalidateDataSource();
  return {
    base: `/workspaces/${membership.workspace.id}/integrations`,
    upsert(connection: ProviderConnection) {
      void invalidateSource();
      queryClient.setQueryData<Integrations>(key, (old) =>
        old
          ? {
              ...old,
              providers: old.providers.some((p) => p.id === connection.id)
                ? old.providers.map((p) => (p.id === connection.id ? connection : p))
                : [...old.providers, connection],
            }
          : old,
      );
    },
    async reload() {
      await Promise.all([invalidateSource(), queryClient.invalidateQueries({ queryKey: key })]);
    },
    remove(id: string) {
      void invalidateSource();
      queryClient.setQueryData<Integrations>(key, (old) =>
        old ? { ...old, providers: old.providers.filter((p) => p.id !== id) } : old,
      );
      // Revoking the default makes the next-oldest key the default.
      void queryClient.invalidateQueries({ queryKey: key });
    },
  };
}
