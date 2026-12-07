'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import {
  type CompanyFacts,
  CompanyFactsSchema,
  type EnrichmentRequestResult,
  EnrichmentRequestResultSchema,
  FACT_STATEMENT_MAX,
  RESEARCH_FACT_TYPES,
  type ResearchFactType,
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
import { Input, Textarea } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2, MailCheck, MailSearch, Plus, Sparkles, Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type ComponentProps, useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { ConfirmDialog } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatDate, humanize } from '@/lib/format';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { useDataSource } from './data-source';

/**
 * Verification and enrichment actions (PRD ENR-01 to ENR-04 basic, ADR-0050). Requests only queue
 * work; the grids and detail pages show "Verifying…" / "Finding facts…" until the worker is done.
 * Verification costs 1 credit per address (free when checked in the last 60 days); homepage facts
 * cost 2 credits per company (free within 90 days). Finding emails and company details are free
 * on the workspace's own data-provider key; on ours (ADR-0055) they cost 1 credit per email found or
 * company filled in.
 */

export type EnrichmentKind = 'verify' | 'find-email' | 'enrich' | 'research';

const ROUTE: Record<EnrichmentKind, { path: string; body: 'contactIds' | 'companyIds' }> = {
  verify: { path: 'verifications', body: 'contactIds' },
  'find-email': { path: 'contacts/enrich', body: 'contactIds' },
  enrich: { path: 'companies/enrich', body: 'companyIds' },
  research: { path: 'companies/research', body: 'companyIds' },
};

const PERMISSION = {
  verify: 'contacts.verify',
  'find-email': 'contacts.enrich',
  enrich: 'contacts.enrich',
  research: 'contacts.enrich',
} as const;

const NOUN: Record<EnrichmentKind, [string, string]> = {
  verify: ['email', 'emails'],
  'find-email': ['contact', 'contacts'],
  enrich: ['company', 'companies'],
  research: ['company', 'companies'],
};

const QUEUED: Record<EnrichmentKind, string> = {
  verify: 'Verifying',
  'find-email': 'Looking for emails of',
  enrich: 'Filling details of',
  research: 'Finding homepage facts for',
};

const SKIP_REASON: Record<string, string> = {
  NOT_FOUND: 'not found',
  DELETED: 'deleted',
  EXCLUDED: 'excluded',
  SUPPRESSED: 'on the suppression list',
  PENDING: 'already in progress',
  NO_EMAIL: 'no email address',
  HAS_EMAIL: 'already have an email',
  MISSING_NAME: 'missing a first or last name',
  NO_DOMAIN: 'no company website',
};

const count = (n: number, [one, many]: [string, string]) =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** The toast after a request: what was queued, what was free, what was skipped and why. */
export function resultSummary(kind: EnrichmentKind, r: EnrichmentRequestResult): string {
  const parts: string[] = [];
  if (r.queued > 0) parts.push(`${QUEUED[kind]} ${count(r.queued, NOUN[kind])}.`);
  if (r.alreadyFresh > 0) {
    parts.push(
      kind === 'verify'
        ? `${count(r.alreadyFresh, NOUN.verify)} checked in the last 60 days: no charge.`
        : `${count(r.alreadyFresh, NOUN.research)} already have recent facts: no charge.`,
    );
  }
  if (r.skipped.length > 0) {
    const byReason = new Map<string, number>();
    for (const s of r.skipped) byReason.set(s.reason, (byReason.get(s.reason) ?? 0) + 1);
    const reasons = [...byReason]
      .map(([reason, n]) => `${n} ${SKIP_REASON[reason] ?? humanize(reason).toLowerCase()}`)
      .join(', ');
    parts.push(`Skipped ${r.skipped.length} (${reasons}).`);
  }
  return parts.join(' ') || 'Nothing to do.';
}

