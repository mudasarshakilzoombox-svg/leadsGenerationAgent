'use client';

// Channels page (PRD DISC-01, ADR-0044): mailboxes, sending domains, data providers and
// calendars. Provider keys are write-only: the page sends them once and only ever shows the last
// 4 characters. Owners and Admins add, test, replace and revoke keys; everyone else reads. A data
// provider key is optional: without one, our own key is used and paid in credits (ADR-0055).
// With several data keys, Owners and Admins mark the one every data action uses (ADR-0056).

import { zodResolver } from '@hookform/resolvers/zod';
import {
  ApiKeyInputSchema,
  type ProviderConnection,
  ProviderConnectionSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Input } from '@lga/ui/components/input';
import Link from 'next/link';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { applyApiError, Field, FormMessage, SubmitButton } from '@/components/forms';
import { ReauthDialog } from '@/components/reauth-dialog';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';
import { useProviderCache } from './integration-cache';

const ReplaceFormSchema = z.object({ apiKey: ApiKeyInputSchema });
type ReplaceForm = z.infer<typeof ReplaceFormSchema>;

export function ReplaceKeyDialog({
  connection,
  name,
  onClose,
}: {
  connection: ProviderConnection | null;
  name: string;
  onClose: () => void;
}) {
  const cache = useProviderCache();
  const { user } = useWorkspace();
  const [reauthOpen, setReauthOpen] = useState(false);
  const [needsPassword, setNeedsPassword] = useState(false);
  const [intent, setIntent] = useState(idempotencyKey);
  const form = useForm<ReplaceForm>({
    resolver: zodResolver(ReplaceFormSchema),
    defaultValues: { apiKey: '' },
  });
  const { errors, isSubmitting } = form.formState;

  function close() {
    form.reset({ apiKey: '' });
    setIntent(idempotencyKey());
    setNeedsPassword(false);
    onClose();
  }

  const submit = form.handleSubmit(async (values) => {
    if (!connection) return;
    try {
      const updated = await api(
        `${cache.base}/${connection.id}/credentials`,
        ProviderConnectionSchema,
        {
          method: 'PUT',
          body: values,
          headers: { 'Idempotency-Key': intent },
        },
      );
      cache.upsert(updated);
      toast.success(`${name} key replaced.`);
      close();
    } catch (error) {
      if (error instanceof ApiError && error.code === 'REAUTH_REQUIRED') {
        // Accounts that only sign in with Google or Microsoft have no password to confirm.
        if (user.hasPassword) setReauthOpen(true);
        else setNeedsPassword(true);
        return;
      }
      setIntent(idempotencyKey());
      applyApiError(error, form.setError, ['apiKey']);
    }
  });

  return (
    <>
      <Dialog open={connection !== null && !reauthOpen} onOpenChange={(open) => !open && close()}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Replace {name} key</DialogTitle>
            <DialogDescription>
              The new key is tested first. If the test fails, the current key stays in place.
            </DialogDescription>
          </DialogHeader>
          {needsPassword && (
            <FormMessage tone="error">
              Replacing a key needs a password confirmation, and your account signs in with Google
              or Microsoft only.{' '}
              <Link href="/forgot-password" className="underline underline-offset-4">
                Set a password by email
              </Link>
              , then try again.
            </FormMessage>
          )}
          <form
            method="post"
            noValidate
            className="space-y-4"
            aria-label={`Replace ${name} key`}
            onSubmit={submit}
          >
            <Field label="New API key" error={errors.apiKey?.message}>
              {(p) => (
                <Input
                  {...p}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  className="min-h-11 sm:min-h-9"
                  {...form.register('apiKey')}
                />
              )}
            </Field>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className="min-h-11 sm:min-h-9"
                onClick={close}
              >
                Cancel
              </Button>
              <SubmitButton
                className="min-h-11 sm:min-h-9"
                pending={isSubmitting}
                pendingLabel="Testing key…"
              >
                Test and replace
              </SubmitButton>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      <ReauthDialog open={reauthOpen} onOpenChange={setReauthOpen} onDone={() => void submit()} />
    </>
  );
}
