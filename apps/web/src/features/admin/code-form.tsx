'use client';

// Building blocks of the Super Admin console (ADR-0071). Every change goes through ActionDialog:
// a reason, a recent confirmation (a code from the app) and a plain result.
import { zodResolver } from '@hookform/resolvers/zod';
import { type MfaStatus, MfaCodeRequestSchema, MfaStatusSchema } from '@lga/contracts';
import { DialogFooter } from '@lga/ui/components/dialog';
import { Input } from '@lga/ui/components/input';
import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode } from 'react';
import { useForm } from 'react-hook-form';
import { Field, SubmitButton } from '@/components/forms';
import { api } from '@/lib/api/client';
import { MFA_KEY, reasonOf } from './admin-data';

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