/** POST one enrichment request; toasts the result and links to the fix for known refusals. */
export function useEnrichmentRequest(kind: EnrichmentKind, onDone?: () => void) {
  const { base, href, membership } = useWorkspace();
  const qc = useQueryClient();
  const router = useRouter();
  return useMutation({
    mutationFn: (ids: string[]) =>
      api(`${base}/${ROUTE[kind].path}`, EnrichmentRequestResultSchema, {
        method: 'POST',
        body: { [ROUTE[kind].body]: ids },
        headers: { 'idempotency-key': idempotencyKey() },
      }),
    onSuccess: (result) => {
      const message = resultSummary(kind, result);
      if (result.queued > 0 || result.alreadyFresh > 0) toast.success(message);
      else toast.info(message);
      void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
      router.refresh();
      onDone?.();
    },
    onError: (error) => {
      const reason = error instanceof ApiError ? error.extensions.reason : undefined;
      if (reason === 'NO_DATA_PROVIDER' || reason === 'DATA_PROVIDER_ERROR') {
        toast.error(errorMessage(error), {
          action: { label: 'Open Channels', onClick: () => router.push(href('integrations')) },
        });
        return;
      }
      if (error instanceof ApiError && error.code === 'CREDITS_INSUFFICIENT') {
        toast.error(errorMessage(error), {
          action: { label: 'View credits', onClick: () => router.push(href('billing')) },
        });
        return;
      }
      toast.error(errorMessage(error));
    },
  });
}

const ICON = { verify: MailCheck, 'find-email': MailSearch, enrich: Sparkles, research: Sparkles };
const LABEL: Record<EnrichmentKind, string> = {
  verify: 'Verify emails',
  'find-email': 'Find emails',
  enrich: 'Enrich',
  research: 'Find homepage facts',
};

/** What a credit-spending request may cost, shown before it is sent. */
function costLine(kind: EnrichmentKind, n: number, provider: string): string {
  switch (kind) {
    case 'verify':
      return `Uses up to ${count(n, ['credit', 'credits'])} (1 per email). Emails checked in the last 60 days are free, and so are checks the verifier cannot answer.`;
    case 'research':
      return `Uses up to ${count(n * 2, ['credit', 'credits'])} (2 per company), only when facts are found. Companies researched in the last 90 days are free.`;
    case 'find-email':
      return `Uses our ${provider} account: up to ${count(n, ['credit', 'credits'])}, 1 per email found. Contacts with no email found are free.`;
    case 'enrich':
      return `Uses our ${provider} account: up to ${count(n, ['credit', 'credits'])}, 1 per company whose details get filled in. Nothing new found is free.`;
  }
}

const CONFIRM: Record<EnrichmentKind, { title: string; label: string }> = {
  verify: { title: 'Verify', label: 'Verify' },
  research: { title: 'Find homepage facts for', label: 'Find facts' },
  'find-email': { title: 'Find emails for', label: 'Find emails' },
  enrich: { title: 'Enrich', label: 'Enrich' },
};

/**
 * One enrichment action button. Credit-spending actions (verify, homepage facts, and Find email
 * and Enrich on our Hunter key) ask for confirmation with the most they can cost; the others run
 * at once. Hidden without permission.
 */
