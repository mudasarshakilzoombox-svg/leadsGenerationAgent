'use client';

// Draft review queue (PRD APR-01, CAM-04, CAM-05; ADR-0058): a list of a campaign's drafts with
// filters next to the open draft. Lint issues are inline (blocking ones highlighted), the facts
// the draft used are listed with their sources. Keyboard: A approve, E edit, R regenerate,
// J/K next/previous, Esc closes the editor. Below `lg` it becomes one card at a time.
import {
  type CampaignSetup,
  DRAFT_FAILURE_LABELS,
  DRAFT_STATUS_LABELS,
  type DraftDetail,
  DraftDetailSchema,
  type DraftListItem,
  DraftListItemSchema,
  type DraftStatus,
  ApprovePassingResultSchema,
  BulkApproveResultSchema,
  EditDraftRequestSchema,
  type LintIssue,
  MAX_BULK_APPROVE,
  MAX_DRAFT_BODY,
  MAX_DRAFT_SUBJECT,
  MAX_REGENERATE_INSTRUCTION,
  STEP_INTENT_LABELS,
  type StepIntent,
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
import { Input, Textarea } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { cn } from '@lga/ui/lib/utils';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  FileText,
  Loader2,
  Pencil,
  RefreshCw,
  UserX,
} from 'lucide-react';
import Link from 'next/link';
import { type ReactNode, useCallback, useEffect, useMemo, useState } from 'react';
import { toast } from 'sonner';
import { FilterPills, LoadMore, PageHeader, ScoreBadge, StatusBadge } from '@/components/data';
import { Field, FormMessage } from '@/components/forms';
import {
  ConfirmDialog,
  EmptyState,
  ErrorPanel,
  PermissionPanel,
  TableSkeleton,
} from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { formatDateTime } from '@/lib/format';
import { useWorkspaceList } from '@/lib/use-list';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import {
  draftSummaryKey,
  launchChecksKey,
  OutOfCreditsBanner,
  useDraftSummary,
} from './campaign-launch';

const STATUS_FILTERS: { value: DraftStatus; label: string }[] = [
  { value: 'NEEDS_REVIEW', label: 'To review' },
  { value: 'APPROVED', label: 'Approved' },
  { value: 'GENERATION_FAILED', label: "Couldn't generate" },
  { value: 'PENDING_GENERATION', label: 'Being written' },
  { value: 'REJECTED', label: 'Rejected' },
];
type IssueFilter = 'blocking' | 'warnings' | 'clean';
const ISSUE_FILTERS: { value: IssueFilter | ''; label: string }[] = [
  { value: '', label: 'Any issues' },
  { value: 'blocking', label: 'Needs fixing' },
  { value: 'warnings', label: 'Warnings' },
  { value: 'clean', label: 'No issues' },
];
const TIER_OPTIONS = ['A', 'B', 'C', 'D', 'UNSCORED'] as const;

/** Keys the queue reacts to; ignored while typing or with a dialog open. */
export function reviewShortcut(
  e: Pick<KeyboardEvent, 'key' | 'target' | 'metaKey' | 'ctrlKey' | 'altKey'>,
) {
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  const t = e.target as HTMLElement | null;
  if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) {
    return e.key === 'Escape' ? 'escape' : null;
  }
  if (t?.closest?.('[role="dialog"]')) return null;
  switch (e.key.toLowerCase()) {
    case 'a':
      return 'approve';
    case 'e':
      return 'edit';
    case 'r':
      return 'regenerate';
    case 'j':
      return 'next';
    case 'k':
      return 'previous';
    case 'escape':
      return 'escape';
    default:
      return null;
  }
}

/** Drafts a bulk approve sends: selected, still to review, without a blocking issue (APR-01). */
export function approvableIds(rows: DraftListItem[], selected: ReadonlySet<string>): string[] {
  return rows
    .filter((r) => selected.has(r.id) && r.status === 'NEEDS_REVIEW' && !r.hasBlockingIssues)
    .map((r) => r.id)
    .slice(0, MAX_BULK_APPROVE);
}

