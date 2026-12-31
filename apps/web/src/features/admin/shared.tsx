'use client';

// Building blocks of the Super Admin console (ADR-0071). Every change goes through ActionDialog:
// a reason, a recent confirmation (a code from the app) and a plain result.
import { zodResolver } from '@hookform/resolvers/zod';
import { type MfaStatus, MfaCodeRequestSchema, MfaStatusSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Input, Textarea } from '@lga/ui/components/input';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import type { z } from 'zod';
import { Field, FormMessage, SubmitButton } from '@/components/forms';
import { api, toQuery } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';

export const MFA_KEY = ['admin', 'mfa'] as const;

/** The API's words for one field when it has them, the general message otherwise. */
export const reasonOf = (error: unknown): string =>
  (error instanceof ApiError && error.fieldErrors[0]?.message) || errorMessage(error);

/** The last moment of a day picked in a date field. */
export const endOfDay = (day: string): string => `${day}T23:59:59.000Z`;
export const tomorrow = (): string => new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

type Params = Record<string, string | undefined>;

export function useAdminList<
  S extends z.ZodType<{ data: { id: string }[]; nextCursor: string | null }>,
>(resource: string, schema: S, params: Params) {
  const query = useInfiniteQuery({
    queryKey: ['admin', resource, params],
    queryFn: ({ pageParam }) =>
      api(`/admin/${resource}${toQuery({ ...params, cursor: pageParam })}`, schema),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
  });
  const rows = (query.data?.pages.flatMap((p) => p.data) ?? []) as z.output<S>['data'];
  return { ...query, rows };
}

/** A code from the app or a recovery code. Passing it also confirms the next change. */
export function CodeForm({
  onDone,
  submitLabel = 'Continue',
  extra,
}: {
  onDone: (status: MfaStatus) => void;
  submitLabel?: string;
  extra?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const form = useForm<{ code: string }>({
    resolver: zodResolver(MfaCodeRequestSchema),
    defaultValues: { code: '' },
  });
  return (
    <form
      method="post"
      noValidate
      className="space-y-4"
      onSubmit={form.handleSubmit(async (body) => {
        try {
          const status = await api('/admin/mfa/verify', MfaStatusSchema, { method: 'POST', body });
          queryClient.setQueryData(MFA_KEY, status);
          form.reset();
          onDone(status);
        } catch (error) {
          form.setError('code', { message: reasonOf(error) });
        }
      })}
    >
      <Field
        label="Code"
        error={form.formState.errors.code?.message}
        hint="Six digits from your authenticator app, or a recovery code."
      >
        {(p) => (
          <Input
            {...p}
            autoFocus
            autoComplete="one-time-code"
            autoCapitalize="off"
            spellCheck={false}
            className="font-mono tracking-widest"
            {...form.register('code')}
          />
        )}
      </Field>
      <DialogFooter>
        {extra}
        <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Checking…">
          {submitLabel}
        </SubmitButton>
      </DialogFooter>
    </form>
  );
}

/**
 * Runs a change. When the API wants a recent confirmation it asks for a code and runs it again;
 * when the 12 hours are over the console locks itself (the gate asks for a code).
 */
export function useAdminAction() {
  const queryClient = useQueryClient();
  const [retry, setRetry] = useState<(() => void) | null>(null);
  const run = async (work: () => Promise<void>, onError?: (message: string) => void) => {
    try {
      await work();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'REAUTH_REQUIRED')
        return setRetry(() => () => void run(work, onError));
      if (error instanceof ApiError && error.code === 'MFA_REQUIRED')
        return void queryClient.invalidateQueries({ queryKey: MFA_KEY });
      (onError ?? toast.error)(reasonOf(error));
    }
  };
  const dialog = (
    <Dialog open={retry !== null} onOpenChange={(open) => !open && setRetry(null)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Confirm it&apos;s you</DialogTitle>
          <DialogDescription>
            Changes need a code entered recently. Your change runs right after.
          </DialogDescription>
        </DialogHeader>
        <CodeForm
          submitLabel="Confirm"
          onDone={() => {
            const again = retry;
            setRetry(null);
            again?.();
          }}
          extra={
            <Button type="button" variant="outline" onClick={() => setRetry(null)}>
              Cancel
            </Button>
          }
        />
      </DialogContent>
    </Dialog>
  );
  return { run, dialog };
}

/** A change with its reason. `onSubmit` throws to show what went wrong; the dialog stays open. */
export function ActionDialog({
  open,
  onOpenChange,
  title,
  description,
  submitLabel,
  destructive = false,
  valid = true,
  minReason = 3,
  reasonHint,
  done,
  onSubmit,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  submitLabel: string;
  destructive?: boolean;
  valid?: boolean;
  minReason?: number;
  /** Who reads the reason. */
  reasonHint: string;
  done?: string;
  onSubmit: (reason: string) => Promise<void>;
  children?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const { run, dialog } = useAdminAction();
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => {
    setReason('');
    setError(null);
    onOpenChange(false);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (reason.trim().length < minReason)
      return setError(
        minReason > 3 ? `Say why, in at least ${minReason} characters.` : 'Give a reason.',
      );
    setError(null);
    setPending(true);
    void run(async () => {
      setPending(true);
      await onSubmit(reason.trim());
      if (done) toast.success(done);
      close();
      await queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'admin' && q.queryKey[1] !== 'mfa',
      });
    }, setError).finally(() => setPending(false));
  };
  return (
    <>
      <Dialog open={open} onOpenChange={(o) => (o ? onOpenChange(true) : close())}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2">{description}</div>
            </DialogDescription>
          </DialogHeader>
          <form method="post" noValidate className="space-y-4" onSubmit={submit}>
            {children}
            <Field label="Reason" hint={reasonHint}>
              {(p) => (
                <Textarea
                  {...p}
                  rows={2}
                  maxLength={300}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              )}
            </Field>
            {error && <FormMessage tone="error">{error}</FormMessage>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>
                Cancel
              </Button>
              <SubmitButton
                pending={pending}
                disabled={!valid}
                variant={destructive ? 'destructive' : 'default'}
              >
                {submitLabel}
              </SubmitButton>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {dialog}
    </>
  );
}
