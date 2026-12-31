'use client';

// Mailboxes and sending domains on the Channels page (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054).
// Passwords are write-only: sent once, never shown again. Microsoft 365 and Gmail connect through
// the provider's consent page (a full-page redirect to the API). Members manage their own
// mailboxes, Owners and Admins all of them; Read-only members see everything and change nothing.

import { type ConnectSmtpImapRequest, type MailboxOAuthProviders } from '@lga/contracts';
import { Input } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import {
  type FieldValues,
  type Path,
  useForm,
  type UseFormSetError,
  useWatch,
} from 'react-hook-form';
import { toast } from 'sonner';
import { Field } from '@/components/forms';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { TOUCH, oauthStartHref } from './mailbox-data';

/** Field errors from the API (`/smtp/host`) onto nested form fields (`smtp.host`). */
export function applyFieldErrors<T extends FieldValues>(
  error: unknown,
  setError: UseFormSetError<T>,
  fields: readonly string[],
): boolean {
  let applied = false;
  if (error instanceof ApiError) {
    for (const fe of error.fieldErrors) {
      const name = fe.pointer.replace(/^\//, '').replaceAll('/', '.');
      if (fields.includes(name)) {
        setError(name as Path<T>, { type: 'server', message: fe.message });
        applied = true;
      }
    }
  }
  if (!applied) toast.error(errorMessage(error));
  return applied;
}

export function ServerFields({
  form,
  server,
  title,
}: {
  form: ReturnType<typeof useForm<ConnectSmtpImapRequest>>;
  server: 'smtp' | 'imap';
  title: string;
}) {
  const errors = form.formState.errors[server];
  const security = useWatch({ control: form.control, name: `${server}.security` });
  return (
    <fieldset className="space-y-3 rounded-md border p-3">
      <legend className="px-1 text-sm font-medium">{title}</legend>
      <div className="grid gap-3 sm:grid-cols-[1fr_6rem_8rem]">
        <Field label="Server" error={errors?.host?.message}>
          {(fp) => (
            <Input
              {...fp}
              placeholder={server === 'smtp' ? 'smtp.example.com' : 'imap.example.com'}
              className={TOUCH}
              {...form.register(`${server}.host`)}
            />
          )}
        </Field>
        <Field label="Port" error={errors?.port?.message}>
          {(fp) => (
            <Input
              {...fp}
              inputMode="numeric"
              className={TOUCH}
              {...form.register(`${server}.port`, { valueAsNumber: true })}
            />
          )}
        </Field>
        <Field label="Security" error={errors?.security?.message}>
          {(fp) => (
            <Select
              value={security}
              onValueChange={(v) =>
                form.setValue(`${server}.security`, v as 'TLS' | 'STARTTLS', {
                  shouldValidate: true,
                })
              }
            >
              <SelectTrigger id={fp.id} className={TOUCH} aria-invalid={fp['aria-invalid']}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="TLS">SSL/TLS</SelectItem>
                <SelectItem value="STARTTLS">STARTTLS</SelectItem>
              </SelectContent>
            </Select>
          )}
        </Field>
      </div>
    </fieldset>
  );
}

export function OAuthProviderButton({
  option: o,
  base,
  onUseAppPassword,
}: {
  option: MailboxOAuthProviders['items'][number];
  base: string;
  onUseAppPassword: () => void;
}) {
  const name = o.provider === 'microsoft' ? 'Microsoft' : 'Google';
  const box =
    'flex min-h-11 w-full flex-col items-start rounded-md border p-3 text-left focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none';
  if (!o.enabled) {
    return (
      <div className={`${box} opacity-60`} aria-disabled="true">
        <span className="text-sm font-medium">{o.label}</span>
        <span className="text-xs text-muted-foreground">
          {name} sign-in is not set up on this server yet.
        </span>
      </div>
    );
  }
  if (!o.allowed) {
    // MBX-03 AC1: users outside Google's test-user list get the app-password path.
    return (
      <button type="button" onClick={onUseAppPassword} className={`${box} hover:bg-muted`}>
        <span className="text-sm font-medium">{o.label}</span>
        <span className="text-xs text-muted-foreground">
          Google sign-in is limited to test users for now. Continue with an app password.
        </span>
      </button>
    );
  }
  return (
    <a href={oauthStartHref(base, o.provider)} className={`${box} hover:bg-muted`}>
      <span className="text-sm font-medium">Sign in with {name}</span>
      <span className="text-xs text-muted-foreground">
        {o.label}. You approve sending and reading mail on {name}’s page.
        {o.notice ? ` ${o.notice}` : ''}
      </span>
    </a>
  );
}
