'use client';

// Draft review queue (PRD APR-01, CAM-04, CAM-05; ADR-0058): a list of a campaign's drafts with
// filters next to the open draft. Lint issues are inline (blocking ones highlighted), the facts
// the draft used are listed with their sources. Keyboard: A approve, E edit, R regenerate,
// J/K next/previous, Esc closes the editor. Below `lg` it becomes one card at a time.
import {
  type DraftDetail,
  DraftDetailSchema,
  EditDraftRequestSchema,
  MAX_DRAFT_BODY,
  MAX_DRAFT_SUBJECT,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Input, Textarea } from '@lga/ui/components/input';
import { useMutation } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Field } from '@/components/forms';
import { OnlineButton } from '@/components/states';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';
import { Kbd } from './kbd';

export function DraftEditor({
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
          <OnlineButton
            type="button"
            className="h-11 sm:h-9"
            disabled={save.isPending}
            onClick={() => save.mutate(true)}
          >
            {save.isPending && save.variables === true && (
              <Loader2 className="animate-spin" aria-hidden />
            )}
            Save and approve
          </OnlineButton>
        )}
      </div>
    </form>
  );
}
