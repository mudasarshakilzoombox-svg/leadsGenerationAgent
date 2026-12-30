import {
  BillingSchema,
  CreditBalanceSchema,
  CreditHistoryPageSchema,
  SubscriptionStateSchema,
} from '@lga/contracts';
import type { Metadata } from 'next';
import { BillingView } from '@/features/billing/billing-view';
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
  const [data, state, credits, history] = await Promise.all([
    serverApi(wsPath(id, 'billing'), BillingSchema),
    serverApi(wsPath(id, 'billing/subscription'), SubscriptionStateSchema),
    serverApi(wsPath(id, 'billing/credits'), CreditBalanceSchema),
    serverApi(wsPath(id, 'billing/credits/history?limit=25'), CreditHistoryPageSchema),
  ]);
  return <BillingView data={data} state={state} credits={credits} history={history} />;
}
