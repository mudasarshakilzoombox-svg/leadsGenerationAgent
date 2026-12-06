import {
  IntegrationsSchema,
  MailboxListSchema,
  MailboxOAuthProvidersSchema,
  SendingDomainListSchema,
} from '@lga/contracts';
import type { Metadata } from 'next';
import { IntegrationsView } from '@/features/integrations';
import { serverApi, wsPath } from '@/lib/api/server';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'Channels' };

export default async function IntegrationsPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string }>;
}) {
  const { membership } = await loadWorkspace(params);
  const id = membership.workspace.id;
  const [data, mailboxes, domains, oauth] = await Promise.all([
    serverApi(wsPath(id, 'integrations'), IntegrationsSchema),
    serverApi(wsPath(id, 'mailboxes'), MailboxListSchema),
    serverApi(wsPath(id, 'sending-domains'), SendingDomainListSchema),
    serverApi(wsPath(id, 'mailboxes/oauth/providers'), MailboxOAuthProvidersSchema),
  ]);
  return <IntegrationsView data={data} mailboxData={{ mailboxes, domains, oauth }} />;
}
