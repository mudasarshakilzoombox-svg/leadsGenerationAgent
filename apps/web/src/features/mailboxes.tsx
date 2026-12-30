'use client';

// Mailboxes and sending domains on the Channels page (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054).
// Passwords are write-only: sent once, never shown again. Microsoft 365 and Gmail connect through
// the provider's consent page (a full-page redirect to the API). Members manage their own
// mailboxes, Owners and Admins all of them; Read-only members see everything and change nothing.

import { zodResolver } from '@hookform/resolvers/zod';
import {
  type ConnectSmtpImapRequest,
  ConnectSmtpImapRequestSchema,
  DNS_HOST_KEYS,
  DNS_HOSTS,
  DNS_RECORD_KINDS,
  type DnsHostKey,
  type DnsRecordKind,
  type DnsRecordResult,
  dnsFix,
  INBOX_STATUS_LABELS,
  MAILBOX_ERROR_MESSAGES,
  MAILBOX_LIMITS,
  MAILBOX_OAUTH_RESULT_MESSAGES,
  MAILBOX_PRESET_KEYS,
  MAILBOX_PRESETS,
  MAILBOX_STATUS_REASON_TEXT,
  type Mailbox,
  type MailboxList,
  MailboxListSchema,
  type MailboxOAuthProvider,
  type MailboxOAuthProviders,
  MailboxOAuthResultSchema,
  type MailboxPresetKey,
  MailboxSchema,
  MailboxTestResultSchema,
  type SendingDomain,
  type SendingDomainList,
  SendingDomainListSchema,
  SendingDomainSchema,
} from '@lga/contracts';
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@lga/ui/components/dropdown-menu';
import { Input, Textarea } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  Globe,
  KeyRound,
  Loader2,
  Mail,
  MoreHorizontal,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
} from 'lucide-react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useId, useRef, useState } from 'react';
import {
  type FieldValues,
  type Path,
  useForm,
  type UseFormSetError,
  useWatch,
} from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { StatusBadge } from '@/components/data';
import { Field, FormMessage, SubmitButton } from '@/components/forms';
import { ConfirmDialog, ErrorPanel, LimitReachedPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatRelative } from '@/lib/format';
import { useCan, useWorkspace } from '@/lib/workspace-context';

const TOUCH = 'min-h-11 sm:min-h-9';

export interface MailboxInitialData {
  mailboxes: MailboxList;
  domains: SendingDomainList;
  oauth: MailboxOAuthProviders;
}

const OAUTH_PATH: Record<'MICROSOFT' | 'GOOGLE', MailboxOAuthProvider> = {
  MICROSOFT: 'microsoft',
  GOOGLE: 'google',
};

/** Provider consent through the API (full-page navigation; ADR-0054). */
function oauthStartHref(base: string, provider: MailboxOAuthProvider, mailboxId?: string): string {
  const qs = mailboxId ? `?${new URLSearchParams({ mailboxId }).toString()}` : '';
  return `/api/v1${base}/mailboxes/oauth/${provider}/start${qs}`;
}

/** The reason an inbox sync failed, in words (ADR-0063). */
function syncErrorText(code: string): string {
  if (code === 'PROCESSING_FAILED') return 'a new message could not be processed.';
  return (MAILBOX_ERROR_MESSAGES as Record<string, string>)[code] ?? 'the inbox could not be read.';
}

function providerLabel(m: Mailbox): string {
  if (m.provider === 'MICROSOFT') return 'Microsoft 365';
  if (m.provider === 'GOOGLE') return 'Gmail (Google sign-in)';
  return m.preset ? MAILBOX_PRESETS[m.preset].label : 'SMTP/IMAP';
}

/** The `?mailbox=` result the provider callback redirected with: one toast, then cleared. */
function useOAuthResultToast() {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const shown = useRef(false);
  const raw = params.get('mailbox');
  useEffect(() => {
    if (!raw || shown.current) return;
    shown.current = true;
    const parsed = MailboxOAuthResultSchema.safeParse(raw);
    if (parsed.success) {
      const message = MAILBOX_OAUTH_RESULT_MESSAGES[parsed.data];
      if (parsed.data === 'connected' || parsed.data === 'reconnected') toast.success(message);
      else toast.error(message);
    }
    const next = new URLSearchParams(params.toString());
    next.delete('mailbox');
    const qs = next.toString();
    router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
  }, [raw, params, pathname, router]);
}

// ------------------------------------------------------------------ data

