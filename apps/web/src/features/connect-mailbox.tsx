'use client';

// Mailboxes and sending domains on the Channels page (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054).
// Passwords are write-only: sent once, never shown again. Microsoft 365 and Gmail connect through
// the provider's consent page (a full-page redirect to the API). Members manage their own
// mailboxes, Owners and Admins all of them; Read-only members see everything and change nothing.

import { zodResolver } from '@hookform/resolvers/zod';
import {
  type ConnectSmtpImapRequest,
  ConnectSmtpImapRequestSchema,
  MAILBOX_LIMITS,
  MAILBOX_PRESET_KEYS,
  MAILBOX_PRESETS,
  type MailboxPresetKey,
  MailboxSchema,
  type LimitInfo,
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
import { ArrowLeft, ExternalLink } from 'lucide-react';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { Field, FormMessage, SubmitButton } from '@/components/forms';
import { limitOfError, LimitReachedPanel } from '@/components/limits';
import { api } from '@/lib/api/client';
import { MailboxData, TOUCH } from './mailbox-data';
import { applyFieldErrors, OAuthProviderButton, ServerFields } from './mailbox-form';

// ------------------------------------------------------------------ connect

const CONNECT_FIELDS = [
  'emailAddress',
  'displayName',
  'username',
  'password',
  'smtp.host',
  'smtp.port',
  'smtp.security',
  'imap.host',
  'imap.port',
  'imap.security',
] as const;

function defaultsFor(preset: MailboxPresetKey, keep?: Partial<ConnectSmtpImapRequest>) {
  const p = MAILBOX_PRESETS[preset];
  return {
    preset,
    emailAddress: keep?.emailAddress ?? '',
    displayName: keep?.displayName ?? '',
    username: keep?.username ?? '',
    password: '',
    smtp: { ...p.smtp },
    imap: { ...p.imap },
  };
}

export function ConnectMailboxDialog({
  open,
  onOpenChange,
  data,
  reached,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: MailboxData;
  /** The plan's mailboxes are all in use. */
  reached: LimitInfo | null;
}) {
  const [preset, setPreset] = useState<MailboxPresetKey | null>(null);
  const [limitHit, setLimitHit] = useState<LimitInfo | null>(null);
  const form = useForm<ConnectSmtpImapRequest>({
    resolver: zodResolver(ConnectSmtpImapRequestSchema),
    defaultValues: defaultsFor('generic'),
    mode: 'onBlur',
  });
  const { errors, isSubmitting } = form.formState;
  const values = useWatch({ control: form.control });

  function close(next: boolean) {
    if (!next) {
      setPreset(null);
      setLimitHit(null);
      form.reset(defaultsFor('generic'));
    }
    onOpenChange(next);
  }

  function choose(key: MailboxPresetKey) {
    setPreset(key);
    form.reset(defaultsFor(key, form.getValues()));
  }

  const submit = form.handleSubmit(async (body) => {
    try {
      const mailbox = await api(`${data.base}/mailboxes`, MailboxSchema, {
        method: 'POST',
        body,
      });
      data.upsertMailbox(mailbox);
      data.refresh();
      toast.success(`${mailbox.emailAddress} connected. Checking its domain's DNS records now.`);
      close(false);
    } catch (error) {
      const limit = limitOfError(error);
      if (limit) return setLimitHit(limit);
      applyFieldErrors(error, form.setError, CONNECT_FIELDS);
    }
  });

  const p = preset ? MAILBOX_PRESETS[preset] : null;
  const limit = limitHit ?? reached;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Connect a mailbox</DialogTitle>
          <DialogDescription>
            We test the connection before saving it. Sign-ins and passwords are stored encrypted and
            never shown again.
          </DialogDescription>
        </DialogHeader>
        {limit ? (
          <LimitReachedPanel limit={limit} onManagePage />
        ) : !p ? (
          <div className="space-y-4">
            <p className="text-sm font-medium">Sign in with your provider</p>
            <ul className="grid gap-2 sm:grid-cols-2" aria-label="Sign-in providers">
              {data.oauth.items.map((o) => (
                <li key={o.provider}>
                  <OAuthProviderButton
                    option={o}
                    base={data.base}
                    onUseAppPassword={() => choose('gmail')}
                  />
                </li>
              ))}
            </ul>
            <p className="text-sm font-medium">Email and password (SMTP/IMAP)</p>
            <ul className="grid gap-2 sm:grid-cols-2" aria-label="Mail providers">
              {MAILBOX_PRESET_KEYS.map((key) => (
                <li key={key}>
                  <button
                    type="button"
                    onClick={() => choose(key)}
                    className="flex min-h-11 w-full flex-col items-start rounded-md border p-3 text-left hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    <span className="text-sm font-medium">{MAILBOX_PRESETS[key].label}</span>
                    <span className="text-xs text-muted-foreground">
                      {MAILBOX_PRESETS[key].description}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <form
            method="post"
            noValidate
            className="space-y-4"
            aria-label="Connect mailbox"
            onSubmit={submit}
          >
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="min-h-11 -ml-2 sm:min-h-8"
              onClick={() => setPreset(null)}
            >
              <ArrowLeft className="size-4" aria-hidden /> {p.label}
            </Button>
            {p.notice && <FormMessage tone="info">{p.notice}</FormMessage>}
            {p.appPasswordRequired || p.helpSteps.length > 0 ? (
              <details className="rounded-md border p-3 text-sm" open={p.appPasswordRequired}>
                <summary className="min-h-11 cursor-pointer content-center font-medium sm:min-h-6">
                  {p.appPasswordRequired
                    ? 'You need an app password'
                    : 'Where to find the settings'}
                </summary>
                <ol className="mt-2 list-decimal space-y-1 pl-5 text-muted-foreground">
                  {p.helpSteps.map((s) => (
                    <li key={s}>{s}</li>
                  ))}
                </ol>
                {p.helpUrl && (
                  <a
                    href={p.helpUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="mt-2 inline-flex min-h-11 items-center gap-1 text-primary underline-offset-4 hover:underline sm:min-h-6"
                  >
                    Open {p.label} settings <ExternalLink className="size-3.5" aria-hidden />
                  </a>
                )}
              </details>
            ) : null}
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Email address" error={errors.emailAddress?.message}>
                {(fp) => (
                  <Input
                    {...fp}
                    type="email"
                    autoComplete="email"
                    className={TOUCH}
                    {...form.register('emailAddress', {
                      onBlur: (e: React.FocusEvent<HTMLInputElement>) => {
                        if (!form.getValues('username')) form.setValue('username', e.target.value);
                      },
                    })}
                  />
                )}
              </Field>
              <Field label="Sender name (optional)" error={errors.displayName?.message}>
                {(fp) => <Input {...fp} className={TOUCH} {...form.register('displayName')} />}
              </Field>
              <Field
                label="Username"
                error={errors.username?.message}
                hint="Usually the full email address."
              >
                {(fp) => (
                  <Input
                    {...fp}
                    autoComplete="username"
                    className={TOUCH}
                    {...form.register('username')}
                  />
                )}
              </Field>
              <Field
                label={p.appPasswordRequired ? 'App password' : 'Password'}
                error={errors.password?.message}
              >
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
            </div>
            <ServerFields form={form} server="smtp" title="Outgoing mail (SMTP)" />
            <ServerFields form={form} server="imap" title="Incoming mail (IMAP)" />
            <p className="text-xs text-muted-foreground">
              Connections always use TLS with a verified certificate. Sending starts at{' '}
              {MAILBOX_LIMITS.rampStart} emails a day and warms up by {MAILBOX_LIMITS.rampIncrement}{' '}
              a day.
            </p>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                className={TOUCH}
                onClick={() => close(false)}
              >
                Cancel
              </Button>
              <SubmitButton
                className={TOUCH}
                pending={isSubmitting}
                pendingLabel="Testing connection…"
                disabled={!values.password}
              >
                Test and connect
              </SubmitButton>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
