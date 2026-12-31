'use client';

// Answering a reply (PRD INB-04, INB-05, ADR-0066). The suggestion is put into the box as text to
// edit and never over something the person typed; nothing is sent without a click. The text stays
// in this browser tab until it was sent.
import {
  type ConversationDetail,
  type PendingReply,
  PendingReplySchema,
  REPLY_MAX_CHARS,
  type ReplyBlockReason,
  type ReplyFailureCode,
  type SuggestionFailureCode,
  SuggestionStateSchema,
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
import { Textarea } from '@lga/ui/components/input';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, Loader2, Send, Sparkles } from 'lucide-react';
import Link from 'next/link';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { Field } from '@/components/forms';
import { OnlineButton } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useCan, useWorkspace } from '@/lib/workspace-context';

const BLOCKED: Record<ReplyBlockReason, { text: string; link?: { label: string; path: string } }> =
  {
    SENDING_OFF: { text: 'Sending email is switched off right now, so replies cannot go out.' },
    WORKSPACE_BLOCKED: {
      text: 'This workspace cannot send email right now.',
      link: { label: 'Open billing', path: 'billing' },
    },
    SUPPRESSED: {
      text: 'This person is on your suppression list, so we cannot email them.',
      link: { label: 'Open compliance settings', path: 'settings/compliance' },
    },
    MAILBOX_NOT_CONNECTED: {
      text: 'The mailbox of this conversation is not connected. Replies always leave from the mailbox that received them.',
      link: { label: 'Reconnect the mailbox', path: 'integrations' },
    },
    NO_INBOUND: { text: 'There is no message to answer in this conversation.' },
  };

const FAILED: Record<ReplyFailureCode, string> = {
  SENDING_OFF: 'sending email was switched off',
  WORKSPACE_BLOCKED: 'this workspace cannot send email right now',
  SUPPRESSED: 'this person is on your suppression list',
  MAILBOX_NOT_CONNECTED: 'the mailbox was not connected',
  NO_INBOUND: 'there was no message to answer',
  MAILBOX_LIMIT: 'the mail provider limits this mailbox for now',
  SEND_FAILED: 'the mail server did not accept it',
  NOT_DELIVERED: 'it never left your mailbox',
  BOUNCED: 'the address does not exist any more',
  SOFT_BOUNCED: 'the other mail server refused it for now',
  EXPIRED: 'it waited for more than a day',
};
export const failureText = (code: ReplyFailureCode | null) => FAILED[code ?? 'SEND_FAILED'];

const NO_SUGGESTION: Record<SuggestionFailureCode, string> = {
  NO_CREDITS: 'No suggestion: your credits are used up. You can still write the reply yourself.',
  AI_UNAVAILABLE: 'The suggestion could not be written right now. No credit was used.',
  NOT_USABLE: 'No usable suggestion for this message. No credit was used.',
};

interface LocalDraft {
  text: string;
  /** The suggestion that is in (or was removed from) the box: never inserted twice. */
  suggestionId: string | null;
}
const EMPTY: LocalDraft = { text: '', suggestionId: null };
const storageKey = (conversationId: string, messageId: string) =>
  `lga_reply_${conversationId}_${messageId}`;

function readDraft(key: string): LocalDraft {
  try {
    const raw = window.sessionStorage.getItem(key);
    const v = raw ? (JSON.parse(raw) as Partial<LocalDraft>) : null;
    return v && typeof v.text === 'string'
      ? { text: v.text, suggestionId: v.suggestionId ?? null }
      : EMPTY;
  } catch {
    return EMPTY;
  }
}
function keepDraft(key: string, draft: LocalDraft | null) {
  try {
    if (draft) window.sessionStorage.setItem(key, JSON.stringify(draft));
    else window.sessionStorage.removeItem(key);
  } catch {
    // Private mode or full storage: the text is still in the box.
  }
}

/** Puts a reply that did not go out back into the box, under anything typed since. */
export function reuseText(conversationId: string, messageId: string, text: string) {
  const key = storageKey(conversationId, messageId);
  const { text: typed, suggestionId } = readDraft(key);
  keepDraft(key, { text: typed.trim() ? `${typed.trimEnd()}\n\n${text}` : text, suggestionId });
}