function useMailboxData(initial: MailboxInitialData) {
  const { membership } = useWorkspace();
  const base = `/workspaces/${membership.workspace.id}`;
  const mailboxKey = ['ws', membership.workspace.id, 'mailboxes'];
  const domainKey = ['ws', membership.workspace.id, 'sending-domains'];
  const queryClient = useQueryClient();
  const mailboxes = useQuery({
    queryKey: mailboxKey,
    queryFn: () => api(`${base}/mailboxes`, MailboxListSchema),
    initialData: initial.mailboxes,
  });
  const domains = useQuery({
    queryKey: domainKey,
    queryFn: () => api(`${base}/sending-domains`, SendingDomainListSchema),
    initialData: initial.domains,
  });
  return {
    base,
    mailboxes,
    domains,
    oauth: initial.oauth,
    upsertMailbox(mailbox: Mailbox) {
      queryClient.setQueryData<MailboxList>(mailboxKey, (old) =>
        old
          ? {
              ...old,
              items: old.items.some((m) => m.id === mailbox.id)
                ? old.items.map((m) => (m.id === mailbox.id ? mailbox : m))
                : [...old.items, mailbox],
            }
          : old,
      );
    },
    upsertDomain(domain: SendingDomain) {
      queryClient.setQueryData<SendingDomainList>(domainKey, (old) =>
        old ? { items: old.items.map((d) => (d.id === domain.id ? domain : d)) } : old,
      );
    },
    refresh() {
      void queryClient.invalidateQueries({ queryKey: mailboxKey });
      void queryClient.invalidateQueries({ queryKey: domainKey });
    },
  };
}

type MailboxData = ReturnType<typeof useMailboxData>;

/** Field errors from the API (`/smtp/host`) onto nested form fields (`smtp.host`). */
function applyFieldErrors<T extends FieldValues>(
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

// ------------------------------------------------------------------ sections

export function MailboxSections({
  initial,
  Section,
}: {
  initial: MailboxInitialData;
  Section: SectionComponent;
}) {
  const data = useMailboxData(initial);
  useOAuthResultToast();
  return (
    <>
      <MailboxesSection data={data} Section={Section} />
      <SendingDomainsSection data={data} Section={Section} />
    </>
  );
}

export type SectionComponent = (props: {
  icon: typeof Plus;
  title: string;
  description: string;
  action: React.ReactNode;
  children: React.ReactNode;
}) => React.ReactNode;

function MailboxesSection({ data, Section }: { data: MailboxData; Section: SectionComponent }) {
  const canConnect = useCan('mailboxes.connect_own');
  const [connecting, setConnecting] = useState(false);
  const [settings, setSettings] = useState<Mailbox | null>(null);
  const [reconnecting, setReconnecting] = useState<Mailbox | null>(null);
  const [disconnecting, setDisconnecting] = useState<Mailbox | null>(null);
  const list = data.mailboxes.data;
  const atLimit = list.usage.used >= list.usage.limit;

  return (
    <Section
      icon={Mail}
      title="Mailboxes"
      description="Outreach is sent only from mailboxes you connect."
      action={
        canConnect ? (
          <Button size="sm" className="min-h-11 sm:min-h-8" onClick={() => setConnecting(true)}>
            <Plus className="size-4" aria-hidden /> Connect mailbox
          </Button>
        ) : null
      }
    >
      {data.mailboxes.isError ? (
        <ErrorPanel
          title="Mailboxes could not be loaded"
          requestId={
            data.mailboxes.error instanceof ApiError ? data.mailboxes.error.requestId : undefined
          }
          onRetry={() => void data.mailboxes.refetch()}
        />
      ) : list.items.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          No mailbox connected yet. Connect the mailbox you send from; it is tested before it is
          saved.
        </p>
      ) : (
        <ul className="divide-y" aria-label="Connected mailboxes">
          {list.items.map((m) => (
            <MailboxRow
              key={m.id}
              mailbox={m}
              data={data}
              onSettings={() => setSettings(m)}
              onReconnect={() => setReconnecting(m)}
              onDisconnect={() => setDisconnecting(m)}
            />
          ))}
        </ul>
      )}
      <p className="text-xs text-muted-foreground">
        {list.usage.used} of {list.usage.limit} mailboxes on your plan.
        {!canConnect && ' Your role can view mailboxes but not connect or change them.'}
      </p>
      {canConnect && (
        <>
          <ConnectMailboxDialog
            open={connecting}
            onOpenChange={setConnecting}
            data={data}
            atLimit={atLimit}
            usage={list.usage}
          />
          <SettingsDialog mailbox={settings} data={data} onClose={() => setSettings(null)} />
          <ReconnectDialog
            mailbox={reconnecting}
            data={data}
            onClose={() => setReconnecting(null)}
          />
          <DisconnectDialog
            mailbox={disconnecting}
            data={data}
            onClose={() => setDisconnecting(null)}
          />
        </>
      )}
    </Section>
  );
}

