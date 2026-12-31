import { ConversationItemSchema, MailboxListSchema, Page } from '@lga/contracts';
import type { Metadata } from 'next';
import { InboxView } from '@/features/inbox/inbox-view';
import { serverApi, wsPath } from '@/lib/api/server';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'Inbox' };

export default async function InboxPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string }>;
}) {
  const { membership } = await loadWorkspace(params);
  const id = membership.workspace.id;
  const [initial, mailboxes] = await Promise.all([
    serverApi(wsPath(id, 'conversations?filter=needs_attention'), Page(ConversationItemSchema)),
    // For the "replies may be late" notice: with the page, so that it does not push the list down.
    serverApi(wsPath(id, 'mailboxes'), MailboxListSchema).catch(() => undefined),
  ]);
  return <InboxView initial={initial} initialMailboxes={mailboxes} />;
}
