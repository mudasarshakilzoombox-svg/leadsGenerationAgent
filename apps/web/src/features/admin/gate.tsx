'use client';

// The lock in front of the console (SECURITY.md §3.1, ADR-0071): sets up an authenticator app, or
// asks for a code when the last check is older than 12 hours. The API enforces both.
import { zodResolver } from '@hookform/resolvers/zod';
import {
  MfaCodeRequestSchema,
  type MfaSetup,
  MfaSetupSchema,
  MfaStatusSchema,
  RecoveryCodesSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Checkbox } from '@lga/ui/components/checkbox';
import { Input } from '@lga/ui/components/input';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Download, KeyRound } from 'lucide-react';
import { type ReactNode, useMemo, useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { encode } from 'uqr';
import { Field, FormMessage, SubmitButton } from '@/components/forms';
import { ReauthDialog } from '@/components/reauth-dialog';
import { CardSkeleton, ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import { CodeForm, MFA_KEY, reasonOf, useAdminAction } from './shared';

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

/** Drawn here, so the secret never leaves the browser. */
function QrCode({ text }: { text: string }) {
  const { size, path } = useMemo(() => {
    const qr = encode(text, { border: 2 });
    return {
      size: qr.size,
      path: qr.data
        .flatMap((row, y) => row.map((on, x) => (on ? `M${x} ${y}h1v1h-1z` : '')))
        .join(''),
    };
  }, [text]);
  return (
    <svg
      viewBox={`0 0 ${size} ${size}`}
      role="img"
      aria-label="QR code for your authenticator app"
      shapeRendering="crispEdges"
      className="size-48 rounded-md border bg-white"
    >
      <path d={path} fill="#000" />
    </svg>
  );
}

function SetupPanel({
  hasPassword,
  onStart,
  onDone,
}: {
  hasPassword: boolean;
  onStart: () => void;
  onDone: () => void;
}) {
  const [setup, setSetup] = useState<MfaSetup | null>(null);
  const [codes, setCodes] = useState<string[] | null>(null);
  const [reauth, setReauth] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const form = useForm<{ code: string }>({
    resolver: zodResolver(MfaCodeRequestSchema),
    defaultValues: { code: '' },
  });

  const needsSignIn = (e: unknown): boolean => {
    if (!(e instanceof ApiError && e.code === 'REAUTH_REQUIRED')) return false;
    if (hasPassword) setReauth(true);
    else
      setError(
        'Your account has no password, so we confirm it with a new sign-in. Sign out, sign in again, and come back here.',
      );
    return true;
  };
  const begin = async () => {
    setPending(true);
    setError(null);
    try {
      setSetup(await api('/admin/mfa/setup', MfaSetupSchema, { method: 'POST' }));
      onStart();
    } catch (e) {
      if (!needsSignIn(e)) setError(reasonOf(e));
    } finally {
      setPending(false);
    }
  };
  const confirm = form.handleSubmit(async (body) => {
    try {
      const res = await api('/admin/mfa/confirm', RecoveryCodesSchema, { method: 'POST', body });
      setCodes(res.recoveryCodes);
    } catch (e) {
      if (!needsSignIn(e)) form.setError('code', { message: reasonOf(e) });
    }
  });

  return (
    <Card className="mx-auto max-w-lg gap-4">
      <CardHeader>
        <h1 className="text-lg font-semibold">Set up two-step sign-in</h1>
        <CardDescription>
          {codes
            ? 'Two-step sign-in is on. Save your recovery codes before you go on.'
            : 'The console needs a code from an authenticator app on your phone, for example Google Authenticator, Microsoft Authenticator or 1Password.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {codes ? (
          <RecoveryCodeList codes={codes} onDone={onDone} />
        ) : setup ? (
          <>
            <div className="space-y-3 text-sm">
              <p>1. Scan this with your authenticator app.</p>
              <QrCode text={setup.uri} />
              <p className="text-muted-foreground">
                Cannot scan it? Type this key:{' '}
                <span className="font-mono text-foreground select-all" data-testid="mfa-key">
                  {setup.secret.match(/.{1,4}/g)?.join(' ')}
                </span>
              </p>
              <p>2. Enter the six digits the app shows.</p>
            </div>
            <form method="post" noValidate className="space-y-4" onSubmit={confirm}>
              <Field label="Code" error={form.formState.errors.code?.message}>
                {(p) => (
                  <Input
                    {...p}
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    className="font-mono tracking-widest"
                    {...form.register('code')}
                  />
                )}
              </Field>
              <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Checking…">
                Turn on
              </SubmitButton>
            </form>
          </>
        ) : (
          <SubmitButton type="button" pending={pending} pendingLabel="Starting…" onClick={begin}>
            Start setup
          </SubmitButton>
        )}
        {error && <FormMessage tone="error">{error}</FormMessage>}
      </CardContent>
      <ReauthDialog
        open={reauth}
        onOpenChange={setReauth}
        onDone={() => void (setup ? confirm() : begin())}
      />
    </Card>
  );
}

function RecoveryCodeList({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [saved, setSaved] = useState(false);
  const text = codes.join('\n');
  const download = () => {
    const url = URL.createObjectURL(new Blob([`${text}\n`], { type: 'text/plain' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = 'recovery-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Each code works once if you lose your phone. They are shown only now, so keep them in a
        password manager or on paper.
      </p>
      <ul
        aria-label="Recovery codes"
        className="grid grid-cols-2 gap-x-6 gap-y-1.5 rounded-md border bg-muted/40 p-4 font-mono text-sm"
      >
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            void navigator.clipboard.writeText(text).then(
              () => toast.success('Copied.'),
              () => toast.error('Copying is blocked here. Download them instead.'),
            )
          }
        >
          <Copy aria-hidden /> Copy
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={download}>
          <Download aria-hidden /> Download
        </Button>
      </div>
      <label className="flex min-h-11 items-center gap-2 text-sm sm:min-h-0">
        <Checkbox checked={saved} onChange={(e) => setSaved(e.target.checked)} />I saved these codes
      </label>
      <Button disabled={!saved} onClick={onDone}>
        Done
      </Button>
    </div>
  );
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
