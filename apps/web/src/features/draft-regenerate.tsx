'use client';

// Draft review queue (PRD APR-01, CAM-04, CAM-05; ADR-0058): a list of a campaign's drafts with
// filters next to the open draft. Lint issues are inline (blocking ones highlighted), the facts
// the draft used are listed with their sources. Keyboard: A approve, E edit, R regenerate,
// J/K next/previous, Esc closes the editor. Below `lg` it becomes one card at a time.
import { type DraftDetail, DraftDetailSchema, MAX_REGENERATE_INSTRUCTION } from '@lga/contracts';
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
import { useMutation } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { Field } from '@/components/forms';
import { api, idempotencyKey } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';

export function RegenerateDialog({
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
