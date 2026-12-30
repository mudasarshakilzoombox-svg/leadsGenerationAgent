'use client';

import {
  BillingSchema,
  type ColumnMapping,
  IMPORT_FIELD_LABELS,
  IMPORT_FIELDS,
  IMPORT_MAX_BYTES,
  IMPORT_MAX_ROWS,
  type IcpOverview,
  type ImportBatch,
  ImportBatchSchema,
  type ImportField,
  type ImportPage,
  ImportPageSchema,
  type ImportPreview,
  type ImportStatus,
  ImportUploadResultSchema,
  type LawfulBasis,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Textarea } from '@lga/ui/components/input';
import { Progress } from '@lga/ui/components/misc';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { cn } from '@lga/ui/lib/utils';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Download, FileUp, Monitor, Upload } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { type DragEvent, type FormEvent, useMemo, useRef, useState } from 'react';
import { DetailList, PageHeader, StatusBadge } from '@/components/data';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { JobProgress } from '@/components/job-progress';
import { ErrorPanel, LimitReachedPanel, PermissionPanel } from '@/components/states';
import { api, idempotencyKey, uploadFile } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatDateTime, formatRelative } from '@/lib/format';
import { Can, useCan, useWorkspace } from '@/lib/workspace-context';

/**
 * CSV import (PRD DISC-04, ADR-0030, ADR-0048): upload (≤ 20 MB, ≤ 50,000 rows) → map columns
 * with a 20-row preview → lawful basis and source → background import with live counters →
 * summary and error report. Rows become contacts; leads too when an ICP is chosen.
 */

const ACTIVE = new Set<ImportStatus>(['QUEUED', 'PROCESSING']);
const NONE = '__none__';

export const IMPORT_STATUS_LABEL: Record<ImportStatus, string> = {
  UPLOADED: 'Uploaded',
  MAPPING: 'Mapping',
  QUEUED: 'Queued',
  PROCESSING: 'Importing',
  COMPLETED: 'Completed',
  FAILED: 'Failed',
  EXPIRED: 'Expired',
};

export const LAWFUL_BASIS_OPTIONS: Array<{ value: LawfulBasis; label: string; help: string }> = [
  {
    value: 'LEGITIMATE_INTEREST',
    label: 'Legitimate interest',
    help: 'B2B contacts you may reasonably approach about relevant offers.',
  },
  {
    value: 'CONSENT',
    label: 'Consent',
    help: 'These people agreed to hear from you (for example an opt-in form).',
  },
  {
    value: 'CUSTOMER_PROVIDED',
    label: 'Our own customer data',
    help: 'Customers or contacts from your own CRM or business relationships.',
  },
];

/** ADR-0028: every 3 s while active, every 10 s after 2 minutes, then stop. */
export const importPoll = (batch: ImportBatch | undefined, now = Date.now()) =>
  batch && ACTIVE.has(batch.status)
    ? now - new Date(batch.startedAt ?? batch.createdAt).getTime() > 120_000
      ? 10_000
      : 3_000
    : false;

const fmt = (n: number) => n.toLocaleString('en-US');
const MB = 1024 * 1024;

/** The mapping is usable with an email, or a name (full, or first + last). */
export function mappingReady(mapping: ColumnMapping): boolean {
  const fields = new Set(Object.values(mapping));
  return (
    fields.has('email') ||
    fields.has('fullName') ||
    (fields.has('firstName') && fields.has('lastName'))
  );
}

// ------------------------------------------------------------------ shared pieces

export function ImportCsvLink({ variant = 'outline' }: { variant?: 'default' | 'outline' }) {
  const { href } = useWorkspace();
  return (
    <Can permission="prospects.import">
      <Button asChild variant={variant} className="min-h-11 sm:min-h-9">
        <Link href={href('find-leads/import')}>
          <FileUp aria-hidden />
          Import CSV
        </Link>
      </Button>
    </Can>
  );
}

