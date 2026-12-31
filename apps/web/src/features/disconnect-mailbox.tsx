'use client';

// Mailboxes and sending domains on the Channels page (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054).
// Passwords are write-only: sent once, never shown again. Microsoft 365 and Gmail connect through
// the provider's consent page (a full-page redirect to the API). Members manage their own
// mailboxes, Owners and Admins all of them; Read-only members see everything and change nothing.

import { type Mailbox } from '@lga/contracts';
import { useState } from 'react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { MailboxData } from './mailbox-data';

export function DisconnectDialog({
  mailbox,
  data,
  onClose,
}: {
  mailbox: Mailbox | null;
  data: MailboxData;
  onClose: () => void;
}) {
  const [pending, setPending] = useState(false);
  async function disconnect() {
    if (!mailbox) return;
    setPending(true);
    try {
      await api(`${data.base}/mailboxes/${mailbox.id}`, null, { method: 'DELETE' });
      data.refresh();
      toast.success(
        mailbox.provider === 'SMTP_IMAP'
          ? `${mailbox.emailAddress} disconnected. Its password was deleted.`
          : `${mailbox.emailAddress} disconnected. Its sign-in was deleted.`,
      );
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  }
  return (
    <ConfirmDialog
      open={mailbox !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`Disconnect ${mailbox?.emailAddress ?? 'mailbox'}?`}
      consequence={
        mailbox?.provider === 'MICROSOFT'
          ? 'The saved Microsoft sign-in is deleted and nothing more is sent from this mailbox. Your mailbox is not changed. To remove this app from your Microsoft account too, open My Apps at myapps.microsoft.com (work) or account.microsoft.com (personal).'
          : mailbox?.provider === 'GOOGLE'
            ? 'The saved Google sign-in is deleted and access is revoked at Google. Nothing more is sent from this mailbox, and your mailbox is not changed.'
            : 'The saved password is deleted and nothing more is sent from this mailbox. Your mailbox itself is not changed. You can connect it again later.'
      }
      confirmLabel="Disconnect"
      onConfirm={() => void disconnect()}
      pending={pending}
    />
  );
}