export function DraftReviewView({ campaign }: { campaign: CampaignSetup }) {
  const { base, href, membership, user } = useWorkspace();
  const qc = useQueryClient();
  const canApproveAny = useCan('drafts.approve');
  const canEdit = useCan('drafts.generate');
  // Members review drafts only in campaigns they created (SECURITY §3.2 footnote ²).
  const canApprove =
    canApproveAny && (membership.roleKey !== 'MEMBER' || campaign.createdByUserId === user.id);

  const [status, setStatus] = useState<DraftStatus>('NEEDS_REVIEW');
  const [issues, setIssues] = useState<IssueFilter | ''>('');
  const [stepId, setStepId] = useState('');
  const [tier, setTier] = useState('');
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const summary = useDraftSummary(campaign.id);
  const list = useWorkspaceList(
    `campaigns/${campaign.id}/drafts`,
    DraftListItemSchema,
    {
      status,
      issues: issues || undefined,
      stepId: stepId || undefined,
      tier: tier || undefined,
    },
    undefined,
    { pollWhile: (d) => d.status === 'PENDING_GENERATION', pollMs: 3000 },
  );
  const rows = list.rows;
  const index = rows.findIndex((r) => r.id === currentId);
  // A regenerated draft is shown even though it left the filtered list while it is rewritten.
  const currentDraftId = currentId ?? rows[0]?.id ?? null;
  const position = index >= 0 ? index : 0;

  /** A filter change starts the queue over: no selection, the first draft open. */
  const filter =
    <T,>(set: (v: T) => void) =>
    (v: T) => {
      set(v);
      setSelected(new Set());
      setCurrentId(null);
    };

  const refresh = useCallback(() => {
    void qc.invalidateQueries({
      queryKey: ['ws', membership.workspace.id, `campaigns/${campaign.id}/drafts`],
    });
    void qc.invalidateQueries({ queryKey: draftSummaryKey(campaign.id) });
    void qc.invalidateQueries({ queryKey: launchChecksKey(campaign.id) });
  }, [qc, membership.workspace.id, campaign.id]);

  /** After an action the next draft opens (the acted-on one leaves the "To review" list). */
  const advance = useCallback(() => {
    const next = rows[position + 1] ?? rows[position - 1] ?? null;
    setCurrentId(next?.id ?? null);
    refresh();
  }, [rows, position, refresh]);

  const go = useCallback(
    (by: 1 | -1) => {
      const next = rows[Math.min(rows.length - 1, Math.max(0, position + by))];
      if (next) setCurrentId(next.id);
      if (by === 1 && position >= rows.length - 2 && list.hasNextPage) void list.fetchNextPage();
    },
    [rows, position, list],
  );

  const bulk = useMutation({
    mutationFn: (ids: string[]) =>
      api(`${base}/drafts/bulk-approve`, BulkApproveResultSchema, {
        method: 'POST',
        body: { ids },
      }),
    onSuccess: (r) => {
      setSelected(new Set());
      toast.success(
        `Approved ${r.approved} draft${r.approved === 1 ? '' : 's'}${r.skipped.length ? `; ${r.skipped.length} skipped` : ''}.`,
      );
      refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  const [passingOpen, setPassingOpen] = useState(false);
  const passing = useMutation({
    mutationFn: (expectedCount: number) =>
      api(`${base}/campaigns/${campaign.id}/drafts/approve-passing`, ApprovePassingResultSchema, {
        method: 'POST',
        body: { expectedCount },
      }),
    onSuccess: (r) => {
      setPassingOpen(false);
      setSelected(new Set());
      setCurrentId(null);
      const left =
        r.excluded.warnings + r.excluded.blocking + r.excluded.suspected > 0
          ? ` ${r.excluded.warnings + r.excluded.blocking + r.excluded.suspected} stay for you to check.`
          : '';
      toast.success(
        `Approved ${r.approved} draft${r.approved === 1 ? '' : 's'}.${left}${r.remaining > 0 ? ` ${r.remaining} more pass: run it again.` : ''}`,
      );
      refresh();
    },
    onError: (e) => {
      if (e instanceof ApiError && e.extensions.reason === 'PASSING_COUNT_CHANGED') {
        // More drafts pass than the number confirmed: show the new count and ask again.
        toast.error(e.message);
        refresh();
        return;
      }
      setPassingOpen(false);
      toast.error(errorMessage(e));
    },
  });

  const s = summary.data;
  const passingCount = s?.passing ?? 0;
  const otherToReview = Math.max(0, (s?.byStatus.NEEDS_REVIEW ?? 0) - passingCount);
  const allStep1Approved =
    s !== undefined && s.firstDayVolume > 0 && s.step1Approved >= s.firstDayVolume;
  const approvable = approvableIds(rows, selected);

  if (!canEdit && !canApproveAny) {
    return (
      <div className="space-y-6">
        <PageHeader
          title="Review drafts"
          back={{ href: href(`campaigns/${campaign.id}`), label: campaign.name }}
        />
        <PermissionPanel what="reviewing drafts" />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Review drafts"
        description={campaign.name}
        back={{ href: href(`campaigns/${campaign.id}`), label: 'Campaign' }}
        actions={
          <Button asChild variant="outline" className="h-11 sm:h-9">
            <Link href={href(`campaigns/${campaign.id}/edit?step=review`)}>Launch checks</Link>
          </Button>
        }
      />
      {s?.generationPaused && <OutOfCreditsBanner since={s.generationPaused.since} />}
      {s && (
        <p className="text-sm text-muted-foreground" role="status" aria-live="polite">
          <span className="font-medium text-foreground">{s.byStatus.APPROVED ?? 0} approved</span>
          {' · '}
          {s.byStatus.NEEDS_REVIEW ?? 0} to review
          {(s.byStatus.PENDING_GENERATION ?? 0) > 0 &&
            ` · ${s.byStatus.PENDING_GENERATION} being written`}
          {s.blocking > 0 && ` · ${s.blocking} need fixing`}
        </p>
      )}
      {allStep1Approved && (
        <div className="flex flex-col gap-3 rounded-lg border border-success/40 bg-success/5 p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
          <p className="flex items-center gap-2">
            <CheckCircle2 className="size-4 text-success" aria-hidden /> All step 1 drafts approved.
            Ready to launch.
          </p>
          <Button asChild className="h-11 sm:h-9">
            <Link href={href(`campaigns/${campaign.id}/edit?step=review`)}>Go to launch</Link>
          </Button>
        </div>
      )}
      {canApprove && passingCount > 0 && (
        <div className="flex flex-col gap-3 rounded-lg border bg-card p-3 text-sm sm:flex-row sm:items-center sm:justify-between">
          <p>
            <span className="font-medium">{passingCount}</span> draft
            {passingCount === 1 ? ' has' : 's have'} no issues at all.
            {otherToReview > 0 && ` ${otherToReview} others need a look.`}
          </p>
          <Button
            className="h-11 w-full sm:h-9 sm:w-auto"
            onClick={() => setPassingOpen(true)}
            disabled={passing.isPending}
          >
            <CheckCircle2 aria-hidden /> Approve all that pass ({passingCount})
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={passingOpen}
        onOpenChange={setPassingOpen}
        title={`Approve ${passingCount} draft${passingCount === 1 ? '' : 's'}?`}
        consequence={`Approves every draft with no warnings, no blocking issue and nothing suspicious in its inputs. ${s?.withWarnings ?? 0} with warnings, ${s?.blocking ?? 0} blocked and ${s?.suspected ?? 0} flagged drafts stay for you to check. Approved drafts are sent on the campaign's schedule.`}
        confirmLabel={`Approve ${passingCount}`}
        destructive={false}
        pending={passing.isPending}
        onConfirm={() => passing.mutate(passingCount)}
      />
      {!canApprove && canApproveAny && (
        <FormMessage>
          Only the person who created this campaign, an Admin or the Owner can approve its drafts.
          You can still edit them.
        </FormMessage>
      )}
      <div className="flex flex-col gap-3 lg:flex-row lg:flex-wrap lg:items-center">
        <FilterPills
          label="Draft status"
          options={STATUS_FILTERS}
          value={status}
          onChange={(v) => filter(setStatus)((v || 'NEEDS_REVIEW') as DraftStatus)}
        />
        <div className="flex flex-wrap gap-2">
          {s && s.steps.length > 1 && (
            <Select
              value={stepId || 'all'}
              onValueChange={(v) => filter(setStepId)(v === 'all' ? '' : v)}
            >
              <SelectTrigger className="h-11 w-40 sm:h-9" aria-label="Step">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All steps</SelectItem>
                {s.steps.map((st) => (
                  <SelectItem key={st.stepId} value={st.stepId}>
                    Step {st.stepOrder} · {STEP_INTENT_LABELS[st.intent as StepIntent]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <Select
            value={tier || 'all'}
            onValueChange={(v) => filter(setTier)(v === 'all' ? '' : v)}
          >
            <SelectTrigger className="h-11 w-36 sm:h-9" aria-label="Lead tier">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All tiers</SelectItem>
              {TIER_OPTIONS.map((t) => (
                <SelectItem key={t} value={t}>
                  {t === 'UNSCORED' ? 'Not scored' : `Tier ${t}`}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {status === 'NEEDS_REVIEW' && (
            <Select
              value={issues || 'any'}
              onValueChange={(v) => filter(setIssues)(v === 'any' ? '' : (v as IssueFilter))}
            >
              <SelectTrigger className="h-11 w-40 sm:h-9" aria-label="Issues">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {ISSUE_FILTERS.map((f) => (
                  <SelectItem key={f.value || 'any'} value={f.value || 'any'}>
                    {f.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>
      </div>

      {list.isPending ? (
        <TableSkeleton rows={6} columns={2} />
      ) : list.isError ? (
        <ErrorPanel onRetry={() => void list.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={FileText}
          title={status === 'NEEDS_REVIEW' ? 'All caught up. No drafts waiting.' : 'No drafts here'}
          description={
            status === 'NEEDS_REVIEW'
              ? (s?.byStatus.PENDING_GENERATION ?? 0) > 0
                ? 'Drafts are still being written. They appear here as they finish.'
                : 'New drafts appear here when they are written.'
              : 'Drafts with this status will be listed here.'
          }
          action={
            s && s.toGenerate > 0 ? (
              <Button asChild className="h-11 sm:h-9">
                <Link href={href(`campaigns/${campaign.id}/edit?step=review`)}>
                  Generate drafts
                </Link>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
          <div className="hidden space-y-3 lg:block">
            {canApprove && status === 'NEEDS_REVIEW' && (
              <div className="flex items-center justify-between gap-2">
                <label className="flex items-center gap-2 text-sm">
                  <Checkbox
                    checked={rows.length > 0 && rows.every((r) => selected.has(r.id))}
                    onChange={(e) =>
                      setSelected(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())
                    }
                    aria-label="Select all loaded drafts"
                  />
                  {selected.size > 0 ? `${selected.size} selected` : 'Select all'}
                </label>
                <Button
                  size="sm"
                  disabled={approvable.length === 0 || bulk.isPending}
                  onClick={() => bulk.mutate(approvable)}
                >
                  {bulk.isPending && <Loader2 className="animate-spin" aria-hidden />}
                  Approve {approvable.length} selected
                </Button>
              </div>
            )}
            <ul aria-label="Drafts" className="max-h-[70dvh] space-y-1 overflow-y-auto pr-1">
              {rows.map((r) => (
                <DraftRow
                  key={r.id}
                  row={r}
                  active={currentDraftId === r.id}
                  selectable={canApprove && status === 'NEEDS_REVIEW'}
                  checked={selected.has(r.id)}
                  onCheck={(on) =>
                    setSelected((prev) => {
                      const next = new Set(prev);
                      if (on) next.add(r.id);
                      else next.delete(r.id);
                      return next;
                    })
                  }
                  onOpen={() => setCurrentId(r.id)}
                />
              ))}
            </ul>
            <LoadMore
              hasMore={list.hasNextPage}
              loading={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            />
          </div>
          {currentDraftId && (
            <DraftPane
              key={currentDraftId}
              draftId={currentDraftId}
              autonomyTemplate={campaign.autonomyLevel === 'L0'}
              creditsPerDraft={s?.creditsPerDraft ?? 1}
              canApprove={canApprove}
              canEdit={canEdit}
              position={position}
              count={rows.length}
              hasMore={list.hasNextPage}
              onNext={() => go(1)}
              onPrevious={() => go(-1)}
              onDone={advance}
              onChanged={refresh}
              onReplaced={(id) => {
                setCurrentId(id);
                refresh();
              }}
            />
          )}
        </div>
      )}
    </div>
  );
}

function DraftRow({
  row: r,
  active,
  selectable,
  checked,
  onCheck,
  onOpen,
}: {
  row: DraftListItem;
  active: boolean;
  selectable: boolean;
  checked: boolean;
  onCheck: (on: boolean) => void;
  onOpen: () => void;
}) {
  return (
    <li
      className={cn(
        'flex items-start gap-2 rounded-md border p-2',
        active ? 'border-foreground bg-muted/60' : 'border-transparent hover:bg-muted/40',
      )}
    >
      {selectable && (
        <Checkbox
          className="mt-1"
          checked={checked}
          onChange={(e) => onCheck(e.target.checked)}
          aria-label={`Select the draft for ${r.contact.fullName ?? 'this lead'}`}
        />
      )}
      <button
        type="button"
        onClick={onOpen}
        aria-current={active ? 'true' : undefined}
        className="min-w-0 flex-1 text-left"
      >
        <span className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-sm font-medium">
            {r.contact.fullName ?? 'Unnamed lead'}
          </span>
          {r.hasBlockingIssues ? (
            <CircleAlert className="size-4 shrink-0 text-destructive" aria-label="Needs fixing" />
          ) : r.warningCount > 0 ? (
            <AlertTriangle className="size-4 shrink-0 text-warning" aria-label="Has warnings" />
          ) : null}
        </span>
        <span className="block truncate text-xs text-muted-foreground">
          Step {r.step.stepOrder} · {r.contact.companyName ?? '—'}
        </span>
        <span className="block truncate text-xs">{r.subject || '…'}</span>
      </button>
    </li>
  );
}

/** Marks the lint excerpts in the text so the reviewer sees where each issue is (CAM-05). */
export function highlight(text: string, issues: LintIssue[]): ReactNode[] {
  const marks = issues
    .filter((i) => i.excerpt && i.excerpt.length > 0)
    .flatMap((i) => {
      const at = text.indexOf(i.excerpt!);
      return at < 0 ? [] : [{ at, end: at + i.excerpt!.length, block: i.severity === 'BLOCK' }];
    })
    .sort((a, b) => a.at - b.at);
  const out: ReactNode[] = [];
  let pos = 0;
  for (const m of marks) {
    if (m.at < pos) continue;
    if (m.at > pos) out.push(text.slice(pos, m.at));
    out.push(
      <mark
        key={m.at}
        className={cn(
          'rounded px-0.5 text-foreground',
          m.block ? 'bg-destructive/20' : 'bg-warning/25',
        )}
      >
        {text.slice(m.at, m.end)}
      </mark>,
    );
    pos = m.end;
  }
  if (pos < text.length) out.push(text.slice(pos));
  return out;
}

function DraftPane({
  draftId,
  autonomyTemplate,
  creditsPerDraft,
  canApprove,
  canEdit,
  position,
  count,
  hasMore,
  onNext,
  onPrevious,
  onDone,
  onChanged,
  onReplaced,
}: {
  draftId: string;
  autonomyTemplate: boolean;
  creditsPerDraft: number;
  canApprove: boolean;
  canEdit: boolean;
  position: number;
  count: number;
  hasMore: boolean;
  onNext: () => void;
  onPrevious: () => void;
  onDone: () => void;
  onChanged: () => void;
  onReplaced: (id: string) => void;
}) {
  const { base: wsBase } = useWorkspace();
  const qc = useQueryClient();
  const key = ['draft', draftId];
  const detail = useQuery({
    queryKey: key,
    queryFn: () => api(`${wsBase}/drafts/${draftId}`, DraftDetailSchema),
    refetchInterval: (q) => (q.state.data?.status === 'PENDING_GENERATION' ? 2000 : false),
  });
  const [editing, setEditing] = useState(false);
  const [regenerating, setRegenerating] = useState(false);
  const [rejecting, setRejecting] = useState(false);
  const d = detail.data;

  const onError = (e: unknown) => {
    if (e instanceof ApiError && e.code === 'PRECONDITION_FAILED') {
      toast.error('Someone else changed this draft. The latest version is shown.');
      void detail.refetch();
      return;
    }
    toast.error(errorMessage(e));
  };
  const approve = useMutation({
    mutationFn: (draft: DraftDetail) =>
      api(`${wsBase}/drafts/${draft.id}/approve`, DraftDetailSchema, {
        method: 'POST',
        headers: { 'if-match': `W/"${draft.rowVersion}"` },
      }),
    onSuccess: (next) => {
      qc.setQueryData(key, next);
      toast.success('Approved.');
      onDone();
    },
    onError,
  });
  const reject = useMutation({
    mutationFn: (draft: DraftDetail) =>
      api(`${wsBase}/drafts/${draft.id}/reject`, DraftDetailSchema, { method: 'POST' }),
    onSuccess: (next) => {
      qc.setQueryData(key, next);
      setRejecting(false);
      toast.success("Rejected. This lead won't be emailed.");
      onDone();
    },
    onError: (e) => {
      setRejecting(false);
      onError(e);
    },
  });

  const reviewable = d?.status === 'NEEDS_REVIEW' || d?.status === 'APPROVED';
  const mayApprove = canApprove && d?.status === 'NEEDS_REVIEW' && !d.hasBlockingIssues;
  const mayRegenerate =
    canEdit &&
    (d?.status === 'NEEDS_REVIEW' || d?.status === 'APPROVED' || d?.status === 'GENERATION_FAILED');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = reviewShortcut(e);
      if (!action) return;
      if (action === 'escape') {
        if (editing) setEditing(false);
        return;
      }
      if (editing) return;
      e.preventDefault();
      if (action === 'next') onNext();
      else if (action === 'previous') onPrevious();
      else if (action === 'approve' && mayApprove && d && !approve.isPending) approve.mutate(d);
      else if (action === 'edit' && canEdit && reviewable) setEditing(true);
      else if (action === 'regenerate' && mayRegenerate) setRegenerating(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [editing, onNext, onPrevious, mayApprove, d, approve, canEdit, reviewable, mayRegenerate]);

  if (detail.isPending) {
    return <div className="h-96 animate-pulse rounded-lg bg-muted" aria-label="Loading draft" />;
  }
  if (detail.isError || !d) {
    return <ErrorPanel onRetry={() => void detail.refetch()} />;
  }

  const blocking = d.lintIssues.filter((i) => i.severity === 'BLOCK');
  const warnings = d.lintIssues.filter((i) => i.severity === 'WARN');

  return (
    <article aria-label="Draft" className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 className="truncate text-base font-semibold">
            {d.contact.fullName ?? 'Unnamed lead'}
          </h2>
          <p className="truncate text-sm text-muted-foreground">
            {[d.contact.title, d.contact.companyName].filter(Boolean).join(' · ') || '—'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <ScoreBadge tier={d.lead.tier} score={d.lead.score} />
          <StatusBadge status={d.status} label={DRAFT_STATUS_LABELS[d.status]} />
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
        <span>
          Step {d.step.stepOrder} · {STEP_INTENT_LABELS[d.step.intent as StepIntent]}
          {d.origin === 'TEMPLATE' ? ' · from template' : ''} · version {d.version}
        </span>
        <span className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="icon"
            className="size-11 sm:size-8"
            aria-label="Previous draft (K)"
            disabled={position === 0}
            onClick={onPrevious}
          >
            <ChevronLeft aria-hidden />
          </Button>
          <span className="tabular">
            {position + 1} of {count}
            {hasMore ? '+' : ''}
          </span>
          <Button
            variant="ghost"
            size="icon"
            className="size-11 sm:size-8"
            aria-label="Next draft (J)"
            disabled={position >= count - 1 && !hasMore}
            onClick={onNext}
          >
            <ChevronRight aria-hidden />
          </Button>
        </span>
      </div>

      {d.status === 'PENDING_GENERATION' ? (
        <p className="flex items-center gap-2 rounded-lg border p-4 text-sm" role="status">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Writing this draft…
        </p>
      ) : d.status === 'GENERATION_FAILED' ? (
        <div className="space-y-3 rounded-lg border border-destructive/40 bg-destructive/5 p-4 text-sm">
          <p className="flex items-start gap-2">
            <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
            {DRAFT_FAILURE_LABELS[d.failureCode ?? ''] ?? DRAFT_FAILURE_LABELS.GENERATION_FAILED} No
            credit was used.
          </p>
          {mayRegenerate && (
            <Button className="h-11 sm:h-9" onClick={() => setRegenerating(true)}>
              <RefreshCw aria-hidden /> Retry
            </Button>
          )}
        </div>
      ) : editing ? (
        <DraftEditor
          draft={d}
          canApprove={canApprove}
          onCancel={() => setEditing(false)}
          onSaved={(next, approved) => {
            qc.setQueryData(key, next);
            setEditing(false);
            if (approved) onDone();
            else onChanged();
          }}
          onError={onError}
        />
      ) : (
        <div className="space-y-3 rounded-lg border p-4">
          <p className="text-sm">
            <span className="text-muted-foreground">Subject: </span>
            <span className="font-medium break-words">{highlight(d.subject, d.lintIssues)}</span>
          </p>
          <div className="text-sm leading-relaxed break-words whitespace-pre-wrap">
            {highlight(d.bodyText, d.lintIssues)}
          </div>
          {(d.editedAt || d.approvedAt) && (
            <p className="text-xs text-muted-foreground">
              {d.editedAt &&
                `Edited by ${d.editedBy?.name ?? 'a teammate'} ${formatDateTime(d.editedAt)}. `}
              {d.approvedAt &&
                `Approved by ${d.approvedBy?.name ?? 'a teammate'} ${formatDateTime(d.approvedAt)}.`}
            </p>
          )}
        </div>
      )}

      {d.lintIssues.length > 0 && !editing && (
        <section aria-label="Checks" className="space-y-2">
          {blocking.length > 0 && (
            <IssueList title="Fix before approving" tone="block" issues={blocking} />
          )}
          {warnings.length > 0 && (
            <IssueList title="Warnings (approving accepts them)" tone="warn" issues={warnings} />
          )}
        </section>
      )}

      {!editing && reviewable && (
        <div className="flex flex-col-reverse gap-2 sm:flex-row sm:flex-wrap sm:justify-end">
          {canApprove && (
            <Button
              variant="ghost"
              className="h-11 text-destructive-text sm:h-9"
              onClick={() => setRejecting(true)}
            >
              <UserX aria-hidden /> Don&apos;t email this lead
            </Button>
          )}
          {mayRegenerate && (
            <Button variant="outline" className="h-11 sm:h-9" onClick={() => setRegenerating(true)}>
              <RefreshCw aria-hidden /> Regenerate <Kbd>R</Kbd>
            </Button>
          )}
          {canEdit && (
            <Button variant="outline" className="h-11 sm:h-9" onClick={() => setEditing(true)}>
              <Pencil aria-hidden /> Edit <Kbd>E</Kbd>
            </Button>
          )}
          <Button variant="outline" className="h-11 sm:h-9 lg:hidden" onClick={onNext}>
            Skip
          </Button>
          {canApprove && d.status === 'NEEDS_REVIEW' && (
            <Button
              className="h-11 sm:h-9"
              disabled={!mayApprove || approve.isPending}
              onClick={() => approve.mutate(d)}
              title={d.hasBlockingIssues ? 'Fix the highlighted problems first' : undefined}
            >
              {approve.isPending ? (
                <Loader2 className="animate-spin" aria-hidden />
              ) : (
                <Check aria-hidden />
              )}
              Approve <Kbd>A</Kbd>
            </Button>
          )}
        </div>
      )}

      <FactsPanel draft={d} />
      <p className="hidden text-xs text-muted-foreground lg:block">
        Shortcuts: A approve · E edit · R regenerate · J next · K previous · Esc close the editor
      </p>

      <RegenerateDialog
        draft={d}
        open={regenerating}
        onOpenChange={setRegenerating}
        free={autonomyTemplate}
        credits={creditsPerDraft}
        onDone={(next) => {
          setRegenerating(false);
          onReplaced(next.id);
        }}
      />
      <ConfirmDialog
        open={rejecting}
        onOpenChange={setRejecting}
        title="Don't email this lead?"
        consequence={`${d.contact.fullName ?? 'This lead'} is taken out of this campaign: no step will be sent to them. To try a different email instead, use Regenerate.`}
        confirmLabel="Don't email"
        pending={reject.isPending}
        onConfirm={() => reject.mutate(d)}
      />
    </article>
  );
}

function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="ml-1 hidden rounded border px-1 font-mono text-[10px] text-muted-foreground lg:inline">
      {children}
    </kbd>
  );
}

function IssueList({
  title,
  tone,
  issues,
}: {
  title: string;
  tone: 'block' | 'warn';
  issues: LintIssue[];
}) {
  const Icon = tone === 'block' ? CircleAlert : AlertTriangle;
  return (
    <div
      className={cn(
        'space-y-1 rounded-lg border p-3 text-sm',
        tone === 'block'
          ? 'border-destructive/40 bg-destructive/5'
          : 'border-warning/40 bg-warning/5',
      )}
    >
      <p className="font-medium">{title}</p>
      <ul className="space-y-1">
        {issues.map((i, n) => (
          <li key={`${i.code}-${n}`} className="flex items-start gap-2">
            <Icon
              className={cn(
                'mt-0.5 size-4 shrink-0',
                tone === 'block' ? 'text-destructive' : 'text-warning',
              )}
              aria-hidden
            />
            <span className="min-w-0 break-words">
              {i.message}
              {i.excerpt && <span className="text-muted-foreground"> “{i.excerpt}”</span>}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The facts the draft used and where each came from (CAM-04 AC2). */
function FactsPanel({ draft }: { draft: DraftDetail }) {
  return (
    <section aria-label="Facts used" className="space-y-2 rounded-lg border p-3">
      <p className="text-sm font-medium">Facts used</p>
      {draft.factsUsed.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          {draft.origin === 'TEMPLATE'
            ? 'Templates use only merge fields.'
            : 'This draft uses no researched facts.'}
        </p>
      ) : (
        <ul className="space-y-2">
          {draft.factsUsed.map((f) => (
            <li key={f.id} className="text-sm">
              <p className="break-words">{f.statement}</p>
              <a
                href={f.sourceUrl}
                target="_blank"
                rel="noopener noreferrer nofollow"
                className="inline-flex min-h-11 items-center gap-1 text-xs text-muted-foreground underline-offset-4 hover:underline sm:min-h-0"
              >
                {f.sourceTitle ?? safeHost(f.sourceUrl)}
                <ExternalLink className="size-3" aria-hidden />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {draft.instructions && (
        <p className="text-xs text-muted-foreground">Instruction used: {draft.instructions}</p>
      )}
    </section>
  );
}

function safeHost(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function DraftEditor({
  draft,
  canApprove,
  onCancel,
  onSaved,
  onError,
}: {
  draft: DraftDetail;
  canApprove: boolean;
  onCancel: () => void;
  onSaved: (next: DraftDetail, approved: boolean) => void;
  onError: (e: unknown) => void;
}) {
  const { base } = useWorkspace();
  const [subject, setSubject] = useState(draft.subject);
  const [body, setBody] = useState(draft.bodyText);
  const [errors, setErrors] = useState<{ subject?: string; bodyText?: string }>({});
  const save = useMutation({
    mutationFn: (approve: boolean) => {
      const parsed = EditDraftRequestSchema.safeParse({ subject, bodyText: body, approve });
      if (!parsed.success) {
        const out: { subject?: string; bodyText?: string } = {};
        for (const i of parsed.error.issues) {
          const k = i.path[0] as 'subject' | 'bodyText';
          out[k] ??= i.message;
        }
        setErrors(out);
        return Promise.reject(new Error('invalid'));
      }
      setErrors({});
      return api(`${base}/drafts/${draft.id}`, DraftDetailSchema, {
        method: 'PATCH',
        body: parsed.data,
        headers: { 'if-match': `W/"${draft.rowVersion}"` },
      });
    },
    onSuccess: (next, approve) => {
      if (next.hasBlockingIssues) {
        toast.warning('Saved. Some problems still need fixing before it can be approved.');
      } else toast.success(approve ? 'Saved and approved.' : 'Saved.');
      onSaved(next, approve && next.status === 'APPROVED');
    },
    onError: (e) => {
      if (e instanceof Error && e.message === 'invalid') return;
      onError(e);
    },
  });
  const words = useMemo(() => body.trim().split(/\s+/).filter(Boolean).length, [body]);
  return (
    <form
      method="post"
      className="space-y-3 rounded-lg border p-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(false);
      }}
    >
      <Field label="Subject" error={errors.subject}>
        {(p) => (
          <Input
            {...p}
            value={subject}
            maxLength={MAX_DRAFT_SUBJECT}
            onChange={(e) => setSubject(e.target.value)}
            className="h-11 sm:h-9"
            autoFocus
          />
        )}
      </Field>
      <Field label="Email" error={errors.bodyText} hint={`${words} words (150 at most)`}>
        {(p) => (
          <Textarea
            {...p}
            value={body}
            maxLength={MAX_DRAFT_BODY}
            onChange={(e) => setBody(e.target.value)}
            className="min-h-64"
          />
        )}
      </Field>
      <p className="text-xs text-muted-foreground">
        Saving checks the email again. The unsubscribe footer is added when it is sent.
      </p>
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="ghost" className="h-11 sm:h-9" onClick={onCancel}>
          Cancel <Kbd>Esc</Kbd>
        </Button>
        <Button
          type="submit"
          variant={canApprove ? 'outline' : 'default'}
          className="h-11 sm:h-9"
          disabled={save.isPending}
        >
          {save.isPending && save.variables === false && (
            <Loader2 className="animate-spin" aria-hidden />
          )}
          Save
        </Button>
        {canApprove && (
          <Button
            type="button"
            className="h-11 sm:h-9"
            disabled={save.isPending}
            onClick={() => save.mutate(true)}
          >
            {save.isPending && save.variables === true && (
              <Loader2 className="animate-spin" aria-hidden />
            )}
            Save and approve
          </Button>
        )}
      </div>
    </form>
  );
}

function RegenerateDialog({
  draft,
  open,
  onOpenChange,
  free,
  credits,
  onDone,
}: {
  draft: DraftDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  free: boolean;
  credits: number;
  onDone: (next: DraftDetail) => void;
}) {
  const { base } = useWorkspace();
  const [instructions, setInstructions] = useState('');
  const regenerate = useMutation({
    mutationFn: () =>
      api(`${base}/drafts/${draft.id}/regenerate`, DraftDetailSchema, {
        method: 'POST',
        body: free ? {} : { instructions: instructions.trim() || null },
        headers: { 'idempotency-key': idempotencyKey() },
      }),
    onSuccess: (next) => {
      setInstructions('');
      toast.success('Writing a new version…');
      onDone(next);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {draft.status === 'GENERATION_FAILED' ? 'Try again?' : 'Write a new version?'}
          </DialogTitle>
          <DialogDescription>
            {free
              ? 'The template is filled in again for this lead. Templates use no credits.'
              : `A new version replaces this one. It uses ${credits} credit${credits === 1 ? '' : 's'}; nothing is charged if it can't be written or still needs fixing.`}
          </DialogDescription>
        </DialogHeader>
        {!free && (
          <Field label="What should change? (optional)">
            {(p) => (
              <Textarea
                {...p}
                value={instructions}
                maxLength={MAX_REGENERATE_INSTRUCTION}
                onChange={(e) => setInstructions(e.target.value)}
                placeholder="For example: shorter, and lead with their new clinic."
                className="min-h-20"
              />
            )}
          </Field>
        )}
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button onClick={() => regenerate.mutate()} disabled={regenerate.isPending}>
            {regenerate.isPending && <Loader2 className="animate-spin" aria-hidden />}
            {free ? 'Fill again' : `Regenerate (${credits} credit${credits === 1 ? '' : 's'})`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
