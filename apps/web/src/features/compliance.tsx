'use client';

import {
  ATTESTATION_TEXTS,
  type ComplianceAttestationKey,
  type CountryPolicy,
  type CountryPolicyRow,
  type CountryPolicyStatus,
  type CountryPolicyView,
  CountryPolicyViewSchema,
  CreateSuppressionResponseSchema,
  MANUAL_SUPPRESSION_REASONS,
  SUPPRESSION_IMPORT_MAX_BYTES,
  SUPPRESSION_REASONS,
  SuppressionDomainSchema,
  SuppressionEmailSchema,
  type SuppressionImportResult,
  SuppressionImportResultSchema,
  type SuppressionItem,
  SuppressionItemSchema,
  type SuppressionKind,
  type SuppressionReason,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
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
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@lga/ui/components/misc';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { cn } from '@lga/ui/lib/utils';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, FileLock2, Globe2, Loader2, Plus, ShieldCheck, Trash2, Upload } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { type FormEvent, useId, useMemo, useState } from 'react';
import { toast } from 'sonner';
import {
  type Column,
  DataTable,
  FilterPills,
  LoadMore,
  PageHeader,
  SearchInput,
} from '@/components/data';
import { Field, FormMessage, SubmitButton } from '@/components/forms';
import {
  ConfirmDialog,
  EmptyState,
  ErrorPanel,
  PermissionPanel,
  TableSkeleton,
} from '@/components/states';
import { api, idempotencyKey, uploadFile } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatDate } from '@/lib/format';
import { useWorkspaceList } from '@/lib/use-list';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { DataRequestsTab } from './dsar';
import { countryName } from './icps';

// ------------------------------------------------------------------ labels

export const SUPPRESSION_REASON_LABEL: Record<SuppressionReason, string> = {
  UNSUBSCRIBED: 'Unsubscribed',
  HARD_BOUNCE: 'Hard bounce',
  COMPLAINT: 'Spam complaint',
  MANUAL: 'Added by hand',
  EXISTING_CUSTOMER: 'Existing customer',
  COMPETITOR: 'Competitor',
  ERASURE_REQUEST: 'Erasure request',
  OBJECTION: 'Objection',
  INVALID_ADDRESS: 'Invalid address',
};

const SOURCE_LABEL: Record<string, string> = {
  manual: 'Added by hand',
  csv: 'CSV upload',
  email_verification: 'Email check',
  unsubscribe: 'Unsubscribe link',
  complaint: 'Spam complaint',
  bounce: 'Bounce',
  dsar: 'Data request',
};

export const COUNTRY_POLICY_LABEL: Record<CountryPolicy, string> = {
  ALLOW: 'Allowed',
  ALLOW_WITH_WARNING: 'Allowed after attestation',
  BLOCK_WITHOUT_CONSENT: 'Consent only',
};

const POLICY_HELP: Record<CountryPolicy, string> = {
  ALLOW: 'Contacts in this country can be emailed.',
  ALLOW_WITH_WARNING:
    'Contacts can be emailed once an Admin accepts the attestation for countries outside the launch markets.',
  BLOCK_WITHOUT_CONSENT: 'Only contacts who gave consent can be emailed.',
};

export const COUNTRY_STATUS_LABEL: Record<CountryPolicyStatus, string> = {
  ALLOWED: 'Allowed',
  NEEDS_ATTESTATION: 'Needs attestation',
  BLOCKED: 'Blocked: needs consent',
};

const STATUS_TONE: Record<CountryPolicyStatus, string> = {
  ALLOWED: 'border-transparent bg-success/12 text-success-text',
  NEEDS_ATTESTATION: 'border-transparent bg-warning/15 text-warning-text',
  BLOCKED: 'border-transparent bg-destructive/10 text-destructive-text',
};

/** Country policy status of a contact or country (CMP-02). */
export function CountryPolicyBadge({ status }: { status: CountryPolicyStatus }) {
  return (
    <Badge variant="outline" className={cn('font-medium', STATUS_TONE[status])}>
      {COUNTRY_STATUS_LABEL[status]}
    </Badge>
  );
}

