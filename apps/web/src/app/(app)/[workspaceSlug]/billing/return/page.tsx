import { CheckoutStateSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { PermissionPanel } from '@/components/states';
import { CheckoutReturn } from '@/features/billing/checkout-return';
import { ApiError } from '@/lib/api/errors';
import { serverApi, wsPath } from '@/lib/api/server';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'Payment' };

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export default async function BillingReturnPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceSlug: string }>;
  searchParams: Promise<{ checkout?: string | string[] }>;
}) {
  const [{ membership }, { checkout }] = await Promise.all([loadWorkspace(params), searchParams]);
  if (!membership.permissions.includes('billing.manage')) {
    return <PermissionPanel what="payments" />;
  }
  if (typeof checkout !== 'string' || !UUID.test(checkout)) notFound();
  const initial = await serverApi(
    wsPath(membership.workspace.id, `billing/checkouts/${checkout}`),
    CheckoutStateSchema,
  ).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) notFound();
    throw error;
  });
  return <CheckoutReturn initial={initial} />;
}
