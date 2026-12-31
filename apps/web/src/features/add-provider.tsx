'use client';

// Channels page (PRD DISC-01, ADR-0044): mailboxes, sending domains, data providers and
// calendars. Provider keys are write-only: the page sends them once and only ever shows the last
// 4 characters. Owners and Admins add, test, replace and revoke keys; everyone else reads. A data
// provider key is optional: without one, our own key is used and paid in credits (ADR-0055).
// With several data keys, Owners and Admins mark the one every data action uses (ADR-0056).

import { zodResolver } from '@hookform/resolvers/zod';
import {
  ApiKeyInputSchema,
  ByokProviderKeySchema,
  type ProviderCatalogEntry,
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { ExternalLink } from 'lucide-react';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { api, idempotencyKey } from '@/lib/api/client';
import { useProviderCache } from './integration-cache';

// ------------------------------------------------------------------ dialogs

const AddFormSchema = z.object({ provider: ByokProviderKeySchema, apiKey: ApiKeyInputSchema });
type AddForm = z.infer<typeof AddFormSchema>;

export function AddProviderDialog({
  open,
  onOpenChange,
  catalog,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  catalog: ProviderCatalogEntry[];
}) {
  const cache = useProviderCache();
  const [intent, setIntent] = useState(idempotencyKey);
  const form = useForm<AddForm>({
    resolver: zodResolver(AddFormSchema),
    defaultValues: { provider: catalog[0]?.key ?? 'hunter', apiKey: '' },
  });
  const provider = useWatch({ control: form.control, name: 'provider' });
  const entry = catalog.find((c) => c.key === provider) ?? catalog[0];
  const { errors, isSubmitting } = form.formState;

  function close(next: boolean) {
    if (!next) {
      form.reset({ provider: catalog[0]?.key ?? 'hunter', apiKey: '' });
      setIntent(idempotencyKey());
    }
    onOpenChange(next);
  }

  const submit = form.handleSubmit(async (values) => {
    try {
      const connection = await api(cache.base, ProviderConnectionSchema, {
        method: 'POST',
        body: values,
        headers: { 'Idempotency-Key': intent },
      });
      cache.upsert(connection);
      toast.success(
        `${entry?.name ?? 'Provider'} connected. The key was tested and stored encrypted.`,
      );
      close(false);
    } catch (error) {
      // A new attempt after a failure is a new intent (the key or provider changed).
      setIntent(idempotencyKey());
      applyApiError(error, form.setError, ['provider', 'apiKey']);
    }
  });

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Add a data provider</DialogTitle>
          <DialogDescription>
            We test the key with the provider, then store it encrypted. Only its last 4 characters
            are ever shown again.
          </DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          aria-label="Add data provider"
          onSubmit={submit}
        >
          <Field label="Provider" error={errors.provider?.message}>
            {(p) => (
              <Select
                value={provider}
                onValueChange={(v) =>
                  form.setValue('provider', v as AddForm['provider'], { shouldValidate: true })
                }
              >
                <SelectTrigger
                  id={p.id}
                  className="min-h-11 sm:min-h-9"
                  aria-invalid={p['aria-invalid']}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {catalog.map((c) => (
                    <SelectItem key={c.key} value={c.key}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          {entry && <p className="text-sm text-muted-foreground">{entry.description}</p>}
          <Field
            label={entry?.keyLabel ?? 'API key'}
            error={errors.apiKey?.message}
            hint="Paste the key from your provider account."
          >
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
          {entry && (
            <a
              href={entry.docsUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center gap-1 text-sm text-primary underline-offset-4 hover:underline sm:min-h-6"
            >
              Where to find your {entry.name} key <ExternalLink className="size-3.5" aria-hidden />
            </a>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 sm:min-h-9"
              onClick={() => close(false)}
            >
              Cancel
            </Button>
            <SubmitButton
              className="min-h-11 sm:min-h-9"
              pending={isSubmitting}
              pendingLabel="Testing key…"
            >
              Test and connect
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
