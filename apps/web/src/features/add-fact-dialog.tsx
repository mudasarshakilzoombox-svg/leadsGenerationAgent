'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import {
  type CompanyFacts,
  CompanyFactsSchema,
  FACT_STATEMENT_MAX,
  RESEARCH_FACT_TYPES,
  type ResearchFactType,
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
import { Input, Textarea } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { api, idempotencyKey } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';
import { TYPE_LABEL } from './fact-labels';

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

export function AddFactDialog({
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
