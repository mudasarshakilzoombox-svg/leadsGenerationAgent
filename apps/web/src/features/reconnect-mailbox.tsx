'use client';

// Mailboxes and sending domains on the Channels page (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054).
// Passwords are write-only: sent once, never shown again. Microsoft 365 and Gmail connect through
// the provider's consent page (a full-page redirect to the API). Members manage their own
// mailboxes, Owners and Admins all of them; Read-only members see everything and change nothing.

import { zodResolver } from '@hookform/resolvers/zod';
import { type Mailbox, MailboxSchema } from '@lga/contracts';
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
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { Field, SubmitButton } from '@/components/forms';
import { api } from '@/lib/api/client';
import { MailboxData, TOUCH } from './mailbox-data';
import { applyFieldErrors } from './mailbox-form';

// ------------------------------------------------------------------ reconnect and disconnect

const ReconnectFormSchema = z.object({
  username: z.string().trim().min(1, 'Enter the username.'),
  password: z.string().min(1, 'Enter the password.'),
});
type ReconnectForm = z.infer<typeof ReconnectFormSchema>;

export function ReconnectDialog({
  mailbox,
  data,
  onClose,
}: {
  mailbox: Mailbox | null;
  data: MailboxData;
  onClose: () => void;
}) {
  const form = useForm<ReconnectForm>({
    resolver: zodResolver(ReconnectFormSchema),
    values: { username: mailbox?.username ?? '', password: '' },
  });
  const { errors, isSubmitting } = form.formState;

  function close() {
    form.reset({ username: '', password: '' });
    onClose();
  }

  const submit = form.handleSubmit(async (values) => {
    if (!mailbox) return;
    try {
      const updated = await api(`${data.base}/mailboxes/${mailbox.id}/credentials`, MailboxSchema, {
        method: 'PUT',
        body: values,
      });
      data.upsertMailbox(updated);
      toast.success(`${mailbox.emailAddress} reconnected.`);
      close();
    } catch (error) {
      applyFieldErrors(error, form.setError, ['username', 'password']);
    }
  });

  return (
    <Dialog open={mailbox !== null} onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Reconnect {mailbox?.emailAddress}</DialogTitle>
          <DialogDescription>
            The new password is tested first. If the test fails, nothing changes.
          </DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          aria-label="Reconnect mailbox"
          onSubmit={submit}
        >
          <Field label="Username" error={errors.username?.message}>
            {(fp) => (
              <Input
                {...fp}
                autoComplete="username"
                className={TOUCH}
                {...form.register('username')}
              />
            )}
          </Field>
          <Field label="Password or app password" error={errors.password?.message}>
            {(fp) => (
              <Input
                {...fp}
                type="password"
                autoComplete="off"
                spellCheck={false}
                className={TOUCH}
                {...form.register('password')}
              />
            )}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" className={TOUCH} onClick={close}>
              Cancel
            </Button>
            <SubmitButton
              className={TOUCH}
              pending={isSubmitting}
              pendingLabel="Testing connection…"
            >
              Test and reconnect
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