function statusLabel(m: Mailbox): string {
  return INBOX_STATUS_LABELS[m.status];
}

function MailboxRow({
  mailbox: m,
  data,
  onSettings,
  onReconnect,
  onDisconnect,
}: {
  mailbox: Mailbox;
  data: MailboxData;
  onSettings: () => void;
  onReconnect: () => void;
  onDisconnect: () => void;
}) {
  const [busy, setBusy] = useState<null | 'test' | 'pause' | 'resume'>(null);
  const bounce = m.health.bounceRate7d;
  const oauth = m.provider === 'MICROSOFT' || m.provider === 'GOOGLE';
  const details = [
    providerLabel(m),
    m.displayName,
    `${m.sentToday}/${m.effectiveDailyLimit} today${m.rampingUp ? ` (warming up to ${m.dailyLimit})` : ''}`,
    bounce === null ? null : `${(bounce * 100).toFixed(1)}% bounces (7 days)`,
    m.health.checkedAt ? `checked ${formatRelative(m.health.checkedAt)}` : null,
    m.lastSyncedAt ? `synced ${formatRelative(m.lastSyncedAt)}` : null,
    m.owner?.name ? `owner ${m.owner.name}` : null,
  ].filter(Boolean);

  async function run(kind: 'test' | 'pause' | 'resume') {
    setBusy(kind);
    try {
      if (kind === 'test') {
        const result = await api(`${data.base}/mailboxes/${m.id}/test`, MailboxTestResultSchema, {
          method: 'POST',
        });
        data.upsertMailbox(result.mailbox);
        if (result.ok) {
          toast.success(
            oauth
              ? `${m.emailAddress}: sign-in and inbox access work.`
              : `${m.emailAddress}: SMTP and IMAP login work.`,
          );
        } else toast.error(result.failure?.message ?? 'The connection test failed.');
      } else {
        const updated = await api(`${data.base}/mailboxes/${m.id}/${kind}`, MailboxSchema, {
          method: 'POST',
        });
        data.upsertMailbox(updated);
        toast.success(kind === 'pause' ? 'Mailbox paused.' : 'Mailbox resumed.');
      }
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setBusy(null);
    }
  }

  return (
    <li className="py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{m.emailAddress}</p>
          <p className="text-xs break-words text-muted-foreground" suppressHydrationWarning>
            {details.join(' · ')}
          </p>
          {m.syncErrorCode && (
            <p role="status" className="mt-1 text-xs break-words text-warning-text">
              Inbox sync failed: {syncErrorText(m.syncErrorCode)} We retry automatically
              {m.lastSyncedAt ? `; last synced ${formatRelative(m.lastSyncedAt)}` : ''}.
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <StatusBadge
            status={busy === 'test' ? 'PENDING' : m.status}
            label={busy === 'test' ? 'Testing…' : statusLabel(m)}
          />
          {m.canManage && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-11 sm:size-9"
                  aria-label={`Actions for ${m.emailAddress}`}
                  disabled={busy !== null}
                >
                  {busy ? (
                    <Loader2 className="size-4 animate-spin" aria-hidden />
                  ) : (
                    <MoreHorizontal className="size-4" aria-hidden />
                  )}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem className="min-h-11 sm:min-h-8" onSelect={() => void run('test')}>
                  <RefreshCw className="size-4" aria-hidden /> Test connection
                </DropdownMenuItem>
                <DropdownMenuItem className="min-h-11 sm:min-h-8" onSelect={onSettings}>
                  <Settings2 className="size-4" aria-hidden /> Sending settings
                </DropdownMenuItem>
                {m.provider === 'SMTP_IMAP' ? (
                  <DropdownMenuItem className="min-h-11 sm:min-h-8" onSelect={onReconnect}>
                    <KeyRound className="size-4" aria-hidden /> Reconnect
                  </DropdownMenuItem>
                ) : (
                  <DropdownMenuItem className="min-h-11 sm:min-h-8" asChild>
                    <a href={oauthStartHref(data.base, OAUTH_PATH[m.provider], m.id)}>
                      <KeyRound className="size-4" aria-hidden /> Reconnect
                    </a>
                  </DropdownMenuItem>
                )}
                {m.status === 'PAUSED' ? (
                  <DropdownMenuItem
                    className="min-h-11 sm:min-h-8"
                    onSelect={() => void run('resume')}
                  >
                    <Play className="size-4" aria-hidden /> Resume
                  </DropdownMenuItem>
                ) : m.status !== 'DISCONNECTED' ? (
                  <DropdownMenuItem
                    className="min-h-11 sm:min-h-8"
                    onSelect={() => void run('pause')}
                  >
                    <Pause className="size-4" aria-hidden /> Pause
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="min-h-11 text-destructive focus:text-destructive sm:min-h-8"
                  onSelect={onDisconnect}
                >
                  <Trash2 className="size-4" aria-hidden /> Disconnect
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
      {m.status !== 'CONNECTED' && m.statusReason && (
        <div
          role={m.status === 'PAUSED' && m.statusReason === 'MANUAL' ? 'status' : 'alert'}
          className="mt-2 flex flex-col gap-2 rounded-md border border-warning/40 bg-warning/5 p-3 text-sm sm:flex-row sm:items-center sm:justify-between"
        >
          <p className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden />
            <span>{MAILBOX_STATUS_REASON_TEXT[m.statusReason]}</span>
          </p>
          {m.canManage &&
            m.status === 'DISCONNECTED' &&
            (m.provider === 'SMTP_IMAP' ? (
              <Button
                size="sm"
                variant="outline"
                className="min-h-11 shrink-0 sm:min-h-8"
                onClick={onReconnect}
              >
                Reconnect
              </Button>
            ) : (
              <Button size="sm" variant="outline" className="min-h-11 shrink-0 sm:min-h-8" asChild>
                <a href={oauthStartHref(data.base, OAUTH_PATH[m.provider], m.id)}>
                  Reconnect with {m.provider === 'MICROSOFT' ? 'Microsoft' : 'Google'}
                </a>
              </Button>
            ))}
        </div>
      )}
    </li>
  );
}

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

function ConnectMailboxDialog({
  open,
  onOpenChange,
  data,
  atLimit,
  usage,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  data: MailboxData;
  atLimit: boolean;
  usage: { used: number; limit: number };
}) {
  const { membership } = useWorkspace();
  const [preset, setPreset] = useState<MailboxPresetKey | null>(null);
  const [limitHit, setLimitHit] = useState<{ used: number; limit: number } | null>(null);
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
      if (error instanceof ApiError && error.code === 'QUOTA_EXCEEDED') {
        const limit = error.extensions.limit as { used: number; limit: number } | undefined;
        setLimitHit(limit ?? usage);
        return;
      }
      applyFieldErrors(error, form.setError, CONNECT_FIELDS);
    }
  });

  const p = preset ? MAILBOX_PRESETS[preset] : null;
  const limit = limitHit ?? (atLimit ? usage : null);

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
          <LimitReachedPanel
            label="Mailbox"
            used={limit.used}
            limit={limit.limit}
            isOwner={membership.roleKey === 'OWNER'}
            upgradeHref={`/${membership.workspace.slug}/billing#plans`}
          />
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
                <summary className="cursor-pointer font-medium">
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
                    className="mt-2 inline-flex min-h-11 items-center gap-1 text-primary underline-offset-4 hover:underline sm:min-h-0"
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

function ServerFields({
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

function SettingsDialog({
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

// ------------------------------------------------------------------ reconnect and disconnect

const ReconnectFormSchema = z.object({
  username: z.string().trim().min(1, 'Enter the username.'),
  password: z.string().min(1, 'Enter the password.'),
});
type ReconnectForm = z.infer<typeof ReconnectFormSchema>;

function ReconnectDialog({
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

function OAuthProviderButton({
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

function DisconnectDialog({
  mailbox,
  data,
  onClose,
}: {
  mailbox: Mailbox | null;
  data: MailboxData;
  onClose: () => void;
}) {
  const [pending, setPending] = useState(false);
  async function disconnect() {
    if (!mailbox) return;
    setPending(true);
    try {
      await api(`${data.base}/mailboxes/${mailbox.id}`, null, { method: 'DELETE' });
      data.refresh();
      toast.success(
        mailbox.provider === 'SMTP_IMAP'
          ? `${mailbox.emailAddress} disconnected. Its password was deleted.`
          : `${mailbox.emailAddress} disconnected. Its sign-in was deleted.`,
      );
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  }
  return (
    <ConfirmDialog
      open={mailbox !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`Disconnect ${mailbox?.emailAddress ?? 'mailbox'}?`}
      consequence={
        mailbox?.provider === 'MICROSOFT'
          ? 'The saved Microsoft sign-in is deleted and nothing more is sent from this mailbox. Your mailbox is not changed. To remove this app from your Microsoft account too, open My Apps at myapps.microsoft.com (work) or account.microsoft.com (personal).'
          : mailbox?.provider === 'GOOGLE'
            ? 'The saved Google sign-in is deleted and access is revoked at Google. Nothing more is sent from this mailbox, and your mailbox is not changed.'
            : 'The saved password is deleted and nothing more is sent from this mailbox. Your mailbox itself is not changed. You can connect it again later.'
      }
      confirmLabel="Disconnect"
      onConfirm={() => void disconnect()}
      pending={pending}
    />
  );
}

// ------------------------------------------------------------------ sending domains

const RECORD_LABEL: Record<DnsRecordKind, string> = {
  SPF: 'SPF',
  DKIM: 'DKIM',
  DMARC: 'DMARC',
  MX: 'MX',
};
const STATUS_WORD: Record<string, string> = {
  PASS: 'Pass',
  FAIL: 'Fail',
  MISSING: 'Missing',
  UNKNOWN: 'Not checked',
};

function recordOf(
  d: SendingDomain,
  kind: DnsRecordKind,
): { status: string; result: DnsRecordResult | null } {
  const status =
    kind === 'SPF'
      ? d.spfStatus
      : kind === 'DKIM'
        ? d.dkimStatus
        : kind === 'DMARC'
          ? d.dmarcStatus
          : d.mxStatus;
  const result = d.details
    ? kind === 'SPF'
      ? d.details.spf
      : kind === 'DKIM'
        ? d.details.dkim
        : kind === 'DMARC'
          ? d.details.dmarc
          : d.details.mx
    : null;
  return { status, result };
}

function SendingDomainsSection({
  data,
  Section,
}: {
  data: MailboxData;
  Section: SectionComponent;
}) {
  const domains = data.domains.data.items;
  return (
    <Section
      icon={Globe}
      title="Sending domains"
      description="SPF, DKIM and DMARC tell receivers your emails are genuine. Campaigns need all three."
      action={null}
    >
      {data.domains.isError ? (
        <ErrorPanel
          title="Sending domains could not be loaded"
          requestId={
            data.domains.error instanceof ApiError ? data.domains.error.requestId : undefined
          }
          onRetry={() => void data.domains.refetch()}
        />
      ) : domains.length === 0 ? (
        <p className="text-sm text-muted-foreground">Domains appear when you connect a mailbox.</p>
      ) : (
        <ul className="space-y-3" aria-label="Sending domains">
          {domains.map((d) => (
            <DomainCard key={d.id} domain={d} data={data} />
          ))}
        </ul>
      )}
    </Section>
  );
}

function DomainCard({ domain: d, data }: { domain: SendingDomain; data: MailboxData }) {
  const canManage = useCan('sending_domains.manage');
  const [checking, setChecking] = useState(false);
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState<DnsHostKey>('other');
  const failing = DNS_RECORD_KINDS.filter((k) => recordOf(d, k).status !== 'PASS');

  async function recheck() {
    setChecking(true);
    try {
      const updated = await api(`${data.base}/sending-domains/${d.id}/check`, SendingDomainSchema, {
        method: 'POST',
      });
      data.upsertDomain(updated);
      toast.success(updated.readyToSend ? `${d.domain} is ready to send.` : `${d.domain} checked.`);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setChecking(false);
    }
  }

  const preset = d.details?.preset ? MAILBOX_PRESETS[d.details.preset] : null;
  const fixContext = {
    domain: d.domain,
    spfInclude: preset?.spfInclude ?? null,
    existingSpf: d.details?.spf.found.length === 1 ? d.details.spf.found[0]! : null,
    dkimSelector: preset?.dkimSelectors[0] ?? null,
    providerLabel: preset && preset.key !== 'generic' ? preset.label : null,
  };

  return (
    <li className="rounded-md border p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-sm font-medium">{d.domain}</p>
          <p className="text-xs text-muted-foreground" suppressHydrationWarning>
            {d.managedBy
              ? `Managed by ${d.managedBy}`
              : d.readyToSend
                ? 'Ready to send'
                : 'Not ready: fix the records below'}
            {' · '}
            {d.lastCheckedAt ? `checked ${formatRelative(d.lastCheckedAt)}` : 'not checked yet'}
          </p>
        </div>
        {d.canCheck && (
          <Button
            size="sm"
            variant="outline"
            className="min-h-11 sm:min-h-8"
            onClick={() => void recheck()}
            disabled={checking}
          >
            {checking ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <RefreshCw className="size-4" aria-hidden />
            )}
            {checking ? 'Checking DNS…' : 'Re-check'}
          </Button>
        )}
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {DNS_RECORD_KINDS.map((k) => {
          const { status } = recordOf(d, k);
          return (
            <StatusBadge
              key={k}
              status={status}
              label={`${RECORD_LABEL[k]} ${(STATUS_WORD[status] ?? status).toLowerCase()}`}
            />
          );
        })}
      </div>
      {!d.managedBy && d.details && (
        <div className="mt-3">
          <Button
            variant="ghost"
            size="sm"
            className="min-h-11 -ml-2 sm:min-h-8"
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
          >
            <ChevronDown
              className={`size-4 transition-transform ${open ? 'rotate-180' : ''}`}
              aria-hidden
            />
            {failing.length > 0 ? `How to fix (${failing.length})` : 'Details'}
          </Button>
          {open && (
            <div className="mt-2 space-y-3">
              {DNS_RECORD_KINDS.map((k) => {
                const { status, result } = recordOf(d, k);
                if (!result) return null;
                return (
                  <div key={k} className="space-y-1 text-sm">
                    <p className="font-medium">
                      {RECORD_LABEL[k]}: {STATUS_WORD[status] ?? status}
                    </p>
                    {[...result.problems, ...result.advisories].map((pr) => (
                      <p key={pr.code} className="text-muted-foreground">
                        {pr.text}
                      </p>
                    ))}
                  </div>
                );
              })}
              {failing.length > 0 && (
                <div className="space-y-3 rounded-md bg-muted/40 p-3">
                  <Field label="Where is your DNS hosted?">
                    {(fp) => (
                      <Select value={host} onValueChange={(v) => setHost(v as DnsHostKey)}>
                        <SelectTrigger id={fp.id} className={`${TOUCH} sm:w-64`}>
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {DNS_HOST_KEYS.map((h) => (
                            <SelectItem key={h} value={h}>
                              {DNS_HOSTS[h].label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    )}
                  </Field>
                  {failing.map((kind) => {
                    const fix = dnsFix(kind, host, fixContext);
                    return (
                      <div key={kind} className="space-y-2 text-sm">
                        <p className="font-medium">
                          Fix {RECORD_LABEL[kind]}: {fix.summary}
                        </p>
                        {fix.record && (
                          <dl className="grid gap-1 rounded-md border bg-background p-2 text-xs sm:grid-cols-[5rem_1fr]">
                            <dt className="text-muted-foreground">Type</dt>
                            <dd>{fix.record.type}</dd>
                            <dt className="text-muted-foreground">Name</dt>
                            <dd className="flex items-center gap-1 break-all">
                              {fix.record.name}
                              <CopyButton value={fix.record.name} label={`${kind} record name`} />
                            </dd>
                            {fix.record.value && (
                              <>
                                <dt className="text-muted-foreground">Value</dt>
                                <dd className="flex items-center gap-1 break-all font-mono">
                                  {fix.record.value}
                                  <CopyButton
                                    value={fix.record.value}
                                    label={`${kind} record value`}
                                  />
                                </dd>
                              </>
                            )}
                          </dl>
                        )}
                        <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
                          {fix.steps.map((s) => (
                            <li key={s} className="break-words">
                              {s}
                            </li>
                          ))}
                        </ol>
                      </div>
                    );
                  })}
                </div>
              )}
              {canManage && <SelectorsEditor domain={d} data={data} />}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className="size-11 shrink-0 sm:size-7"
      aria-label={`Copy ${label}`}
      onClick={() => {
        void navigator.clipboard.writeText(value).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        });
      }}
    >
      {copied ? (
        <Check className="size-3.5" aria-hidden />
      ) : (
        <Copy className="size-3.5" aria-hidden />
      )}
    </Button>
  );
}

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

function SelectorsEditor({ domain, data }: { domain: SendingDomain; data: MailboxData }) {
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
