'use client';

import { type CheckoutState, CheckoutStateSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Clock, Loader2, XCircle } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect } from 'react';
import { ErrorPanel } from '@/components/states';
import { formatCredits } from '@/features/credit-balance';
import { api } from '@/lib/api/client';
import { humanize } from '@/lib/format';
import { useSupportEmail } from '@/lib/support';
import { useWorkspace } from '@/lib/workspace-context';
import { billingError } from './shared';

const FAST_POLLS = 15;

/**
 * Back from the payment page (BIL-01 AC2). The address proves nothing: this waits until the
 * server has confirmed the payment with the provider.
 */
export function CheckoutReturn({ initial }: { initial: CheckoutState }) {
  const { base, href, membership } = useWorkspace();
  const router = useRouter();
  const client = useQueryClient();
  const support = useSupportEmail();
  const checkout = useQuery({
    queryKey: ['ws', membership.workspace.id, 'checkout', initial.id],
    queryFn: () => api(`${base}/billing/checkouts/${initial.id}`, CheckoutStateSchema),
    initialData: initial,
    refetchInterval: (query) => {
      const status = query.state.data?.status;
      if (status !== 'OPEN' && status !== 'PROCESSING') return false;
      return query.state.dataUpdateCount < FAST_POLLS ? 2_000 : 10_000;
    },
  });
  const { status, kind, planKey, credits } = checkout.data;

  useEffect(() => {
    if (status !== 'COMPLETED') return;
    void client.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
    // The shell's plan, banners and permissions come from the server.
    router.refresh();
  }, [status, client, membership.workspace.id, router]);

  if (checkout.isError) {
    return (
      <ErrorPanel
        title="The payment could not be checked"
        message={`${billingError(checkout.error)} If you paid, nothing is lost: it is applied as soon as it is confirmed.`}
        onRetry={() => void checkout.refetch()}
      />
    );
  }
  const back = (label: string, variant: 'default' | 'outline' = 'default') => (
    <Button asChild variant={variant} className="h-11 sm:h-9">
      <Link href={href('billing')}>{label}</Link>
    </Button>
  );
  if (status === 'COMPLETED') {
    return (
      <Result
        icon={<CheckCircle2 className="size-8 text-success" aria-hidden />}
        title={kind === 'PACK' ? 'Your credits are here' : `Welcome to ${humanize(planKey)}`}
        action={
          <>
            <Button asChild className="h-11 sm:h-9">
              <Link href={href()}>Go to the dashboard</Link>
            </Button>
            {back('See billing', 'outline')}
          </>
        }
      >
        Payment confirmed. {formatCredits(credits ?? 0)} credits were added.
      </Result>
    );
  }
  if (status === 'EXPIRED' || status === 'FAILED') {
    return (
      <Result
        icon={<XCircle className="size-8 text-destructive" aria-hidden />}
        title="This payment was not completed"
        action={back('Back to billing')}
      >
        Your plan and credits did not change. You can start again from the Billing page. If you were
        charged anyway,{' '}
        {support ? (
          <a href={`mailto:${support}`} className="font-medium text-foreground underline">
            contact support
          </a>
        ) : (
          'contact support'
        )}{' '}
        and we refund it.
      </Result>
    );
  }
  const later = status === 'PROCESSING';
  return (
    <Result
      icon={
        later ? (
          <Clock className="size-8 text-warning" aria-hidden />
        ) : (
          <Loader2 className="size-8 animate-spin text-muted-foreground" aria-hidden />
        )
      }
      title={later ? 'Your payment is on its way' : 'Confirming your payment'}
      action={back('Back to billing', 'outline')}
    >
      {later
        ? 'Your payment method takes a few days. We apply your purchase as soon as the money arrives.'
        : 'This usually takes a few seconds. You can leave this page; your purchase is applied either way.'}
    </Result>
  );
}

function Result({
  icon,
  title,
  children,
  action,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
  action: ReactNode;
}) {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-4 py-12 text-center">
      {icon}
      <div role="status" className="space-y-2">
        <h1 className="text-xl font-semibold">{title}</h1>
        <p className="text-sm text-muted-foreground">{children}</p>
      </div>
      <div className="flex flex-wrap justify-center gap-2">{action}</div>
    </div>
  );
}