function useSuggestion(data: ConversationDetail, messageId: string, canReply: boolean) {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  const path = `${base}/conversations/${data.id}/suggestion`;
  const key = ['ws', membership.workspace.id, 'suggestion', data.id, messageId];
  const state = useQuery({
    queryKey: key,
    queryFn: () => api(path, SuggestionStateSchema),
    enabled: canReply && data.replyBlock === null,
    refetchInterval: (q) => (q.state.data?.suggestion?.status === 'PENDING' ? 1_500 : false),
  });
  const request = useMutation({
    mutationFn: (body: { again: boolean; instruction?: string }) =>
      api(path, SuggestionStateSchema, {
        method: 'POST',
        body: { messageId, ...body },
        headers: { 'idempotency-key': idempotencyKey() },
      }),
    onSuccess: (next) => qc.setQueryData(key, next),
    // The automatic one fails quietly: writing by hand always works.
    onError: (e, { again }) => {
      if (again) toast.error(errorMessage(e));
    },
  });
  const { mutate } = request;
  const asked = useRef(false);
  const auto = data.autoSuggest && canReply;
  useEffect(() => {
    if (!auto || asked.current) return;
    asked.current = true;
    mutate({ again: false });
  }, [auto, mutate]);
  const suggestion = state.data?.suggestion ?? null;
  return {
    suggestion: suggestion?.messageId === messageId ? suggestion : null,
    writing: request.isPending || suggestion?.status === 'PENDING',
    ask: (instruction: string) =>
      mutate({ again: true, ...(instruction.trim() ? { instruction: instruction.trim() } : {}) }),
  };
}

export function Composer({
  data,
  boxRef,
}: {
  data: ConversationDetail;
  boxRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const canReply = useCan('inbox.reply');
  const { href } = useWorkspace();
  if (!canReply)
    return (
      <p className="border-t p-3 text-sm text-muted-foreground">
        You can read this conversation. Ask an Admin for a role that can reply.
      </p>
    );
  if (data.replyBlock || !data.replyTo) {
    const { text, link } = BLOCKED[data.replyBlock ?? 'NO_INBOUND'];
    return (
      <div
        role="status"
        className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t p-3 text-sm"
      >
        <p className="min-w-0 flex-1 basis-56">
          <CircleAlert className="mr-1.5 inline size-4 text-warning-text" aria-hidden />
          {text}
        </p>
        {link && (
          <Button asChild variant="outline" size="sm" className="min-h-11 sm:min-h-8">
            <Link href={href(link.path)}>{link.label}</Link>
          </Button>
        )}
      </div>
    );
  }
  // A new message starts a new answer.
  return (
    <OpenComposer key={data.replyTo.messageId} data={data} to={data.replyTo} boxRef={boxRef} />
  );
}

function OpenComposer({
  data,
  to,
  boxRef,
}: {
  data: ConversationDetail;
  to: { messageId: string; email: string };
  boxRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  const key = storageKey(data.id, to.messageId);
  const [draft, setDraft] = useState<LocalDraft>(() => readDraft(key));
  const [asking, setAsking] = useState(false);
  useEffect(() => keepDraft(key, draft.text || draft.suggestionId ? draft : null), [key, draft]);
  const { suggestion, writing, ask } = useSuggestion(data, to.messageId, true);
  const waiting = data.pendingReplies.some((r) => r.status === 'QUEUED');

  const ready =
    suggestion?.status === 'READY' && suggestion.bodyText && suggestion.id !== draft.suggestionId
      ? { id: suggestion.id, text: suggestion.bodyText }
      : null;
  // Into an empty box only. Typed text is never replaced without a click.
  if (ready && !draft.text.trim() && !waiting)
    setDraft({ text: ready.text, suggestionId: ready.id });

  // One key per text: a repeated click or a lost answer never makes a second email.
  const intent = useRef<{ text: string; key: string } | null>(null);
  const send = useMutation({
    mutationFn: (bodyText: string) => {
      if (intent.current?.text !== bodyText)
        intent.current = { text: bodyText, key: idempotencyKey() };
      return api(`${base}/conversations/${data.id}/replies`, PendingReplySchema, {
        method: 'POST',
        body: { messageId: to.messageId, bodyText },
        headers: { 'idempotency-key': intent.current.key },
      });
    },
    onSuccess: (reply) => {
      intent.current = null;
      setDraft({ text: '', suggestionId: draft.suggestionId });
      qc.setQueryData<ConversationDetail>(
        ['ws', membership.workspace.id, 'conversation', data.id],
        (d) => (d ? { ...d, autoSuggest: false, pendingReplies: [reply, ...d.pendingReplies] } : d),
      );
    },
    onError: (e) => {
      toast.error(errorMessage(e));
      // The reason may be new (suppressed, disconnected): show it instead of the box.
      void qc.invalidateQueries({
        queryKey: ['ws', membership.workspace.id, 'conversation', data.id],
      });
    },
  });
  const text = draft.text.trim();
  const fromSuggestion = suggestion?.id === draft.suggestionId && text !== '';

  return (
    <form
      method="post"
      className="space-y-2 border-t bg-card p-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (text && !send.isPending && !waiting && navigator.onLine) send.mutate(text);
      }}
    >
      <p className="text-xs break-words text-muted-foreground">
        To {to.email} · from {data.mailbox.emailAddress}
      </p>
      <Textarea
        ref={boxRef}
        aria-label="Reply"
        placeholder={
          writing ? 'Writing a suggestion… You can also start typing.' : 'Write a reply…'
        }
        value={draft.text}
        maxLength={REPLY_MAX_CHARS}
        onChange={(e) => setDraft({ ...draft, text: e.target.value })}
        className="max-h-[40dvh] min-h-28"
      />
      <div aria-live="polite" className="text-xs text-muted-foreground empty:hidden">
        {writing ? (
          <span className="inline-flex items-center gap-1.5">
            <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden /> Writing a
            suggestion (1 credit)…
          </span>
        ) : ready && text ? (
          <span className="flex flex-wrap items-center gap-2">
            A suggestion is ready. Your own text is still in the box.
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-8"
              onClick={() => setDraft({ text: ready.text, suggestionId: ready.id })}
            >
              Use it instead
            </Button>
          </span>
        ) : suggestion?.status === 'FAILED' ? (
          NO_SUGGESTION[suggestion.failureCode ?? 'NOT_USABLE']
        ) : fromSuggestion ? (
          'Suggested by AI. Check it before you send it.'
        ) : null}
      </div>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          className="h-11 sm:h-9"
          disabled={writing || waiting}
          onClick={() => setAsking(true)}
        >
          <Sparkles aria-hidden /> {suggestion ? 'Write another' : 'Suggest reply'}
        </Button>
        <OnlineButton
          type="submit"
          className="h-11 sm:h-9"
          disabled={!text || send.isPending || waiting}
        >
          {send.isPending || waiting ? (
            <Loader2 className="motion-safe:animate-spin" aria-hidden />
          ) : (
            <Send aria-hidden />
          )}
          {send.isPending || waiting ? 'Sending…' : 'Send reply'}
        </OnlineButton>
      </div>
      {asking && (
        <AskDialog
          again={suggestion !== null}
          onClose={() => setAsking(false)}
          onAsk={(instruction) => {
            setAsking(false);
            ask(instruction);
          }}
        />
      )}
    </form>
  );
}

