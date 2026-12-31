'use client';

// Mailboxes and sending domains on the Channels page (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054).
// Passwords are write-only: sent once, never shown again. Microsoft 365 and Gmail connect through
// the provider's consent page (a full-page redirect to the API). Members manage their own
// mailboxes, Owners and Admins all of them; Read-only members see everything and change nothing.

import {
  MAILBOX_PRESETS,
  type Mailbox,
  type MailboxList,
  MailboxListSchema,
  type MailboxOAuthProvider,
  type MailboxOAuthProviders,
  type SendingDomain,
  type SendingDomainList,
  SendingDomainListSchema,
} from '@lga/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';

export const TOUCH = 'min-h-11 sm:min-h-9';

export interface MailboxInitialData {
  mailboxes: MailboxList;
  domains: SendingDomainList;
  oauth: MailboxOAuthProviders;
}

export const OAUTH_PATH: Record<'MICROSOFT' | 'GOOGLE', MailboxOAuthProvider> = {
  MICROSOFT: 'microsoft',
  GOOGLE: 'google',
};

/** Provider consent through the API (full-page navigation; ADR-0054). */
export function oauthStartHref(
  base: string,
  provider: MailboxOAuthProvider,
  mailboxId?: string,
): string {
  const qs = mailboxId ? `?${new URLSearchParams({ mailboxId }).toString()}` : '';
  return `/api/v1${base}/mailboxes/oauth/${provider}/start${qs}`;
}

export function providerLabel(m: Mailbox): string {
  if (m.provider === 'MICROSOFT') return 'Microsoft 365';
  if (m.provider === 'GOOGLE') return 'Gmail (Google sign-in)';
  return m.preset ? MAILBOX_PRESETS[m.preset].label : 'SMTP/IMAP';
}

// ------------------------------------------------------------------ data

export function useMailboxData(initial: MailboxInitialData) {
  const { membership } = useWorkspace();
  const base = `/workspaces/${membership.workspace.id}`;
  const mailboxKey = ['ws', membership.workspace.id, 'mailboxes'];
  const domainKey = ['ws', membership.workspace.id, 'sending-domains'];
  const queryClient = useQueryClient();
  const mailboxes = useQuery({
    queryKey: mailboxKey,
    queryFn: () => api(`${base}/mailboxes`, MailboxListSchema),
    initialData: initial.mailboxes,
  });
  const domains = useQuery({
    queryKey: domainKey,
    queryFn: () => api(`${base}/sending-domains`, SendingDomainListSchema),
    initialData: initial.domains,
  });
  return {
    base,
    mailboxes,
    domains,
    oauth: initial.oauth,
    upsertMailbox(mailbox: Mailbox) {
      queryClient.setQueryData<MailboxList>(mailboxKey, (old) =>
        old
          ? {
              ...old,
              items: old.items.some((m) => m.id === mailbox.id)
                ? old.items.map((m) => (m.id === mailbox.id ? mailbox : m))
                : [...old.items, mailbox],
            }
          : old,
      );
    },
    upsertDomain(domain: SendingDomain) {
      queryClient.setQueryData<SendingDomainList>(domainKey, (old) =>
        old ? { items: old.items.map((d) => (d.id === domain.id ? domain : d)) } : old,
      );
    },
    refresh() {
      void queryClient.invalidateQueries({ queryKey: mailboxKey });
      void queryClient.invalidateQueries({ queryKey: domainKey });
    },
  };
}

export type MailboxData = ReturnType<typeof useMailboxData>;
