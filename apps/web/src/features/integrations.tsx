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
  ConnectionTestResultSchema,
  type DataSourceInfo,
  type Integrations,
  IntegrationsSchema,
  type ProviderCatalogEntry,
  type ProviderConnection,
  ProviderConnectionSchema,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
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
import { Input } from '@lga/ui/components/input';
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
  CalendarDays,
  Database,
  ExternalLink,
  KeyRound,
  MoreHorizontal,
  Plug,
  Plus,
  RefreshCw,
  Star,
  Trash2,
} from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { PageHeader, StatusBadge } from '@/components/data';
import { applyApiError, Field, FormMessage, SubmitButton } from '@/components/forms';
import { ReauthDialog } from '@/components/reauth-dialog';
import { ComingSoon, ConfirmDialog } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatRelative, humanize } from '@/lib/format';
import { PHASE } from '@/lib/navigation';
import { type MailboxInitialData, MailboxSections } from './mailboxes';
import { useDataSource, useInvalidateDataSource } from '@/features/data-source';
import { useCan, useWorkspace } from '@/lib/workspace-context';

// ------------------------------------------------------------------ layout

function Section({
  icon: Icon,
  title,
  description,
  action,
  children,
}: {
  icon: typeof Plug;
  title: string;
  description: string;
  action: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Card className="gap-4">
      <CardHeader className="flex flex-row items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-muted">
            <Icon className="size-4" aria-hidden />
          </span>
          <div className="space-y-1">
            <CardTitle className="text-base">{title}</CardTitle>
            <CardDescription>{description}</CardDescription>
          </div>
        </div>
        <div className="hidden sm:block">{action}</div>
      </CardHeader>
      <CardContent className="space-y-3">
        {children}
        {action && <div className="sm:hidden">{action}</div>}
      </CardContent>
    </Card>
  );
}

function Row({ title, subtitle, status }: { title: string; subtitle?: string; status: string }) {
  return (
    <li className="flex items-center justify-between gap-3 py-2.5">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium">{title}</p>
        {subtitle && (
          // Subtitles can hold relative times ("synced 6 days ago") that tick between the
          // server render and hydration; the browser's text wins without a warning.
          <p className="truncate text-xs text-muted-foreground" suppressHydrationWarning>
            {subtitle}
          </p>
        )}
      </div>
      <StatusBadge status={status} />
    </li>
  );
}

// ------------------------------------------------------------------ page

