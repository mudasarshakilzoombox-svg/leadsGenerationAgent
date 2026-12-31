'use client';

// The lock in front of the console (SECURITY.md §3.1, ADR-0071): sets up an authenticator app, or
// asks for a code when the last check is older than 12 hours. The API enforces both.
import { StepLoading } from '@/components/lazy-dialog';
import dynamic from 'next/dynamic';
import { MfaStatusSchema, RecoveryCodesSchema } from '@lga/contracts';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { SubmitButton } from '@/components/forms';
import { CardSkeleton, ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import { MFA_KEY } from './admin-data';
import { useAdminAction } from './use-admin-action';

const RecoveryCodeList = dynamic(() => import('./mfa-setup').then((m) => m.RecoveryCodeList), {
  loading: StepLoading,
});
const SetupPanel = dynamic(() => import('./mfa-setup').then((m) => m.SetupPanel), {
  loading: StepLoading,
});
const CodeForm = dynamic(() => import('./code-form').then((m) => m.CodeForm), {
  loading: StepLoading,
});

export function useMfaStatus() {
  return useQuery({
    queryKey: MFA_KEY,
    queryFn: () => api('/admin/mfa', MfaStatusSchema),
    // The check lapses while a page stays open.
    refetchInterval: 5 * 60_000,
  });
}

export function AdminGate({
  hasPassword,
  children,
}: {
  hasPassword: boolean;
  children: ReactNode;
}) {
  const status = useMfaStatus();
  const [settingUp, setSettingUp] = useState(false);
  if (status.isPending) return <CardSkeleton className="mx-auto max-w-lg" />;
  if (!status.data) {
    const refused = status.error instanceof ApiError && status.error.status === 404;
    return (
      <ErrorPanel
        title={refused ? 'Not available from here' : 'The console could not be loaded'}
        {...(refused
          ? {
              message:
                'The console only opens from an internet address on the allowlist (ADMIN_IP_ALLOWLIST on the server).',
            }
          : {})}
        error={status.error}
        onRetry={() => void status.refetch()}
      />
    );
  }
  // Setting up ends with the recovery codes: stay there until they are saved.
  if (!status.data.enrolled || settingUp)
    return (
      <SetupPanel
        hasPassword={hasPassword}
        onStart={() => setSettingUp(true)}
        onDone={() => {
          setSettingUp(false);
          void status.refetch();
        }}
      />
    );
  if (!status.data.verifiedUntil)
    return (
      <Card className="mx-auto max-w-lg gap-4">
        <CardHeader>
          <h1 className="text-lg font-semibold">Enter your code</h1>
          <CardDescription>
            The console asks for a code from your authenticator app every 12 hours.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <CodeForm onDone={() => undefined} />
        </CardContent>
      </Card>
    );
  return children;
}

/** The "Two-step sign-in" page: codes left and new ones. */
export function TwoStepView() {
  const status = useMfaStatus();
  const queryClient = useQueryClient();
  const { run, dialog } = useAdminAction();
  const [codes, setCodes] = useState<string[] | null>(null);
  const [pending, setPending] = useState(false);
  const left = status.data?.recoveryCodesLeft ?? 0;
  const renew = () => {
    setPending(true);
    void run(async () => {
      const res = await api('/admin/mfa/recovery-codes', RecoveryCodesSchema, { method: 'POST' });
      setCodes(res.recoveryCodes);
      await queryClient.invalidateQueries({ queryKey: MFA_KEY });
    }).finally(() => setPending(false));
  };
  return (
    <Card className="max-w-lg gap-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <KeyRound className="size-4" aria-hidden /> Recovery codes
        </CardTitle>
        <CardDescription>
          {left === 1 ? '1 code left.' : `${left} codes left.`} New codes replace the old ones.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {codes ? (
          <RecoveryCodeList codes={codes} onDone={() => setCodes(null)} />
        ) : (
          <SubmitButton type="button" variant="outline" pending={pending} onClick={renew}>
            Make new codes
          </SubmitButton>
        )}
        <p className="text-sm text-muted-foreground">
          New phone? Use a recovery code to sign in, then ask for a reset on the server (see the
          operations guide) and set up the app again.
        </p>
      </CardContent>
      {dialog}
    </Card>
  );
}
