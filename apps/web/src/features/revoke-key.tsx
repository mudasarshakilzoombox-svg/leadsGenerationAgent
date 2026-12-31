'use client';

// Channels page (PRD DISC-01, ADR-0044): mailboxes, sending domains, data providers and
// calendars. Provider keys are write-only: the page sends them once and only ever shows the last
// 4 characters. Owners and Admins add, test, replace and revoke keys; everyone else reads. A data
// provider key is optional: without one, our own key is used and paid in credits (ADR-0055).
// With several data keys, Owners and Admins mark the one every data action uses (ADR-0056).

import { type ProviderConnection } from '@lga/contracts';
import { useState } from 'react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useProviderCache } from './integration-cache';

export function RevokeDialog({
  connection,
  name,
  onClose,
}: {
  connection: ProviderConnection | null;
  name: string;
  onClose: () => void;
}) {
  const cache = useProviderCache();
  const [pending, setPending] = useState(false);

  async function revoke() {
    if (!connection) return;
    setPending(true);
    try {
      await api(`${cache.base}/${connection.id}/revoke`, null, { method: 'POST' });
      cache.remove(connection.id);
      toast.success(`${name} key revoked and deleted.`);
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <ConfirmDialog
      open={connection !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`Revoke ${name} key?`}
      consequence={`The stored key is deleted and cannot be recovered. Discovery and email finding with ${name} stop until you connect a key again. Your ${name} account itself is not changed.`}
      confirmLabel="Revoke key"
      onConfirm={() => void revoke()}
      pending={pending}
    />
  );
}
