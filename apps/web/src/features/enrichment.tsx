'use client';

import { type EnrichmentRequestResult, EnrichmentRequestResultSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Loader2, MailCheck, MailSearch, Sparkles } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { type ComponentProps, useState } from 'react';
import { toast } from 'sonner';
import { ConfirmDialog } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { humanize } from '@/lib/format';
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