export function EnrichmentButton({
  kind,
  ids,
  label,
  onDone,
  ...button
}: {
  kind: EnrichmentKind;
  ids: string[];
  label?: string;
  onDone?: () => void;
} & Omit<ComponentProps<typeof Button>, 'onClick' | 'children'>) {
  const allowed = useCan(PERMISSION[kind]);
  const [confirm, setConfirm] = useState(false);
  const usesDataProvider = kind === 'find-email' || kind === 'enrich';
  const sourceQuery = useDataSource(undefined, usesDataProvider && allowed);
  const source = sourceQuery.data;
  // Until it is known whose key is used, the cost is unknown: wait rather than run unconfirmed.
  const sourcePending = usesDataProvider && sourceQuery.isPending;
  const request = useEnrichmentRequest(kind, () => {
    setConfirm(false);
    onDone?.();
  });
  if (!allowed) return null;
  const Icon = ICON[kind];
  const text = label ?? LABEL[kind];
  const spendsCredits =
    kind === 'verify' || kind === 'research' || (usesDataProvider && source?.source === 'PLATFORM');
  return (
    <>
      <Button
        {...button}
        disabled={request.isPending || sourcePending || ids.length === 0 || button.disabled}
        onClick={() => (spendsCredits ? setConfirm(true) : request.mutate(ids))}
      >
        {request.isPending ? (
          <Loader2 className="motion-safe:animate-spin" aria-hidden />
        ) : (
          <Icon aria-hidden />
        )}
        {text}
      </Button>
      {spendsCredits && (
        <ConfirmDialog
          open={confirm}
          onOpenChange={setConfirm}
          destructive={false}
          title={`${CONFIRM[kind].title} ${count(ids.length, NOUN[kind])}?`}
          consequence={costLine(kind, ids.length, source?.providerName ?? 'data provider')}
          confirmLabel={CONFIRM[kind].label}
          pending={request.isPending}
          onConfirm={() => request.mutate(ids)}
        />
      )}
    </>
  );
}

// ------------------------------------------------------------------ homepage facts card (ENR-04)

const TYPE_LABEL: Record<ResearchFactType, string> = {
  NEWS: 'News',
  HIRING: 'Hiring',
  FUNDING: 'Funding',
  PRODUCT_LAUNCH: 'Product launch',
  TECH_STACK: 'Technology',
  CONTENT: 'Content',
  PARTNERSHIP: 'Partnership',
  AWARD: 'Award',
  OTHER: 'Other',
};

const OUTCOME_TEXT: Record<string, string> = {
  NONE: 'Nothing specific was found on the home page. You were not charged.',
  UNREACHABLE: 'The website could not be read. You were not charged; try again later.',
  BLOCKED:
    'The website does not allow automated reading, or the result could not be used. You were not charged.',
};

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};

/**
 * Short, sourced facts from the company's home page for personalisation (PRD ENR-04 basic). Each
 * fact links to its source; facts can be removed or added by hand (always with a source, AC3).
 * Polls every 3 s while research is pending.
 */
