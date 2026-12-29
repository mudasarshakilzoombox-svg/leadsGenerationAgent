'use client';

// What a reply means and what was done because of it (PRD INB-02, INB-03, ADR-0065): category
// with confidence, the summary, what the classifier read, the automatic actions, and the menu
// that corrects or confirms the category.
import {
  type ConversationDetail,
  ConversationDetailSchema,
  REPLY_CATEGORIES,
  REPLY_CATEGORY_LABELS,
  type ReplyAction,
  type ReplyCategory,
  type ReplyClassificationView,
  TaskSchema,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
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
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from '@lga/ui/components/dropdown-menu';
import { cn } from '@lga/ui/lib/utils';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, CircleHelp, Loader2, Reply, Sparkles, UserRound } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { StatusBadge } from '@/components/data';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { formatDate, formatDateTime, humanize } from '@/lib/format';
import { useCan, useWorkspace } from '@/lib/workspace-context';

export function ReplyCategoryBadge({ category }: { category: string }) {
  return (
    <StatusBadge
      status={category}
      label={REPLY_CATEGORY_LABELS[category as ReplyCategory] ?? undefined}
    />
  );
}

export function NeedsReviewBadge() {
  return <StatusBadge status="NEEDS_REVIEW" label="Needs review" />;
}

/** One automatic action in plain words. */
export function describeReplyAction(action: ReplyAction): string {
  switch (action.type) {
    case 'SEQUENCE_STOPPED':
      return 'Follow-up emails stopped';
    case 'SEQUENCE_PAUSED':
      return `Follow-up emails paused until ${formatDate(action.until)}`;
    case 'SUPPRESSED':
      return 'Unsubscribed: this person will not be emailed again';
    case 'BOUNCE_RECORDED':
      return 'Bounce recorded';
    case 'LEAD_STAGE':
      return `Lead marked as ${humanize(action.to).toLowerCase()}`;
    case 'TASK_CREATED':
      return action.task === 'RESPOND_TO_REPLY'
        ? 'Reminder to answer created'
        : 'Marked for a person to check';
  }
}

function useConversationCache(conversationId: string) {
  const { membership } = useWorkspace();
  const qc = useQueryClient();
  const root = ['ws', membership.workspace.id];
  const key = [...root, 'conversation', conversationId];
  return {
    replace: (next: ConversationDetail) => qc.setQueryData(key, next),
    refetch: () => qc.invalidateQueries({ queryKey: key }),
    /** Lists, leads and counts elsewhere show the category or the stage too. */
    refreshOthers: () =>
      qc.invalidateQueries({ queryKey: root, predicate: (q) => q.queryKey[2] !== 'conversation' }),
  };
}