export function IntegrationsView({
  data: initial,
  mailboxData,
  dataSource,
}: {
  data: Integrations;
  mailboxData: MailboxInitialData;
  dataSource?: DataSourceInfo;
}) {
  const { membership } = useWorkspace();
  const base = `/workspaces/${membership.workspace.id}`;
  const { data } = useQuery({
    queryKey: ['ws', membership.workspace.id, 'integrations'],
    queryFn: () => api(`${base}/integrations`, IntegrationsSchema),
    initialData: initial,
  });

  return (
    <div className="space-y-6">
      <PageHeader
        title="Channels"
        description="Where outreach is sent from and what powers it: mailboxes, sending domains, data providers and calendars. Credentials are encrypted and never shown."
      />
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <MailboxSections initial={mailboxData} Section={Section} />
        <DataProviders providers={data.providers} catalog={data.catalog} dataSource={dataSource} />
        <Section
          icon={CalendarDays}
          title="Calendars and booking"
          description="Detect booked meetings automatically."
          action={<ComingSoon phase={PHASE.meetings} label="Connect calendar" size="sm" />}
        >
          {data.calendars.length === 0 ? (
            <p className="text-sm text-muted-foreground">No calendar connected.</p>
          ) : (
            <ul className="divide-y">
              {data.calendars.map((c) => (
                <Row
                  key={c.id}
                  title={humanize(c.provider)}
                  subtitle={c.bookingUrl ?? undefined}
                  status={c.status}
                />
              ))}
            </ul>
          )}
        </Section>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ data providers

/** Keeps the cached Channels data in step after a mutation. */
function useProviderCache() {
  const { membership } = useWorkspace();
  const queryClient = useQueryClient();
  const key = ['ws', membership.workspace.id, 'integrations'];
  const invalidateSource = useInvalidateDataSource();
  return {
    base: `/workspaces/${membership.workspace.id}/integrations`,
    upsert(connection: ProviderConnection) {
      void invalidateSource();
      queryClient.setQueryData<Integrations>(key, (old) =>
        old
          ? {
              ...old,
              providers: old.providers.some((p) => p.id === connection.id)
                ? old.providers.map((p) => (p.id === connection.id ? connection : p))
                : [...old.providers, connection],
            }
          : old,
      );
    },
    async reload() {
      await Promise.all([invalidateSource(), queryClient.invalidateQueries({ queryKey: key })]);
    },
    remove(id: string) {
      void invalidateSource();
      queryClient.setQueryData<Integrations>(key, (old) =>
        old ? { ...old, providers: old.providers.filter((p) => p.id !== id) } : old,
      );
      // Revoking the default makes the next-oldest key the default.
      void queryClient.invalidateQueries({ queryKey: key });
    },
  };
}

function nameOf(provider: string, catalog: ProviderCatalogEntry[]): string {
  return catalog.find((c) => c.key === provider)?.name ?? humanize(provider);
}

export function DataProviders({
  providers,
  catalog,
  dataSource: initialSource,
}: {
  providers: ProviderConnection[];
  catalog: ProviderCatalogEntry[];
  dataSource?: DataSourceInfo | undefined;
}) {
  const canManage = useCan('integrations.manage');
  const { data: source } = useDataSource(initialSource);
  const [adding, setAdding] = useState(false);
  const [replacing, setReplacing] = useState<ProviderConnection | null>(null);
  const [revoking, setRevoking] = useState<ProviderConnection | null>(null);
  const connected = new Set(providers.map((p) => p.provider));
  const addable = catalog.filter((c) => !connected.has(c.key));
  // The default only matters once there is a choice.
  const choosing = providers.filter((p) => p.category === 'DATA').length > 1;

  const action = !canManage ? null : catalog.length === 0 ? (
    <ComingSoon
      phase={PHASE.integrations}
      label="Add provider"
      size="sm"
      reason="No data provider can be connected in this environment yet."
    />
  ) : addable.length > 0 ? (
    <Button size="sm" className="min-h-11 sm:min-h-8" onClick={() => setAdding(true)}>
      <Plus className="size-4" aria-hidden /> Add provider
    </Button>
  ) : null;

  return (
    <Section
      icon={Database}
      title="Data providers"
      description="Optional. Connect your own Hunter or Apollo key for discovery and email finding and your provider bills you directly, with no credits used here."
      action={action}
    >
      {/* The source, not the list: a connection outside the catalog is not a usable key. */}
      {source?.source === 'PLATFORM' && (
        <div className="space-y-1 text-sm" role="status">
          <p className="font-medium">Using our {source.providerName} account</p>
          <p className="text-muted-foreground">
            Discovery and Find email use 1 credit per contact found. Enrich company uses 1 credit
            when it fills in details. Nothing found costs nothing.
          </p>
        </div>
      )}
      {providers.length === 0 && source?.source !== 'PLATFORM' && (
        <p className="text-sm text-muted-foreground">
          No provider connected. Connect a key to discover leads, or import a CSV.
        </p>
      )}
      {providers.length > 0 && (
        <ul className="divide-y" aria-label="Connected data providers">
          {providers.map((p) => (
            <ProviderRow
              key={p.id}
              connection={p}
              name={nameOf(p.provider, catalog)}
              canManage={canManage && catalog.some((c) => c.key === p.provider)}
              showDefault={choosing}
              onReplace={() => setReplacing(p)}
              onRevoke={() => setRevoking(p)}
            />
          ))}
        </ul>
      )}
      {choosing && (
        <p className="text-xs text-muted-foreground">
          Discovery, Find email and Enrich company use the default key.
        </p>
      )}
      {!canManage && (
        <p className="text-xs text-muted-foreground">
          Only Owners and Admins can connect, replace or revoke provider keys.
        </p>
      )}
      {canManage && (
        <>
          <AddProviderDialog
            // A fresh form when the providers left to add change (the first one is preselected).
            key={addable.map((c) => c.key).join()}
            open={adding}
            onOpenChange={setAdding}
            catalog={addable.length > 0 ? addable : catalog}
          />
          <ReplaceKeyDialog
            connection={replacing}
            name={replacing ? nameOf(replacing.provider, catalog) : ''}
            onClose={() => setReplacing(null)}
          />
          <RevokeDialog
            connection={revoking}
            name={revoking ? nameOf(revoking.provider, catalog) : ''}
            onClose={() => setRevoking(null)}
          />
        </>
      )}
    </Section>
  );
}

function ProviderRow({
  connection: p,
  name,
  canManage,
  showDefault,
  onReplace,
  onRevoke,
}: {
  connection: ProviderConnection;
  name: string;
  canManage: boolean;
  showDefault: boolean;
  onReplace: () => void;
  onRevoke: () => void;
}) {
  const cache = useProviderCache();
  const [testing, setTesting] = useState(false);
  const [defaulting, setDefaulting] = useState(false);
  const details = [
    humanize(p.category),
    p.secretHint ? `key •••• ${p.secretHint}` : null,
    p.lastTestedAt ? `tested ${formatRelative(p.lastTestedAt)}` : null,
    p.lastUsedAt ? `used ${formatRelative(p.lastUsedAt)}` : null,
  ].filter(Boolean);

  async function test() {
    setTesting(true);
    try {
      const result = await api(`${cache.base}/${p.id}/test`, ConnectionTestResultSchema, {
        method: 'POST',
      });
      cache.upsert(result.connection);
      if (result.ok) toast.success(result.message);
      else toast.error(result.message);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setTesting(false);
    }
  }

  async function makeDefault() {
    setDefaulting(true);
    try {
      await api(`${cache.base}/${p.id}/default`, ProviderConnectionSchema, { method: 'POST' });
      // Every row's flag changes, so reload the list rather than patching one row.
      await cache.reload();
      toast.success(`${name} is now the default data provider.`);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setDefaulting(false);
    }
  }

  return (
    <li className="py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="flex min-w-0 items-center gap-2 text-sm font-medium">
            <span className="truncate">{name}</span>
            {showDefault && p.isDefault && (
              <Badge variant="secondary" className="shrink-0">
                Default
              </Badge>
            )}
          </p>
          {/* Relative times can cross a minute between server and browser render. */}
          <p className="text-xs break-words text-muted-foreground" suppressHydrationWarning>
            {details.join(' · ')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <StatusBadge
            status={testing ? 'PENDING' : p.status}
            label={testing ? 'Testing…' : undefined}
          />
          {canManage && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-11 sm:size-9"
                  aria-label={`Actions for ${name}`}
                  disabled={testing || defaulting}
                >
                  <MoreHorizontal className="size-4" aria-hidden />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {showDefault && !p.isDefault && (
                  <DropdownMenuItem
                    className="min-h-11 sm:min-h-8"
                    onSelect={() => void makeDefault()}
                  >
                    <Star className="size-4" aria-hidden /> Make default
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem className="min-h-11 sm:min-h-8" onSelect={() => void test()}>
                  <RefreshCw className="size-4" aria-hidden /> Test connection
                </DropdownMenuItem>
                <DropdownMenuItem className="min-h-11 sm:min-h-8" onSelect={onReplace}>
                  <KeyRound className="size-4" aria-hidden /> Replace key
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  className="min-h-11 text-destructive focus:text-destructive sm:min-h-8"
                  onSelect={onRevoke}
                >
                  <Trash2 className="size-4" aria-hidden /> Revoke
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>
      {p.status === 'ERROR' && (
        <div
          role="alert"
          className="mt-2 flex flex-col gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm sm:flex-row sm:items-center sm:justify-between"
        >
          <p className="flex items-start gap-2">
            <AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
            <span>
              <span className="font-medium">{name} rejected the key.</span>{' '}
              <span className="text-muted-foreground">
                {p.lastErrorMessage ?? 'Check the key in your provider account.'}
              </span>
            </span>
          </p>
          {canManage && (
            <Button
              size="sm"
              variant="outline"
              className="min-h-11 shrink-0 sm:min-h-8"
              onClick={onReplace}
            >
              Replace key
            </Button>
          )}
        </div>
      )}
    </li>
  );
}

// ------------------------------------------------------------------ dialogs

const AddFormSchema = z.object({ provider: ByokProviderKeySchema, apiKey: ApiKeyInputSchema });
type AddForm = z.infer<typeof AddFormSchema>;

function AddProviderDialog({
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
              className="inline-flex min-h-11 items-center gap-1 text-sm text-primary underline-offset-4 hover:underline sm:min-h-0"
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

const ReplaceFormSchema = z.object({ apiKey: ApiKeyInputSchema });
type ReplaceForm = z.infer<typeof ReplaceFormSchema>;

function ReplaceKeyDialog({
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

function RevokeDialog({
  connection,
  name,
  onClose,
}: {
  connection: ProviderConnection | null;
  name: string;
  onClose: () => void;
}) {
  const cache = useProviderCache();
  const [pending, setPending] = useState(false);

  async function revoke() {
    if (!connection) return;
    setPending(true);
    try {
      await api(`${cache.base}/${connection.id}/revoke`, null, { method: 'POST' });
      cache.remove(connection.id);
      toast.success(`${name} key revoked and deleted.`);
      onClose();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setPending(false);
    }
  }

  return (
    <ConfirmDialog
      open={connection !== null}
      onOpenChange={(open) => !open && onClose()}
      title={`Revoke ${name} key?`}
      consequence={`The stored key is deleted and cannot be recovered. Discovery and email finding with ${name} stop until you connect a key again. Your ${name} account itself is not changed.`}
      confirmLabel="Revoke key"
      onConfirm={() => void revoke()}
      pending={pending}
    />
  );
}
