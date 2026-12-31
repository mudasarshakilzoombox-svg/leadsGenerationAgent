'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { LeadListSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Input } from '@lga/ui/components/input';
import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';

// ------------------------------------------------------------------ lead lists (SCO-05 basics)

const listForm = z.object({
  name: z.string().trim().min(1, 'Enter a list name.').max(100),
  description: z.string().trim().max(500),
});
type ListForm = z.infer<typeof listForm>;

export function LeadListDialog({
  open,
  onOpenChange,
  list,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  list?: { id: string; name: string; description: string | null };
}) {
  const { base, href, membership } = useWorkspace();
  const router = useRouter();
  const qc = useQueryClient();
  const form = useForm<ListForm>({
    resolver: zodResolver(listForm),
    mode: 'onBlur',
    values: { name: list?.name ?? '', description: list?.description ?? '' },
  });
  const errors = form.formState.errors;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{list ? 'Rename list' : 'New lead list'}</DialogTitle>
          <DialogDescription>Lists group leads so you can enroll them together.</DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={form.handleSubmit(async (v) => {
            try {
              const saved = await api(
                list ? `${base}/lead-lists/${list.id}` : `${base}/lead-lists`,
                LeadListSchema,
                {
                  method: list ? 'PATCH' : 'POST',
                  body: { name: v.name, description: v.description || null },
                },
              );
              void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
              toast.success(list ? 'List saved.' : 'List created.');
              onOpenChange(false);
              form.reset();
              if (list) router.refresh();
              else router.push(href(`lead-lists/${saved.id}`));
            } catch (error) {
              applyApiError(error, form.setError, ['name', 'description']);
            }
          })}
        >
          <Field label="Name" error={errors.name?.message}>
            {(p) => <Input {...p} maxLength={100} {...form.register('name')} />}
          </Field>
          <Field label="Description (optional)" error={errors.description?.message}>
            {(p) => <Input {...p} maxLength={500} {...form.register('description')} />}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={form.formState.isSubmitting}>
              {list ? 'Save' : 'Create list'}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
