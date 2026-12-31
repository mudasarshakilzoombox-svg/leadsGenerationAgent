'use client';

// Mailboxes and sending domains on the Channels page (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054).
// Passwords are write-only: sent once, never shown again. Microsoft 365 and Gmail connect through
// the provider's consent page (a full-page redirect to the API). Members manage their own
// mailboxes, Owners and Admins all of them; Read-only members see everything and change nothing.

import { zodResolver } from '@hookform/resolvers/zod';
import { MAILBOX_LIMITS, type Mailbox, MailboxSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Checkbox } from '@lga/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Input, Textarea } from '@lga/ui/components/input';
import { AlertTriangle } from 'lucide-react';
import { useId } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { Field, SubmitButton } from '@/components/forms';
import { api } from '@/lib/api/client';
import { MailboxData, TOUCH } from './mailbox-data';
import { applyFieldErrors } from './mailbox-form';

// ------------------------------------------------------------------ settings

const SettingsFormSchema = z.object({
  dailyLimit: z
    .number({ error: 'Enter a whole number.' })
    .int('Enter a whole number.')
    .min(1, 'The daily limit is at least 1.')
    .max(MAILBOX_LIMITS.hardMaxDaily, `The daily limit is at most ${MAILBOX_LIMITS.hardMaxDaily}.`),
  minIntervalSeconds: z
    .number({ error: 'Enter a whole number of seconds.' })
    .int('Enter a whole number of seconds.')
    .min(
      MAILBOX_LIMITS.minIntervalSeconds,
      `At least ${MAILBOX_LIMITS.minIntervalSeconds} seconds.`,
    )
    .max(MAILBOX_LIMITS.maxIntervalSeconds, 'Keep the gap under one hour.'),
  displayName: z.string().max(100, 'Keep the name under 100 characters.'),
  signatureText: z.string().max(2000, 'Keep the signature under 2,000 characters.'),
  acknowledgeHighLimit: z.boolean(),
});
type SettingsForm = z.infer<typeof SettingsFormSchema>;

export function SettingsDialog({
  mailbox,
  data,
  onClose,
}: {
  mailbox: Mailbox | null;
  data: MailboxData;
  onClose: () => void;
}) {
  return (
    <Dialog open={mailbox !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        {mailbox && (
          <SettingsForm key={mailbox.id} mailbox={mailbox} data={data} onClose={onClose} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function SettingsForm({
  mailbox,
  data,
  onClose,
}: {
  mailbox: Mailbox;
  data: MailboxData;
  onClose: () => void;
}) {
  const ackId = useId();
  const form = useForm<SettingsForm>({
    resolver: zodResolver(SettingsFormSchema),
    defaultValues: {
      dailyLimit: mailbox.dailyLimit,
      minIntervalSeconds: mailbox.minIntervalSeconds,
      displayName: mailbox.displayName ?? '',
      signatureText: mailbox.signatureText ?? '',
      acknowledgeHighLimit: false,
    },
  });
  const { errors, isSubmitting } = form.formState;
  const dailyLimit = useWatch({ control: form.control, name: 'dailyLimit' });
  const ack = useWatch({ control: form.control, name: 'acknowledgeHighLimit' });
  const needsAck =
    Number.isFinite(dailyLimit) &&
    dailyLimit > MAILBOX_LIMITS.softMaxDaily &&
    dailyLimit !== mailbox.dailyLimit;

  const submit = form.handleSubmit(async (values) => {
    try {
      const updated = await api(`${data.base}/mailboxes/${mailbox.id}`, MailboxSchema, {
        method: 'PATCH',
        body: {
          dailyLimit: values.dailyLimit,
          minIntervalSeconds: values.minIntervalSeconds,
          displayName: values.displayName.trim() || null,
          signatureText: values.signatureText.trim() || null,
          ...(needsAck ? { acknowledgeHighLimit: values.acknowledgeHighLimit } : {}),
        },
      });
      data.upsertMailbox(updated);
      toast.success('Sending settings saved.');
      onClose();
    } catch (error) {
      applyFieldErrors(error, form.setError, [
        'dailyLimit',
        'minIntervalSeconds',
        'displayName',
        'signatureText',
      ]);
    }
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>Sending settings</DialogTitle>
        <DialogDescription>{mailbox.emailAddress}</DialogDescription>
      </DialogHeader>
      <form
        method="post"
        noValidate
        className="space-y-4"
        aria-label="Sending settings"
        onSubmit={submit}
      >
        <Field
          label="Daily limit"
          error={errors.dailyLimit?.message}
          hint={
            mailbox.rampingUp
              ? `Warming up: ${mailbox.effectiveDailyLimit} today, rising by ${MAILBOX_LIMITS.rampIncrement} a day up to this limit.`
              : `Default ${MAILBOX_LIMITS.defaultDaily}, at most ${MAILBOX_LIMITS.hardMaxDaily}.`
          }
        >
          {(fp) => (
            <Input
              {...fp}
              inputMode="numeric"
              className={TOUCH}
              {...form.register('dailyLimit', { valueAsNumber: true })}
            />
          )}
        </Field>
        {needsAck && (
          <div
            role="alert"
            className="space-y-2 rounded-md border border-warning/40 bg-warning/5 p-3 text-sm"
          >
            <p className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
              More than {MAILBOX_LIMITS.softMaxDaily} cold emails a day from one mailbox often lands
              in spam and can get the mailbox blocked. Add another mailbox instead if you can.
            </p>
            <label htmlFor={ackId} className="flex min-h-11 items-center gap-2">
              <Checkbox
                id={ackId}
                checked={ack}
                onChange={(e) => form.setValue('acknowledgeHighLimit', e.target.checked)}
              />
              I understand the risk and want this limit
            </label>
          </div>
        )}
        <Field
          label="Minimum gap between sends (seconds)"
          error={errors.minIntervalSeconds?.message}
          hint="Each gap is randomized up to 2.5 times this value."
        >
          {(fp) => (
            <Input
              {...fp}
              inputMode="numeric"
              className={TOUCH}
              {...form.register('minIntervalSeconds', { valueAsNumber: true })}
            />
          )}
        </Field>
        <Field label="Sender name" error={errors.displayName?.message}>
          {(fp) => <Input {...fp} className={TOUCH} {...form.register('displayName')} />}
        </Field>
        <Field label="Signature" error={errors.signatureText?.message}>
          {(fp) => <Textarea {...fp} rows={4} {...form.register('signatureText')} />}
        </Field>
        <DialogFooter>
          <Button type="button" variant="outline" className={TOUCH} onClick={onClose}>
            Cancel
          </Button>
          <SubmitButton className={TOUCH} pending={isSubmitting} disabled={needsAck && !ack}>
            Save
          </SubmitButton>
        </DialogFooter>
      </form>
    </>
  );
}