function AskDialog({
  again,
  onClose,
  onAsk,
}: {
  again: boolean;
  onClose: () => void;
  onAsk: (instruction: string) => void;
}) {
  const [instruction, setInstruction] = useState('');
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{again ? 'Write another suggestion' : 'Suggest a reply'}</DialogTitle>
          <DialogDescription>
            Uses 1 credit, only when a usable text is written. You can edit it before you send it.
          </DialogDescription>
        </DialogHeader>
        <Field label="What should it say? (optional)">
          {(p) => (
            <Textarea
              {...p}
              value={instruction}
              maxLength={500}
              placeholder="For example: shorter, and offer a call next week"
              onChange={(e) => setInstruction(e.target.value)}
            />
          )}
        </Field>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button type="button" onClick={() => onAsk(instruction)}>
            Write it (1 credit)
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Replies on their way, and the ones that did not go out. */
export function PendingReplies({
  replies,
  onReuse,
}: {
  replies: PendingReply[];
  onReuse: ((text: string) => void) | null;
}) {
  return replies.map((r) => (
    <li key={r.id} className="ml-auto max-w-[85%] rounded-lg border border-dashed bg-muted/50 p-3">
      <p role="status" className="mb-1 text-xs text-muted-foreground">
        {r.status === 'QUEUED' ? (
          <span className="inline-flex items-center gap-1.5">
            <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden /> Sending…
          </span>
        ) : (
          <span className="text-destructive-text">Not sent: {failureText(r.reasonCode)}.</span>
        )}
      </p>
      <p className="text-sm break-words whitespace-pre-wrap">{r.bodyText ?? '(text removed)'}</p>
      {r.status !== 'QUEUED' && r.bodyText && onReuse && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="mt-2 min-h-11 sm:min-h-8"
          onClick={() => onReuse(r.bodyText!)}
        >
          Edit and send again
        </Button>
      )}
    </li>
  ));
}