export function HomepageFactsCard({
  companyId,
  initial,
}: {
  companyId: string;
  initial: CompanyFacts;
}) {
  const { base, membership } = useWorkspace();
  const canEdit = useCan('contacts.edit');
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const key = ['ws', membership.workspace.id, 'company-facts', companyId];
  const facts = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/companies/${companyId}/facts`, CompanyFactsSchema),
    initialData: initial,
    // The server just rendered these: no refetch on mount, only the poll while pending.
    staleTime: 10_000,
    refetchInterval: (q) => (q.state.data?.pending ? 3_000 : false),
  });
  const remove = useMutation({
    mutationFn: (factId: string) =>
      api(`${base}/companies/${companyId}/facts/${factId}`, CompanyFactsSchema, {
        method: 'DELETE',
      }),
    onSuccess: (data) => {
      qc.setQueryData(key, data);
      toast.success('Fact removed. It will not be used in emails.');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const data = facts.data;
  return (
    <Card>
      <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle className="text-base">Homepage facts</CardTitle>
          <CardDescription>
            Short facts from the company&apos;s website for personal first lines. Each one links to
            its source.
          </CardDescription>
        </div>
        <div className="flex flex-wrap gap-2">
          <EnrichmentButton
            kind="research"
            ids={[companyId]}
            label={data.facts.length ? 'Find again' : 'Find facts'}
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-8"
            disabled={data.pending}
            onDone={() => void qc.invalidateQueries({ queryKey: key })}
          />
          {canEdit && (
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-8"
              onClick={() => setAdding(true)}
            >
              <Plus aria-hidden /> Add fact
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {data.pending && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden />
            Reading the home page and finding facts…
          </p>
        )}
        {!data.pending && data.facts.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {(data.outcome && OUTCOME_TEXT[data.outcome]) ??
              'No facts yet. Find them on the home page (2 credits) or add one by hand.'}
          </p>
        )}
        {data.facts.length > 0 && (
          <ul className="divide-y" aria-label="Homepage facts">
            {data.facts.map((f) => (
              <li key={f.id} className="flex items-start justify-between gap-3 py-3">
                <div className="min-w-0 space-y-1.5">
                  <p className="text-sm">{f.statement}</p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <Badge variant="secondary">{TYPE_LABEL[f.type]}</Badge>
                    <a
                      href={f.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="inline-flex min-h-11 items-center gap-1 break-all underline sm:min-h-0"
                    >
                      {f.sourceTitle ?? hostOf(f.sourceUrl)}
                      <ExternalLink className="size-3" aria-hidden />
                      <span className="sr-only">(opens in a new tab)</span>
                    </a>
                    <span>
                      {f.manual ? 'Added by hand' : 'Found'} {formatDate(f.retrievedAt)}
                    </span>
                  </div>
                </div>
                {canEdit && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="min-h-11 min-w-11 shrink-0 sm:min-h-9 sm:min-w-9"
                    aria-label={`Remove fact: ${f.statement}`}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(f.id)}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      <AddFactDialog
        companyId={companyId}
        open={adding}
        onOpenChange={setAdding}
        onSaved={(next) => qc.setQueryData(key, next)}
      />
    </Card>
  );
}

const factForm = z.object({
  type: z.enum(RESEARCH_FACT_TYPES),
  statement: z
    .string()
    .trim()
    .min(1, 'Write the fact.')
    .max(FACT_STATEMENT_MAX, `Keep it under ${FACT_STATEMENT_MAX} characters.`),
  sourceUrl: z
    .string()
    .trim()
    .regex(/^https?:\/\/\S+$/i, 'Enter the web address where this is stated (https://…).'),
});
type FactForm = z.infer<typeof factForm>;

function AddFactDialog({
  companyId,
  open,
  onOpenChange,
  onSaved,
}: {
  companyId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (facts: CompanyFacts) => void;
}) {
  const { base } = useWorkspace();
  const form = useForm<FactForm>({
    resolver: zodResolver(factForm),
    mode: 'onBlur',
    defaultValues: { type: 'OTHER', statement: '', sourceUrl: '' },
  });
  const errors = form.formState.errors;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) form.reset();
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add a fact</DialogTitle>
          <DialogDescription>
            Facts are used to personalise emails, so each one needs the page where it is stated.
          </DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={form.handleSubmit(async (v) => {
            try {
              const next = await api(`${base}/companies/${companyId}/facts`, CompanyFactsSchema, {
                method: 'POST',
                body: v,
                headers: { 'idempotency-key': idempotencyKey() },
              });
              onSaved(next);
              toast.success('Fact added.');
              form.reset();
              onOpenChange(false);
            } catch (error) {
              applyApiError(error, form.setError, ['type', 'statement', 'sourceUrl']);
            }
          })}
        >
          <Field label="Type" error={errors.type?.message}>
            {(p) => (
              <Select
                value={form.watch('type')}
                onValueChange={(v) => form.setValue('type', v as ResearchFactType)}
              >
                <SelectTrigger {...p} className="min-h-11 w-full sm:min-h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {RESEARCH_FACT_TYPES.map((t) => (
                    <SelectItem key={t} value={t}>
                      {TYPE_LABEL[t]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field
            label="Fact"
            error={errors.statement?.message}
            hint="One sentence about the company."
          >
            {(p) => <Textarea {...p} rows={3} {...form.register('statement')} />}
          </Field>
          <Field label="Source link" error={errors.sourceUrl?.message}>
            {(p) => (
              <Input
                {...p}
                type="url"
                inputMode="url"
                placeholder="https://"
                {...form.register('sourceUrl')}
              />
            )}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={form.formState.isSubmitting}>Add fact</SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
