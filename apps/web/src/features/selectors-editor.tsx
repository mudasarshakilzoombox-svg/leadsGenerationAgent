'use client';

// Mailboxes and sending domains on the Channels page (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054).
// Passwords are write-only: sent once, never shown again. Microsoft 365 and Gmail connect through
// the provider's consent page (a full-page redirect to the API). Members manage their own
// mailboxes, Owners and Admins all of them; Read-only members see everything and change nothing.

import { zodResolver } from '@hookform/resolvers/zod';
import { type SendingDomain, SendingDomainSchema } from '@lga/contracts';
import { Input } from '@lga/ui/components/input';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { Field, SubmitButton } from '@/components/forms';
import { api } from '@/lib/api/client';
import { MailboxData, TOUCH } from './mailbox-data';
import { applyFieldErrors } from './mailbox-form';

const SelectorsFormSchema = z.object({
  selectors: z
    .string()
    .max(700)
    .refine(
      (v) =>
        v
          .split(/[\s,]+/)
          .filter(Boolean)
          .every((s) => /^[a-z0-9]([a-z0-9-_]{0,61}[a-z0-9])?$/i.test(s)),
      'Use letters, digits, - and _ only, separated by commas.',
    ),
});

export function SelectorsEditor({ domain, data }: { domain: SendingDomain; data: MailboxData }) {
  const form = useForm<z.infer<typeof SelectorsFormSchema>>({
    resolver: zodResolver(SelectorsFormSchema),
    defaultValues: { selectors: domain.dkimSelectors.join(', ') },
  });
  const { errors, isSubmitting } = form.formState;
  const submit = form.handleSubmit(async ({ selectors }) => {
    try {
      const updated = await api(`${data.base}/sending-domains/${domain.id}`, SendingDomainSchema, {
        method: 'PATCH',
        body: { dkimSelectors: selectors.split(/[\s,]+/).filter(Boolean) },
      });
      data.upsertDomain(updated);
      toast.success('DKIM selectors saved and checked.');
    } catch (error) {
      applyFieldErrors(error, form.setError, ['selectors']);
    }
  });
  return (
    <form
      method="post"
      noValidate
      className="space-y-2"
      aria-label="DKIM selectors"
      onSubmit={submit}
    >
      <Field
        label="Extra DKIM selectors"
        error={errors.selectors?.message}
        hint="If your provider uses a selector we do not check, add it here (comma separated)."
      >
        {(fp) => <Input {...fp} className={TOUCH} {...form.register('selectors')} />}
      </Field>
      <SubmitButton
        size="sm"
        variant="outline"
        className="min-h-11 sm:min-h-8"
        pending={isSubmitting}
        pendingLabel="Checking DNS…"
      >
        Save and re-check
      </SubmitButton>
    </form>
  );
}