/** Recent imports on Find Leads (cards; each opens the import). */
export function ImportsSection({ initial }: { initial: ImportPage | null }) {
  const { membership, href } = useWorkspace();
  const query = useQuery({
    queryKey: ['ws', membership.workspace.id, 'imports'],
    queryFn: () => api(`/workspaces/${membership.workspace.id}/imports?limit=5`, ImportPageSchema),
    ...(initial ? { initialData: initial } : {}),
    refetchInterval: (q) => (q.state.data?.data.some((i) => ACTIVE.has(i.status)) ? 5_000 : false),
  });
  if (query.isError) {
    return <ErrorPanel title="Imports could not be loaded" onRetry={() => void query.refetch()} />;
  }
  const items = query.data?.data ?? [];
  if (items.length === 0) return null;
  return (
    <section aria-labelledby="recent-imports" className="space-y-3">
      <h2 id="recent-imports" className="text-base font-semibold">
        CSV imports
      </h2>
      <ul className="grid gap-3 md:grid-cols-2">
        {items.map((item) => (
          <li key={item.id} className="min-w-0">
            <Link
              href={href(`find-leads/imports/${item.id}`)}
              className="flex min-h-11 flex-col gap-2 rounded-lg border bg-card p-4 transition-colors hover:bg-muted/50 focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <span className="flex min-w-0 items-center justify-between gap-3">
                <span className="min-w-0 truncate font-medium">{item.fileName}</span>
                <StatusBadge status={item.status} label={IMPORT_STATUS_LABEL[item.status]} />
              </span>
              <span className="tabular text-sm text-muted-foreground">
                {fmt(item.progress.imported)} imported · {fmt(item.progress.updated)} updated ·{' '}
                {fmt(item.progress.failed + item.progress.skipped + item.progress.suppressed)} not
                imported
              </span>
              <time
                dateTime={item.createdAt}
                suppressHydrationWarning
                className="text-xs text-muted-foreground"
              >
                {formatRelative(item.createdAt)}
              </time>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ------------------------------------------------------------------ upload → map → attest

export function ImportView({ overview }: { overview: IcpOverview }) {
  const canImport = useCan('prospects.import');
  const header = (
    <PageHeader
      title="Import CSV"
      description="Bring your own contacts. You map the columns and confirm the lawful basis before anything is imported."
    />
  );
  const icps = useMemo(
    () =>
      overview.profiles.flatMap((p) =>
        p.icps
          .filter((i) => i.status === 'ACTIVE')
          .map((i) => ({ id: i.id, name: i.name, profileName: p.name })),
      ),
    [overview],
  );
  if (!canImport) {
    return (
      <div className="space-y-6">
        {header}
        <PermissionPanel what="CSV import" />
      </div>
    );
  }
  return (
    <div className="space-y-6">
      {header}
      <ImportFlow icps={icps} />
    </div>
  );
}

function ImportFlow({ icps }: { icps: Array<{ id: string; name: string; profileName: string }> }) {
  const { membership, href } = useWorkspace();
  const router = useRouter();
  const qc = useQueryClient();
  const wsId = membership.workspace.id;
  const [batch, setBatch] = useState<ImportBatch | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [mapping, setMapping] = useState<ColumnMapping>({});
  const [progress, setProgress] = useState<number | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [continued, setContinued] = useState(false);
  const [lawfulBasis, setLawfulBasis] = useState<LawfulBasis | null>(null);
  const [sourceDescription, setSourceDescription] = useState('');
  const [icpId, setIcpId] = useState<string>(NONE);
  const [limit, setLimit] = useState<{ used: number; limit: number } | null>(null);
  const startKey = useRef<{ importId: string; key: string } | null>(null);
  const [dragging, setDragging] = useState(false);

  const upload = useMutation({
    mutationFn: (file: File) =>
      uploadFile(`/workspaces/${wsId}/imports`, file, ImportUploadResultSchema, {
        idempotencyKey: idempotencyKey(),
        onProgress: setProgress,
      }),
    onMutate: () => {
      setUploadError(null);
      setProgress(0);
    },
    onSuccess: (result) => {
      setBatch(result.import);
      setPreview(result.preview);
      setMapping(result.import.mapping);
      setProgress(null);
    },
    onError: (error) => {
      setProgress(null);
      setUploadError(errorMessage(error));
    },
  });

  const discard = useMutation({
    mutationFn: () => api(`/workspaces/${wsId}/imports/${batch!.id}`, null, { method: 'DELETE' }),
    onSettled: () => {
      setBatch(null);
      setPreview(null);
      setMapping({});
      setContinued(false);
    },
  });

  const start = useMutation({
    mutationFn: () => {
      if (startKey.current?.importId !== batch!.id) {
        startKey.current = { importId: batch!.id, key: idempotencyKey() };
      }
      return api(`/workspaces/${wsId}/imports/${batch!.id}/start`, ImportBatchSchema, {
        method: 'POST',
        body: {
          mapping,
          lawfulBasis,
          sourceDescription: sourceDescription.trim(),
          icpId: icpId === NONE ? null : icpId,
        },
        headers: { 'Idempotency-Key': startKey.current.key },
      });
    },
    onSuccess: (started) => {
      void qc.invalidateQueries({ queryKey: ['ws', wsId, 'imports'] });
      router.push(href(`find-leads/imports/${started.id}`));
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === 'QUOTA_EXCEEDED') {
        const l = error.extensions.limit as { used?: number; limit?: number } | undefined;
        setLimit({ used: l?.used ?? 0, limit: l?.limit ?? 0 });
        return;
      }
      applyApiError(error);
    },
  });

  const pick = (file: File | undefined) => {
    if (!file) return;
    if (file.size > IMPORT_MAX_BYTES) {
      setUploadError('The file is larger than 20 MB. Split it and upload the parts.');
      return;
    }
    upload.mutate(file);
  };
  const onDrop = (e: DragEvent<HTMLLabelElement>) => {
    e.preventDefault();
    setDragging(false);
    pick(e.dataTransfer.files[0]);
  };

  const used = new Set(Object.values(mapping).filter(Boolean));
  const ready = mappingReady(mapping);
  const descriptionOk =
    sourceDescription.trim().length >= 10 && sourceDescription.trim().length <= 300;
  const canStart = Boolean(batch && ready && lawfulBasis && descriptionOk);
  const onStart = (e: FormEvent) => {
    e.preventDefault();
    if (canStart) start.mutate();
  };

  if (!batch || !preview) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">1. Upload a CSV</CardTitle>
          <CardDescription>
            Up to {IMPORT_MAX_BYTES / MB} MB and {fmt(IMPORT_MAX_ROWS)} rows, with a header row.
            Business contacts only.{' '}
            <a
              href="/templates/contacts-import.csv"
              download
              className="font-medium text-brand-text underline underline-offset-4"
            >
              Download the template
            </a>
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <label
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
            className={cn(
              'flex min-h-40 cursor-pointer flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed p-6 text-center text-sm transition-colors',
              dragging ? 'border-brand bg-brand-soft/40' : 'hover:bg-muted/40',
              upload.isPending && 'pointer-events-none opacity-70',
            )}
          >
            <Upload className="size-6 text-muted-foreground" aria-hidden />
            <span className="font-medium">Drop a CSV here, or choose a file</span>
            <span className="text-muted-foreground">
              .csv exported from your CRM or spreadsheet
            </span>
            <input
              type="file"
              accept=".csv,text/csv"
              className="sr-only"
              aria-label="CSV file"
              disabled={upload.isPending}
              onChange={(e) => {
                pick(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </label>
          {progress !== null && (
            <div className="space-y-2" aria-live="polite">
              <Progress value={progress} aria-label={`Uploading: ${progress}%`} />
              <p className="text-xs text-muted-foreground">
                {progress < 100 ? `Uploading… ${progress}%` : 'Checking the file…'}
              </p>
            </div>
          )}
          {uploadError && <ErrorPanel title="We couldn't use this file" message={uploadError} />}
        </CardContent>
      </Card>
    );
  }

  return (
    <form method="post" onSubmit={onStart} className="space-y-6">
      <Card className={cn(continued ? 'hidden' : 'sm:hidden')}>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Monitor className="size-4" aria-hidden />
            Best on desktop
          </CardTitle>
          <CardDescription>
            Mapping columns is easier on a larger screen. You can still continue here.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => setContinued(true)}
          >
            Continue anyway
          </Button>
        </CardContent>
      </Card>

      <div className={cn('space-y-6', continued ? '' : 'hidden sm:block')}>
        <Card>
          <CardHeader>
            <CardTitle className="text-base">2. Map the columns</CardTitle>
            <CardDescription>
              {batch.fileName} · {fmt(batch.progress.rowCount)} rows. We matched what we could;
              check each column. Map an email, or a name.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <ul className="divide-y rounded-lg border">
              {preview.columns.map((column, i) => (
                <li
                  key={column}
                  className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{column}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {preview.rows[0]?.[i] || 'empty in the first row'}
                    </span>
                  </span>
                  <Select
                    value={mapping[column] ?? NONE}
                    onValueChange={(v) =>
                      setMapping((m) => ({
                        ...m,
                        [column]: v === NONE ? null : (v as ImportField),
                      }))
                    }
                  >
                    <SelectTrigger
                      className="min-h-11 w-full sm:min-h-9 sm:w-64"
                      aria-label={`Field for column ${column}`}
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>Don&apos;t import</SelectItem>
                      {IMPORT_FIELDS.map((field) => (
                        <SelectItem
                          key={field}
                          value={field}
                          disabled={used.has(field) && mapping[column] !== field}
                        >
                          {IMPORT_FIELD_LABELS[field]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </li>
              ))}
            </ul>
            {!ready && (
              <p className="text-sm text-destructive-text" role="alert">
                Map an email column, or a name (full name, or first and last name).
              </p>
            )}
            <div className="space-y-2">
              <h3 className="text-sm font-semibold">Preview (first {preview.rows.length} rows)</h3>
              <div
                className="max-h-96 overflow-auto rounded-lg border"
                tabIndex={0}
                role="region"
                aria-label="Preview of the first rows"
              >
                <table className="w-full min-w-max text-left text-sm">
                  <thead className="sticky top-0 bg-muted/80 backdrop-blur">
                    <tr>
                      <th className="px-3 py-2 font-medium text-muted-foreground">#</th>
                      {preview.columns.map((c) => (
                        <th key={c} className="px-3 py-2 font-medium">
                          <span className="block">{c}</span>
                          <span className="block text-xs font-normal text-muted-foreground">
                            {mapping[c] ? IMPORT_FIELD_LABELS[mapping[c]] : 'Not imported'}
                          </span>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {preview.rows.map((row, r) => (
                      <tr key={r} className="border-t">
                        <td className="px-3 py-2 text-muted-foreground">{r + 2}</td>
                        {row.map((cell, c) => (
                          <td key={c} className="max-w-64 truncate px-3 py-2">
                            {cell}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="text-base">3. Lawful basis and source</CardTitle>
            <CardDescription>
              Required before importing (you are responsible for having a lawful basis to contact
              these people).
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <fieldset className="space-y-2">
              <legend className="mb-2 text-sm font-medium">Lawful basis</legend>
              {LAWFUL_BASIS_OPTIONS.map((o) => (
                <label
                  key={o.value}
                  className={cn(
                    'flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border p-3 text-sm',
                    lawfulBasis === o.value && 'border-brand bg-brand-soft/40',
                  )}
                >
                  <input
                    type="radio"
                    name="lawfulBasis"
                    value={o.value}
                    checked={lawfulBasis === o.value}
                    onChange={() => setLawfulBasis(o.value)}
                    className="mt-0.5 size-5 shrink-0 accent-[var(--brand)] sm:size-4"
                  />
                  <span>
                    <span className="block font-medium">{o.label}</span>
                    <span className="block text-muted-foreground">{o.help}</span>
                  </span>
                </label>
              ))}
            </fieldset>
            <Field
              label="Where does this data come from?"
              hint='For example "Our CRM export" or "Event attendees who opted in" (10–300 characters).'
            >
              {(p) => (
                <Textarea
                  {...p}
                  rows={2}
                  maxLength={300}
                  value={sourceDescription}
                  onChange={(e) => setSourceDescription(e.target.value)}
                />
              )}
            </Field>
            <Field
              label="Also add them as leads for an ICP (optional)"
              hint={icps.length === 0 ? 'No active ICP yet: rows become contacts only.' : undefined}
            >
              {(p) => (
                <Select value={icpId} onValueChange={setIcpId} disabled={icps.length === 0}>
                  <SelectTrigger id={p.id} className="min-h-11 w-full sm:min-h-9 sm:w-96">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={NONE}>Contacts only (no leads)</SelectItem>
                    {icps.map((i) => (
                      <SelectItem key={i.id} value={i.id}>
                        {i.name} · {i.profileName}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            {limit && (
              <LimitReachedPanel
                label="Stored contacts"
                used={limit.used}
                limit={limit.limit}
                isOwner={membership.roleKey === 'OWNER'}
                upgradeHref={`/${membership.workspace.slug}/billing#plans`}
              />
            )}
            <div className="flex flex-col gap-2 sm:flex-row">
              <SubmitButton
                pending={start.isPending}
                pendingLabel="Starting…"
                disabled={!canStart}
                className="min-h-11 sm:min-h-9"
              >
                Start import
              </SubmitButton>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11 sm:min-h-9"
                disabled={discard.isPending}
                onClick={() => discard.mutate()}
              >
                Discard upload
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </form>
  );
}

// ------------------------------------------------------------------ progress and summary

export function ImportRunView({ initial }: { initial: ImportBatch }) {
  const { membership, href } = useWorkspace();
  const wsId = membership.workspace.id;
  const query = useQuery({
    queryKey: ['ws', wsId, 'import', initial.id],
    queryFn: () => api(`/workspaces/${wsId}/imports/${initial.id}`, ImportBatchSchema),
    initialData: initial,
    refetchInterval: (q) => importPoll(q.state.data),
  });
  const batch = query.data;
  const limited = batch.errorCode === 'CONTACT_LIMIT';
  const billing = useQuery({
    queryKey: ['ws', wsId, 'billing'],
    queryFn: () => api(`/workspaces/${wsId}/billing`, BillingSchema),
    enabled: limited,
    staleTime: 60_000,
  });
  const p = batch.progress;
  const active = ACTIVE.has(batch.status);
  const notImported = p.failed + p.skipped + p.suppressed;
  const leadsHref = batch.icp ? href(`find-leads?import=${batch.id}`) : href('contacts');
  const reportHref = `/api/v1/workspaces/${wsId}/imports/${batch.id}/error-report`;

  return (
    <div className="space-y-6">
      <PageHeader
        title="CSV import"
        description={batch.fileName}
        actions={<StatusBadge status={batch.status} label={IMPORT_STATUS_LABEL[batch.status]} />}
      />

      {active && (
        <JobProgress
          title="Importing contacts"
          description="Checking each row, skipping suppressed and invalid ones, and adding the rest."
          steps={[
            { key: 'queued', label: 'Reading the file' },
            {
              key: 'rows',
              label: 'Importing rows',
              detail: `${fmt(p.rowsProcessed)} of ${fmt(p.rowCount)} rows`,
            },
            { key: 'done', label: 'Summary ready' },
          ]}
          currentStep={batch.status === 'QUEUED' ? 'queued' : 'rows'}
          percent={p.percent}
        />
      )}

      {batch.status === 'COMPLETED' && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <CheckCircle2 className="size-5 text-success" aria-hidden />
              Import finished
            </CardTitle>
            <CardDescription>
              {fmt(p.imported)} new {p.imported === 1 ? 'contact' : 'contacts'}, {fmt(p.updated)}{' '}
              updated
              {notImported > 0 ? `, ${fmt(notImported)} rows not imported (see the report)` : ''}.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <OutcomeActions
              leadsHref={leadsHref}
              leadsLabel={batch.icp ? 'View leads' : 'View contacts'}
              reportHref={batch.hasErrorReport ? reportHref : null}
            />
          </CardContent>
        </Card>
      )}

      {limited && billing.data && (
        <LimitReachedPanel
          label="Stored contacts"
          used={billing.data.usage.contacts.used}
          limit={billing.data.usage.contacts.limit}
          isOwner={membership.roleKey === 'OWNER'}
          upgradeHref={`/${membership.workspace.slug}/billing#plans`}
        />
      )}

      {batch.status === 'FAILED' && (
        <div className="space-y-3">
          <ErrorPanel
            title="Import stopped"
            message={
              batch.errorMessage ?? 'The import could not finish. Rows imported so far are kept.'
            }
          />
          <OutcomeActions
            leadsHref={p.imported > 0 ? leadsHref : null}
            leadsLabel={batch.icp ? 'View leads' : 'View contacts'}
            reportHref={batch.hasErrorReport ? reportHref : null}
          />
        </div>
      )}

      <section aria-labelledby="import-results" className="space-y-3">
        <h2 id="import-results" className="text-base font-semibold">
          Results
        </h2>
        <dl className="grid grid-cols-2 gap-3 lg:grid-cols-3">
          {[
            { label: 'Imported', value: p.imported, hint: 'New contacts' },
            {
              label: 'Updated',
              value: p.updated,
              hint: 'Blank fields filled on existing contacts',
            },
            { label: 'Duplicates', value: p.duplicates, hint: 'Already in this workspace' },
            { label: 'Suppressed', value: p.suppressed, hint: 'On your suppression list; skipped' },
            {
              label: 'Skipped',
              value: p.skipped,
              hint: 'Personal emails, excluded companies, plan limit',
            },
            { label: 'Failed', value: p.failed, hint: 'Missing email and name, or invalid email' },
          ].map((t) => (
            <div key={t.label} className="rounded-lg border bg-card p-4">
              <dt className="text-sm text-muted-foreground">{t.label}</dt>
              <dd className="tabular mt-1 text-2xl font-semibold">{fmt(t.value)}</dd>
              <dd className="mt-1 text-xs text-muted-foreground">{t.hint}</dd>
            </div>
          ))}
        </dl>
      </section>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Attestation</CardTitle>
        </CardHeader>
        <CardContent>
          <DetailList
            items={[
              {
                label: 'Lawful basis',
                value:
                  LAWFUL_BASIS_OPTIONS.find((o) => o.value === batch.lawfulBasis)?.label ?? '—',
              },
              { label: 'Source', value: batch.sourceDescription ?? '—' },
              {
                label: 'Attested',
                value: batch.attestedAt ? (
                  <time dateTime={batch.attestedAt} suppressHydrationWarning>
                    {formatDateTime(batch.attestedAt)}
                  </time>
                ) : (
                  '—'
                ),
              },
              { label: 'Leads for', value: batch.icp?.name ?? 'Contacts only' },
              { label: 'Rows in file', value: fmt(p.rowCount) },
            ]}
          />
        </CardContent>
      </Card>
    </div>
  );
}

function OutcomeActions({
  leadsHref,
  leadsLabel,
  reportHref,
}: {
  leadsHref: string | null;
  leadsLabel: string;
  reportHref: string | null;
}) {
  return (
    <div className="flex flex-col gap-2 sm:flex-row">
      {leadsHref && (
        <Button asChild className="min-h-11 sm:min-h-9">
          <Link href={leadsHref}>{leadsLabel}</Link>
        </Button>
      )}
      {reportHref && (
        <Button asChild variant="outline" className="min-h-11 sm:min-h-9">
          <a href={reportHref} download>
            <Download aria-hidden />
            Download error report
          </a>
        </Button>
      )}
      <ImportCsvLink />
    </div>
  );
}