function CategoryMenu({
  current,
  pending,
  onPick,
}: {
  current: ReplyCategory;
  pending: boolean;
  onPick: (category: ReplyCategory) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={pending}>
          {pending && <Loader2 className="motion-safe:animate-spin" aria-hidden />}
          Change category <ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>This reply is…</DropdownMenuLabel>
        {REPLY_CATEGORIES.filter((c) => c !== current).map((c) => (
          <DropdownMenuItem
            key={c}
            variant={c === 'UNSUBSCRIBE' ? 'destructive' : 'default'}
            onSelect={() => onPick(c)}
          >
            {REPLY_CATEGORY_LABELS[c]}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The classification of one inbound message, shown right under it. */
export function ReplyCard({
  conversationId,
  messageId,
  classification: c,
}: {
  conversationId: string;
  messageId: string;
  classification: ReplyClassificationView;
}) {
  const { base } = useWorkspace();
  const canOverride = useCan('classifications.override');
  const cache = useConversationCache(conversationId);
  const [confirming, setConfirming] = useState(false);
  const save = useMutation({
    mutationFn: (category: ReplyCategory) =>
      api(
        `${base}/conversations/${conversationId}/messages/${messageId}/classification`,
        ConversationDetailSchema,
        { method: 'PATCH', body: { category } },
      ),
    onSuccess: (next, category) => {
      setConfirming(false);
      cache.replace(next);
      void cache.refreshOthers();
      toast.success(
        category === c.category
          ? 'Category confirmed.'
          : `Category changed to ${REPLY_CATEGORY_LABELS[category].toLowerCase()}.`,
      );
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const { referral, questions } = c.extracted;
  const suppressed = c.actions.some((a) => a.type === 'SUPPRESSED');

  return (
    <section
      aria-label="What this reply means"
      className="mt-2 max-w-[85%] space-y-3 rounded-lg border bg-muted/30 p-3 text-sm max-sm:max-w-full"
    >
      <div className="flex flex-wrap items-center gap-2">
        <ReplyCategoryBadge category={c.category} />
        {c.needsReview && <NeedsReviewBadge />}
        <span className="text-xs text-muted-foreground">
          {c.overriddenAt
            ? c.originalCategory
              ? `Changed by a person on ${formatDate(c.overriddenAt)} (was ${REPLY_CATEGORY_LABELS[c.originalCategory].toLowerCase()})`
              : `Confirmed by a person on ${formatDate(c.overriddenAt)}`
            : c.source === 'AI'
              ? `${Math.round(c.confidence * 100)}% confidence`
              : 'Detected automatically, without AI'}
        </span>
      </div>

      {c.summary && (
        <p className="break-words">
          <Sparkles className="mr-1.5 inline size-3.5 text-brand" aria-hidden />
          <span className="sr-only">AI summary: </span>
          {c.summary}
        </p>
      )}
      {c.injectionSuspected && (
        <p className="text-warning-text">
          This reply contains text that looks written to steer the AI. Read it yourself before you
          act on it.
        </p>
      )}
      {referral && (referral.name || referral.email) && (
        <p className="break-words">
          <UserRound className="mr-1.5 inline size-3.5 text-muted-foreground" aria-hidden />
          Points to {[referral.name, referral.email].filter(Boolean).join(', ')}
        </p>
      )}
      {questions.length > 0 && (
        <div>
          <p className="font-medium">
            <CircleHelp className="mr-1.5 inline size-3.5 text-muted-foreground" aria-hidden />
            They ask
          </p>
          <ul className="mt-1 list-disc space-y-1 pl-9 break-words">
            {questions.map((q, i) => (
              <li key={`${i}-${q}`}>{q}</li>
            ))}
          </ul>
        </div>
      )}

      {c.actions.length > 0 && (
        <ol className="space-y-1" aria-label="What was done">
          {c.actions.map((a, i) => (
            <li key={`${a.type}-${a.at}-${i}`} className="flex items-start gap-2">
              <Check
                className={cn(
                  'mt-0.5 size-4 shrink-0',
                  a.undoneAt ? 'text-muted-foreground' : 'text-success',
                )}
                aria-hidden
              />
              <span className="min-w-0">
                <span className={cn(a.undoneAt && 'line-through')}>{describeReplyAction(a)}</span>{' '}
                <span className="text-xs text-muted-foreground">
                  {formatDateTime(a.at)}
                  {a.undoneAt && ` · taken back on ${formatDate(a.undoneAt)}`}
                </span>
              </span>
            </li>
          ))}
        </ol>
      )}

      {canOverride && (
        <div className="flex flex-wrap gap-2">
          {c.needsReview && (
            <Button
              size="sm"
              className="min-h-11 sm:min-h-8"
              disabled={save.isPending}
              onClick={() =>
                c.category === 'UNSUBSCRIBE' && !suppressed
                  ? setConfirming(true)
                  : save.mutate(c.category)
              }
            >
              <Check aria-hidden /> Looks right
            </Button>
          )}
          <CategoryMenu
            current={c.category}
            pending={save.isPending}
            onPick={(category) =>
              category === 'UNSUBSCRIBE' ? setConfirming(true) : save.mutate(category)
            }
          />
        </div>
      )}
      <Dialog open={confirming} onOpenChange={setConfirming}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Unsubscribe this person?</DialogTitle>
            <DialogDescription>
              They are removed from every campaign and added to your suppression list. You cannot
              undo this, also not by changing the category later.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={save.isPending}
              onClick={() => save.mutate('UNSUBSCRIBE')}
            >
              {save.isPending && <Loader2 className="motion-safe:animate-spin" aria-hidden />}
              Unsubscribe
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** The open "answer this reply" task of a conversation (INB-03). */
export function RespondTaskBar({
  conversationId,
  taskId,
}: {
  conversationId: string;
  taskId: string;
}) {
  const { base } = useWorkspace();
  const canReply = useCan('inbox.reply');
  const cache = useConversationCache(conversationId);
  const finish = useMutation({
    mutationFn: () =>
      api(`${base}/tasks/${taskId}`, TaskSchema, { method: 'PATCH', body: { status: 'DONE' } }),
    onSuccess: () => {
      void cache.refetch();
      void cache.refreshOthers();
      toast.success('Marked as done.');
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-brand-soft px-4 py-2 text-sm">
      <p>
        <Reply className="mr-1.5 inline size-4 text-brand" aria-hidden />
        This reply is waiting for your answer.
      </p>
      {canReply ? (
        <Button
          variant="outline"
          size="sm"
          className="min-h-11 sm:min-h-8"
          disabled={finish.isPending}
          onClick={() => finish.mutate()}
        >
          {finish.isPending ? (
            <Loader2 className="motion-safe:animate-spin" aria-hidden />
          ) : (
            <Check aria-hidden />
          )}
          Mark done
        </Button>
      ) : (
        <Badge variant="outline">Open</Badge>
      )}
    </div>
  );
}
