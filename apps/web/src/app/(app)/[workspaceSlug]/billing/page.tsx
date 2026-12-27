import { BillingSchema, CreditBalanceSchema, CreditHistoryPageSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { BillingView } from '@/features/account';
import { serverApi, wsPath } from '@/lib/api/server';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'Billing' };

export default async function BillingPage({
  params,
}: {
  params: Promise<{ workspaceSlug: string }>;
}) {
  const { membership } = await loadWorkspace(params);
  const id = membership.workspace.id;
  const [data, credits, history] = await Promise.all([
    serverApi(wsPath(id, 'billing'), BillingSchema),
    serverApi(wsPath(id, 'billing/credits'), CreditBalanceSchema),
    serverApi(wsPath(id, 'billing/credits/history?limit=25'), CreditHistoryPageSchema),
  ]);
  return <BillingView data={data} credits={credits} history={history} />;
}
