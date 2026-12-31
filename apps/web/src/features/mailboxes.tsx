'use client';

// Mailboxes and sending domains on the Channels page (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054).
// Passwords are write-only: sent once, never shown again. Microsoft 365 and Gmail connect through
// the provider's consent page (a full-page redirect to the API). Members manage their own
// mailboxes, Owners and Admins all of them; Read-only members see everything and change nothing.

import dynamic from 'next/dynamic';
import { lazyDialog } from '@/components/lazy-dialog';
import {
  DNS_HOST_KEYS,
  DNS_HOSTS,
  DNS_RECORD_KINDS,
  type DnsHostKey,
  type DnsRecordKind,
  type DnsRecordResult,
  dnsFix,
  INBOX_STATUS_LABELS,
  MAILBOX_ERROR_MESSAGES,
  MAILBOX_OAUTH_RESULT_MESSAGES,
  MAILBOX_PRESETS,
  MAILBOX_STATUS_REASON_TEXT,
  type Mailbox,
  MailboxOAuthResultSchema,
  MailboxSchema,
  MailboxTestResultSchema,
  type SendingDomain,
  SendingDomainSchema,
  type LimitInfo,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@lga/ui/components/dropdown-menu';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Copy,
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
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { StatusBadge } from '@/components/data';
import { Field } from '@/components/forms';
import { ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatRelative } from '@/lib/format';
import { useCan } from '@/lib/workspace-context';
import {
  MailboxInitialData,
  useMailboxData,
  MailboxData,
  providerLabel,
  oauthStartHref,
  OAUTH_PATH,
  TOUCH,
} from './mailbox-data';

const SelectorsEditor = dynamic(() => import('./selectors-editor').then((m) => m.SelectorsEditor), {
  ssr: false,
});
const DisconnectDialog = lazyDialog(
  () => import('./disconnect-mailbox').then((m) => m.DisconnectDialog),
  (p) => p.mailbox !== null,
);
const ReconnectDialog = lazyDialog(
  () => import('./reconnect-mailbox').then((m) => m.ReconnectDialog),
  (p) => p.mailbox !== null,
);
const SettingsDialog = lazyDialog(
  () => import('./mailbox-settings').then((m) => m.SettingsDialog),
  (p) => p.mailbox !== null,
);
const ConnectMailboxDialog = lazyDialog(() =>
  import('./connect-mailbox').then((m) => m.ConnectMailboxDialog),
);

/** The reason an inbox sync failed, in words (ADR-0063). */
function syncErrorText(code: string): string {
  if (code === 'PROCESSING_FAILED') return 'a new message could not be processed.';
  return (MAILBOX_ERROR_MESSAGES as Record<string, string>)[code] ?? 'the inbox could not be read.';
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
  const { used, limit } = list.usage;
  const reached: LimitInfo | null =
    limit !== null && used >= limit ? { key: 'mailboxes', used, limit } : null;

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
        {limit === null ? `${used} mailboxes.` : `${used} of ${limit} mailboxes on your plan.`}
        {!canConnect && ' Your role can view mailboxes but not connect or change them.'}
      </p>
      {canConnect && (
        <>
          <ConnectMailboxDialog
            open={connecting}
            onOpenChange={setConnecting}
            data={data}
            reached={reached}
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
      <div className="flex flex-wrap items-start justify-between gap-3 sm:flex-nowrap">
        <div className="min-w-0 flex-[1_1_12rem]">
          <p className="truncate text-sm font-medium">{m.emailAddress}</p>
          <p className="text-xs break-words text-muted-foreground" suppressHydrationWarning>
            {details.join(' · ')}
          </p>
          {m.syncErrorCode && (
            <p
              role="status"
              className="mt-1 text-xs break-words text-warning-text"
              suppressHydrationWarning
            >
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
                  className="min-h-11 text-destructive-text focus:text-destructive-text sm:min-h-8"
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