/** The contact's address or domain is on the suppression list (CMP-01). */
export function SuppressedBadge() {
  return (
    <Badge
      variant="outline"
      className="gap-1 border-transparent bg-destructive/10 font-medium text-destructive-text"
    >
      <Ban className="size-3" aria-hidden />
      Suppressed
    </Badge>
  );
}

const displayCountry = (code: string) =>
  code === 'UNKNOWN' ? 'Unknown country' : countryName(code);

// ------------------------------------------------------------------ suppression list

function AddSuppressionDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: () => Promise<void>;
}) {
  const { base } = useWorkspace();
  const [kind, setKind] = useState<SuppressionKind>('EMAIL');
  const [value, setValue] = useState('');
  const [reason, setReason] = useState<(typeof MANUAL_SUPPRESSION_REASONS)[number]>('MANUAL');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const reset = () => {
    setValue('');
    setNote('');
    setError(null);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = (kind === 'EMAIL' ? SuppressionEmailSchema : SuppressionDomainSchema).safeParse(
      value,
    );
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check the value.');
      return;
    }
    setPending(true);
    try {
      const res = await api(`${base}/suppressions`, CreateSuppressionResponseSchema, {
        method: 'POST',
        body: {
          [kind === 'EMAIL' ? 'email' : 'domain']: parsed.data,
          reason,
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      });
      toast.success(
        res.alreadySuppressed
          ? `${parsed.data} was already suppressed`
          : `${parsed.data} is now suppressed`,
      );
      reset();
      onOpenChange(false);
      await onAdded();
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors.length > 0) {
        setError(err.fieldErrors[0]?.message ?? errorMessage(err));
      } else toast.error(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (onOpenChange(o), o || reset())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Suppress an address or domain</DialogTitle>
          <DialogDescription>
            Suppressed people are never added as contacts, charged for or emailed. A domain also
            covers its subdomains.
          </DialogDescription>
        </DialogHeader>
        <form method="post" onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
          <FilterPills<SuppressionKind>
            label="What to suppress"
            options={[
              { value: 'EMAIL', label: 'Email address' },
              { value: 'DOMAIN', label: 'Domain' },
            ]}
            value={kind}
            onChange={(v) => {
              if (v) setKind(v);
              setError(null);
            }}
          />
          <Field label={kind === 'EMAIL' ? 'Email address' : 'Domain'} error={error ?? undefined}>
            {(p) => (
              <Input
                {...p}
                type={kind === 'EMAIL' ? 'email' : 'text'}
                autoComplete="off"
                placeholder={kind === 'EMAIL' ? 'name@company.com' : 'company.com'}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  setError(null);
                }}
              />
            )}
          </Field>
          <Field label="Reason">
            {(p) => (
              <Select value={reason} onValueChange={(v) => setReason(v as typeof reason)}>
                <SelectTrigger id={p.id} aria-describedby={p['aria-describedby']}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MANUAL_SUPPRESSION_REASONS.map((r) => (
                    <SelectItem key={r} value={r}>
                      {SUPPRESSION_REASON_LABEL[r]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field label="Note (optional)" hint="Visible to Owners and Admins only.">
            {(p) => (
              <Textarea
                {...p}
                rows={2}
                maxLength={500}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            )}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={pending} pendingLabel="Adding…">
              Suppress
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function UploadDialog({
  open,
  onOpenChange,
  onUploaded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUploaded: () => Promise<void>;
}) {
  const { base } = useWorkspace();
  const fileId = useId();
  const [file, setFile] = useState<File | null>(null);
  const [reason, setReason] = useState<(typeof MANUAL_SUPPRESSION_REASONS)[number]>('MANUAL');
  const [pending, setPending] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SuppressionImportResult | null>(null);

  const reset = () => {
    setFile(null);
    setError(null);
    setResult(null);
    setProgress(0);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!file) {
      setError('Choose a CSV file to upload.');
      return;
    }
    if (file.size > SUPPRESSION_IMPORT_MAX_BYTES) {
      setError('The file is larger than 1 MB. Split it into smaller files.');
      return;
    }
    setPending(true);
    setError(null);
    try {
      const res = await uploadFile(
        `${base}/suppressions/import?reason=${reason}`,
        file,
        SuppressionImportResultSchema,
        { idempotencyKey: idempotencyKey(), onProgress: setProgress },
      );
      setResult(res);
      await onUploaded();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (onOpenChange(o), o || reset())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Upload a suppression list</DialogTitle>
          <DialogDescription>
            A CSV with one email address or domain per row, or columns named Email and Domain. Up to
            1 MB and 10,000 rows.
          </DialogDescription>
        </DialogHeader>
        {result ? (
          <div className="space-y-4">
            <FormMessage tone="success">
              {result.added.toLocaleString('en-US')} added ·{' '}
              {result.alreadySuppressed.toLocaleString('en-US')} already suppressed ·{' '}
              {result.invalid.toLocaleString('en-US')} not readable
            </FormMessage>
            {result.errors.length > 0 && (
              <div className="space-y-1 text-sm">
                <p className="font-medium">Rows that were skipped</p>
                <p className="text-muted-foreground">
                  Row {result.errors.map((e) => e.row).join(', ')}
                  {result.invalid > result.errors.length ? ' and more' : ''}: not an email address
                  or domain.
                </p>
              </div>
            )}
            <DialogFooter>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </DialogFooter>
          </div>
        ) : (
          <form method="post" onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
            <div className="space-y-2">
              <label htmlFor={fileId} className="text-sm font-medium">
                CSV file
              </label>
              <Input
                id={fileId}
                type="file"
                accept=".csv,text/csv"
                aria-invalid={error ? true : undefined}
                onChange={(e) => {
                  setFile(e.target.files?.[0] ?? null);
                  setError(null);
                }}
              />
            </div>
            <Field label="Reason for every row">
              {(p) => (
                <Select value={reason} onValueChange={(v) => setReason(v as typeof reason)}>
                  <SelectTrigger id={p.id} aria-describedby={p['aria-describedby']}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {MANUAL_SUPPRESSION_REASONS.map((r) => (
                      <SelectItem key={r} value={r}>
                        {SUPPRESSION_REASON_LABEL[r]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            {error && <FormMessage tone="error">{error}</FormMessage>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <SubmitButton
                pending={pending}
                pendingLabel={progress < 100 ? `Uploading… ${progress}%` : 'Processing…'}
              >
                Upload
              </SubmitButton>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

function RemoveButton({ item, onRemove }: { item: SuppressionItem; onRemove: () => void }) {
  const label = `Remove ${item.email ?? item.domain ?? 'entry'}`;
  if (item.protected) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            aria-disabled="true"
            aria-label={`${label} (not allowed)`}
            onClick={(e) => e.preventDefault()}
            className="size-11 cursor-not-allowed opacity-50 sm:size-9"
          >
            <Trash2 aria-hidden />
          </Button>
        </TooltipTrigger>
        <TooltipContent>
          Records an opt-out or a data request, so it stays on the list.
        </TooltipContent>
      </Tooltip>
    );
  }
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={label}
      onClick={onRemove}
      className="size-11 sm:size-9"
    >
      <Trash2 aria-hidden />
    </Button>
  );
}

function SuppressionsTab() {
  const { base, membership } = useWorkspace();
  const queryClient = useQueryClient();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<SuppressionKind | ''>('');
  const [reason, setReason] = useState<SuppressionReason | ''>('');
  const [adding, setAdding] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [removing, setRemoving] = useState<SuppressionItem | null>(null);
  const params = { q: q || undefined, kind: kind || undefined, reason: reason || undefined };
  const list = useWorkspaceList('suppressions', SuppressionItemSchema, params);
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ['ws', membership.workspace.id, 'suppressions'] });

  const remove = useMutation({
    mutationFn: (item: SuppressionItem) =>
      api(`${base}/suppressions/${item.id}`, null, { method: 'DELETE' }),
    onSuccess: async () => {
      toast.success('Removed from the suppression list');
      setRemoving(null);
      await refresh();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const columns: Column<SuppressionItem>[] = [
    {
      key: 'value',
      header: 'Address or domain',
      mobile: 'title',
      cell: (s) =>
        s.hashedOnly ? (
          <span className="text-muted-foreground italic">Hidden address (erased)</span>
        ) : (
          <span className="break-all">{s.email ?? s.domain}</span>
        ),
    },
    {
      key: 'kind',
      header: 'Type',
      priority: 2,
      cell: (s) => (s.kind === 'DOMAIN' ? 'Domain' : 'Email'),
    },
    {
      key: 'reason',
      header: 'Reason',
      mobile: 'meta',
      cell: (s) => (
        <Badge variant="outline" className="font-medium">
          {SUPPRESSION_REASON_LABEL[s.reason]}
        </Badge>
      ),
    },
    {
      key: 'source',
      header: 'Source',
      priority: 3,
      cell: (s) => (
        <span className="text-muted-foreground">
          {s.sourceType ? (SOURCE_LABEL[s.sourceType] ?? s.sourceType) : '—'}
          {s.note ? ` · ${s.note}` : ''}
        </span>
      ),
    },
    {
      key: 'added',
      header: 'Added',
      mobile: 'subtitle',
      cell: (s) => (
        <time dateTime={s.createdAt} suppressHydrationWarning className="text-muted-foreground">
          {formatDate(s.createdAt)}
        </time>
      ),
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      mobile: 'meta',
      cell: (s) => <RemoveButton item={s} onRemove={() => setRemoving(s)} />,
    },
  ];

  const filtered = Boolean(q || kind || reason);
  const actions = (
    <>
      <Button variant="outline" onClick={() => setUploading(true)} className="min-h-11 sm:min-h-9">
        <Upload aria-hidden /> Upload CSV
      </Button>
      <Button onClick={() => setAdding(true)} className="min-h-11 sm:min-h-9">
        <Plus aria-hidden /> Add
      </Button>
    </>
  );

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
          <SearchInput value={q} onChange={setQ} placeholder="Search addresses and domains" />
          <FilterPills<SuppressionKind>
            label="Type"
            options={[
              { value: '', label: 'All' },
              { value: 'EMAIL', label: 'Addresses' },
              { value: 'DOMAIN', label: 'Domains' },
            ]}
            value={kind}
            onChange={setKind}
          />
          <Select
            value={reason || 'ALL'}
            onValueChange={(v) => setReason(v === 'ALL' ? '' : (v as SuppressionReason))}
          >
            <SelectTrigger className="min-h-11 w-full sm:min-h-9 sm:w-48" aria-label="Reason">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ALL">All reasons</SelectItem>
              {SUPPRESSION_REASONS.map((r) => (
                <SelectItem key={r} value={r}>
                  {SUPPRESSION_REASON_LABEL[r]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-wrap gap-2">{actions}</div>
      </div>

      {list.isPending ? (
        <TableSkeleton rows={5} columns={5} />
      ) : list.isError ? (
        <ErrorPanel onRetry={() => void list.refetch()} />
      ) : list.rows.length === 0 ? (
        filtered ? (
          <EmptyState
            icon={Ban}
            title="No matching entries"
            description="Try another search or clear the filters."
            action={
              <Button
                variant="outline"
                onClick={() => {
                  setQ('');
                  setKind('');
                  setReason('');
                }}
              >
                Clear filters
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={Ban}
            title="No suppressed addresses or domains yet"
            description="Add customers, competitors or anyone who asked not to be contacted. Opt-outs and invalid addresses are added automatically."
            action={<Button onClick={() => setAdding(true)}>Add an entry</Button>}
            secondary={
              <Button variant="outline" onClick={() => setUploading(true)}>
                Upload CSV
              </Button>
            }
          />
        )
      ) : (
        <DataTable
          columns={columns}
          rows={list.rows}
          caption="Suppression list"
          footer={
            <LoadMore
              hasMore={list.hasNextPage}
              loading={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            />
          }
        />
      )}

      <AddSuppressionDialog open={adding} onOpenChange={setAdding} onAdded={refresh} />
      <UploadDialog open={uploading} onOpenChange={setUploading} onUploaded={refresh} />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => o || setRemoving(null)}
        title="Remove from the suppression list?"
        consequence={`${removing?.email ?? removing?.domain ?? 'This entry'} can be added as a contact and emailed again.`}
        confirmLabel="Remove"
        pending={remove.isPending}
        onConfirm={() => removing && remove.mutate(removing)}
      />
    </div>
  );
}

// ------------------------------------------------------------------ country policy

function useCountryPolicy() {
  const { base, membership } = useWorkspace();
  const queryClient = useQueryClient();
  const key = ['ws', membership.workspace.id, 'country-policy'];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/compliance/country-policy`, CountryPolicyViewSchema),
  });
  const update = (view: CountryPolicyView) => queryClient.setQueryData(key, view);
  return { query, update, base };
}

function AttestationCard({
  attestationKey,
  view,
  onChange,
}: {
  attestationKey: ComplianceAttestationKey;
  view: CountryPolicyView;
  onChange: (view: CountryPolicyView) => void;
}) {
  const { base } = useWorkspace();
  const text = ATTESTATION_TEXTS[attestationKey];
  const stamp = view.attestations[attestationKey];
  const checkboxId = useId();
  const [accepted, setAccepted] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const accept = useMutation({
    mutationFn: () =>
      api(
        `${base}/compliance/country-policy/attestations/${attestationKey}`,
        CountryPolicyViewSchema,
        {
          method: 'POST',
          body: { accepted: true, textVersion: text.version },
        },
      ),
    onSuccess: (next) => {
      toast.success('Attestation recorded');
      setAccepted(false);
      onChange(next);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const revoke = useMutation({
    mutationFn: () =>
      api(
        `${base}/compliance/country-policy/attestations/${attestationKey}`,
        CountryPolicyViewSchema,
        {
          method: 'DELETE',
        },
      ),
    onSuccess: (next) => {
      toast.success('Attestation withdrawn');
      setRevoking(false);
      onChange(next);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const active = stamp?.current === true;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
          {text.title}
          {active ? (
            <CountryPolicyBadge status="ALLOWED" />
          ) : (
            <CountryPolicyBadge status="NEEDS_ATTESTATION" />
          )}
        </CardTitle>
        <CardDescription>
          {active
            ? `Accepted by ${stamp.byName ?? 'a former member'} on ${formatDate(stamp.at)}.`
            : stamp
              ? 'The statement changed since it was accepted. Read it and accept it again.'
              : 'Not accepted yet.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="rounded-md border bg-muted/40 p-3 text-sm leading-relaxed">{text.text}</p>
        {active ? (
          <Button
            variant="outline"
            onClick={() => setRevoking(true)}
            className="min-h-11 sm:min-h-9"
          >
            Withdraw
          </Button>
        ) : (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <label htmlFor={checkboxId} className="flex min-h-11 items-center gap-2 text-sm">
              <Checkbox
                id={checkboxId}
                checked={accepted}
                onChange={(e) => setAccepted(e.target.checked)}
              />
              I have read this statement and accept it for the workspace
            </label>
            <Button
              onClick={() => accept.mutate()}
              disabled={!accepted || accept.isPending}
              className="min-h-11 sm:min-h-9"
            >
              {accept.isPending && <Loader2 className="animate-spin" aria-hidden />}
              Accept
            </Button>
          </div>
        )}
      </CardContent>
      <ConfirmDialog
        open={revoking}
        onOpenChange={setRevoking}
        title="Withdraw this attestation?"
        consequence="Contacts in the countries it covers cannot be enrolled or emailed until an Admin accepts it again."
        confirmLabel="Withdraw"
        pending={revoke.isPending}
        onConfirm={() => revoke.mutate()}
      />
    </Card>
  );
}

function ChangeCountryDialog({
  row,
  onOpenChange,
  onChange,
}: {
  row: CountryPolicyRow | null;
  onOpenChange: (open: boolean) => void;
  onChange: (view: CountryPolicyView) => void;
}) {
  const { base } = useWorkspace();
  const checkboxId = useId();
  const [policy, setPolicy] = useState<CountryPolicy | null>(null);
  const [accepted, setAccepted] = useState(false);
  const current = policy ?? row?.effectivePolicy ?? 'ALLOW';
  const isDefault = row !== null && current === row.defaultPolicy;
  const close = () => {
    setPolicy(null);
    setAccepted(false);
    onOpenChange(false);
  };
  const save = useMutation({
    mutationFn: () =>
      isDefault
        ? api(`${base}/compliance/country-policy/overrides/${row!.code}`, CountryPolicyViewSchema, {
            method: 'DELETE',
          })
        : api(`${base}/compliance/country-policy/overrides/${row!.code}`, CountryPolicyViewSchema, {
            method: 'PUT',
            body: {
              policy: current,
              attestation: {
                accepted: true,
                textVersion: ATTESTATION_TEXTS.COUNTRY_OVERRIDE.version,
              },
            },
          }),
    onSuccess: (next) => {
      toast.success(
        isDefault
          ? `${displayCountry(row!.code)} uses the default policy again`
          : `Policy for ${displayCountry(row!.code)} changed`,
      );
      onChange(next);
      close();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  return (
    <Dialog open={row !== null} onOpenChange={(o) => o || close()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Policy for {row ? displayCountry(row.code) : ''}</DialogTitle>
          <DialogDescription>
            Default: {row ? COUNTRY_POLICY_LABEL[row.defaultPolicy] : ''}. {row?.note ?? ''}
          </DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate();
          }}
        >
          <Field label="Policy" hint={POLICY_HELP[current]}>
            {(p) => (
              <Select value={current} onValueChange={(v) => setPolicy(v as CountryPolicy)}>
                <SelectTrigger id={p.id} aria-describedby={p['aria-describedby']}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(COUNTRY_POLICY_LABEL) as CountryPolicy[]).map((v) => (
                    <SelectItem key={v} value={v}>
                      {COUNTRY_POLICY_LABEL[v]}
                      {row && v === row.defaultPolicy ? ' (default)' : ''}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          {!isDefault && (
            <div className="space-y-2">
              <p className="rounded-md border bg-muted/40 p-3 text-sm leading-relaxed">
                {ATTESTATION_TEXTS.COUNTRY_OVERRIDE.text}
              </p>
              <label htmlFor={checkboxId} className="flex min-h-11 items-center gap-2 text-sm">
                <Checkbox
                  id={checkboxId}
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                />
                I accept this statement
              </label>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={close}>
              Cancel
            </Button>
            <SubmitButton
              pending={save.isPending}
              pendingLabel="Saving…"
              disabled={(!isDefault && !accepted) || (isDefault && row?.override === null)}
            >
              {isDefault && row?.override ? 'Reset to default' : 'Save'}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type CountryFilter = 'changed' | 'attention';

function CountryPolicyTab() {
  const { query, update } = useCountryPolicy();
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<CountryFilter | ''>('');
  const [changing, setChanging] = useState<CountryPolicyRow | null>(null);

  const rows = useMemo(() => {
    const all = query.data?.countries ?? [];
    const needle = search.trim().toLowerCase();
    return all
      .filter((r) => {
        if (filter === 'changed' && !r.override) return false;
        if (filter === 'attention' && r.status === 'ALLOWED') return false;
        if (!needle) return true;
        return (
          r.code.toLowerCase() === needle || displayCountry(r.code).toLowerCase().includes(needle)
        );
      })
      .sort((a, b) =>
        a.launchMarket !== b.launchMarket
          ? a.launchMarket
            ? -1
            : 1
          : a.code === 'UNKNOWN'
            ? 1
            : b.code === 'UNKNOWN'
              ? -1
              : displayCountry(a.code).localeCompare(displayCountry(b.code)),
      );
  }, [query.data, search, filter]);

  if (query.isPending) return <TableSkeleton rows={6} columns={4} />;
  if (query.isError) return <ErrorPanel onRetry={() => void query.refetch()} />;
  const view = query.data;

  const columns: Column<CountryPolicyRow & { id: string }>[] = [
    {
      key: 'country',
      header: 'Country',
      mobile: 'title',
      cell: (r) => (
        <span className="flex flex-wrap items-center gap-2">
          {displayCountry(r.code)}
          {r.launchMarket && <span className="text-xs text-muted-foreground">Launch market</span>}
        </span>
      ),
    },
    {
      key: 'policy',
      header: 'Policy',
      mobile: 'subtitle',
      cell: (r) => (
        <span>
          {COUNTRY_POLICY_LABEL[r.effectivePolicy]}
          {r.override && (
            <span className="block text-xs text-muted-foreground">
              Changed by {r.override.byName ?? 'a former member'} on {formatDate(r.override.at)}
            </span>
          )}
        </span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      mobile: 'meta',
      cell: (r) => <CountryPolicyBadge status={r.status} />,
    },
    {
      key: 'note',
      header: 'Note',
      priority: 3,
      cell: (r) => <span className="text-muted-foreground whitespace-normal">{r.note ?? '—'}</span>,
    },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      mobile: 'meta',
      cell: (r) =>
        r.code === 'UNKNOWN' ? null : (
          <Button
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-8"
            aria-label={`Change the policy for ${displayCountry(r.code)}`}
            onClick={() => setChanging(r)}
          >
            Change
          </Button>
        ),
    },
  ];

  return (
    <div className="space-y-6">
      <div className="grid gap-4 lg:grid-cols-2">
        <AttestationCard attestationKey="IMPLIED_CONSENT_CA_AU" view={view} onChange={update} />
        <AttestationCard attestationKey="WARNING_COUNTRIES" view={view} onChange={update} />
      </div>
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Countries</CardTitle>
          <CardDescription>
            Where your contacts can be emailed. Germany and Austria need consent by default. Policy
            version {view.version}.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-center">
            <SearchInput value={search} onChange={setSearch} placeholder="Search countries" />
            <FilterPills<CountryFilter>
              label="Show"
              options={[
                { value: '', label: 'All' },
                { value: 'attention', label: 'Not allowed yet' },
                { value: 'changed', label: 'Changed' },
              ]}
              value={filter}
              onChange={setFilter}
            />
          </div>
          {rows.length === 0 ? (
            <EmptyState
              icon={Globe2}
              title="No matching countries"
              description="Try another search or show all countries."
              action={
                <Button
                  variant="outline"
                  onClick={() => {
                    setSearch('');
                    setFilter('');
                  }}
                >
                  Show all
                </Button>
              }
            />
          ) : (
            <DataTable
              columns={columns}
              rows={rows.map((r) => ({ ...r, id: r.code }))}
              caption="Country policy"
            />
          )}
        </CardContent>
      </Card>
      <ChangeCountryDialog
        row={changing}
        onOpenChange={(o) => o || setChanging(null)}
        onChange={update}
      />
    </div>
  );
}

// ------------------------------------------------------------------ page

const TABS = ['suppressions', 'countries', 'requests'] as const;
type Tab = (typeof TABS)[number];

export function ComplianceView() {
  const { href } = useWorkspace();
  const canManage = useCan('compliance.manage');
  const pathname = usePathname();
  const search = useSearchParams();
  const tab = (TABS as readonly string[]).includes(search.get('tab') ?? '')
    ? (search.get('tab') as Tab)
    : 'suppressions';
  return (
    <div className="space-y-6">
      <PageHeader
        title="Compliance"
        description="Who must never be contacted, where your outreach is allowed, and people's requests about their data."
        back={{ href: href('settings'), label: 'Settings' }}
      />
      {!canManage ? (
        <PermissionPanel what="compliance settings" />
      ) : (
        <Tabs
          value={tab}
          onValueChange={(v) => window.history.replaceState(null, '', `${pathname}?tab=${v}`)}
        >
          {/* Three tabs: wrap on phones so none hides behind a scroll. */}
          <TabsList className="h-auto flex-wrap sm:h-9 sm:flex-nowrap">
            <TabsTrigger value="suppressions">
              <Ban aria-hidden /> Suppression list
            </TabsTrigger>
            <TabsTrigger value="countries">
              <ShieldCheck aria-hidden /> Country policy
            </TabsTrigger>
            <TabsTrigger value="requests">
              <FileLock2 aria-hidden /> Data requests
            </TabsTrigger>
          </TabsList>
          <TabsContent value="suppressions" className="pt-2">
            <SuppressionsTab />
          </TabsContent>
          <TabsContent value="countries" className="pt-2">
            <CountryPolicyTab />
          </TabsContent>
          <TabsContent value="requests" className="pt-2">
            <DataRequestsTab />
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
