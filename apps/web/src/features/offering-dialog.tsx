'use client';

// PRD BIZ-04 AC1 (P1.2): add, edit, archive and reorder offerings. Reorder and archive are
// low-risk toggles, so they update optimistically and roll back on error; edits use a dialog form.
import { zodResolver } from '@hookform/resolvers/zod';
import { type OfferingSummary, OfferingSummarySchema } from '@lga/contracts';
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
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { api } from '@/lib/api/client';

const lines = (value: string) =>
  value
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

const OfferingFormSchema = z.object({
  name: z.string().trim().min(1, 'Enter the offering name.').max(120),
  type: z.enum(['PRODUCT', 'SERVICE']),
  description: z.string().max(600, 'Keep the description under 600 characters.'),
  keyFeatures: z
    .string()
    .refine((v) => lines(v).length <= 8, 'Up to 8 key features.')
    .refine(
      (v) => lines(v).every((l) => l.length <= 160),
      'Keep each feature under 160 characters.',
    ),
  useCases: z
    .string()
    .refine((v) => lines(v).length <= 6, 'Up to 6 use cases.')
    .refine(
      (v) => lines(v).every((l) => l.length <= 160),
      'Keep each use case under 160 characters.',
    ),
  targetCustomerNotes: z.string().max(1000),
  pricingNotes: z.string().max(1000),
});
type OfferingForm = z.infer<typeof OfferingFormSchema>;
const FORM_FIELDS = Object.keys(OfferingFormSchema.shape);

const emptyForm: OfferingForm = {
  name: '',
  type: 'SERVICE',
  description: '',
  keyFeatures: '',
  useCases: '',
  targetCustomerNotes: '',
  pricingNotes: '',
};

function toForm(o: OfferingSummary): OfferingForm {
  return {
    name: o.name,
    type: o.type,
    description: o.description ?? '',
    keyFeatures: o.keyFeatures.join('\n'),
    useCases: o.useCases.join('\n'),
    targetCustomerNotes: o.targetCustomerNotes ?? '',
    pricingNotes: o.pricingNotes ?? '',
  };
}

export function toOfferingBody(v: OfferingForm) {
  const text = (s: string) => s.trim() || null;
  return {
    name: v.name.trim(),
    type: v.type,
    description: text(v.description),
    keyFeatures: lines(v.keyFeatures),
    useCases: lines(v.useCases),
    targetCustomerNotes: text(v.targetCustomerNotes),
    pricingNotes: text(v.pricingNotes),
  };
}

export function OfferingDialog({
  editing,
  path,
  onClose,
  onSaved,
}: {
  editing: OfferingSummary | 'new' | null;
  path: string;
  onClose: () => void;
  onSaved: (o: OfferingSummary) => void;
}) {
  const isNew = editing === 'new';
  const form = useForm<OfferingForm>({
    resolver: zodResolver(OfferingFormSchema),
    mode: 'onBlur',
    defaultValues: editing && editing !== 'new' ? toForm(editing) : emptyForm,
  });
  const type = useWatch({ control: form.control, name: 'type' });
  const { errors, isSubmitting } = form.formState;

  const submit = form.handleSubmit(async (values) => {
    try {
      const saved = await api(
        isNew ? path : `${path}/${(editing as OfferingSummary).id}`,
        OfferingSummarySchema,
        { method: isNew ? 'POST' : 'PATCH', body: toOfferingBody(values) },
      );
      toast.success(isNew ? 'Offering added' : 'Offering saved');
      onSaved(saved);
    } catch (error) {
      applyApiError(error, form.setError, FORM_FIELDS);
    }
  });

  return (
    <Dialog open={editing !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{isNew ? 'Add offering' : 'Edit offering'}</DialogTitle>
          <DialogDescription>
            A product or service the business sells. One item per line in the lists.
          </DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          // The dialog is portalled but React events still bubble to the profile form.
          onSubmit={(e) => {
            e.stopPropagation();
            void submit(e);
          }}
        >
          <Field label="Name" error={errors.name?.message}>
            {(p) => <Input {...p} {...form.register('name')} />}
          </Field>
          <Field label="Type">
            {(p) => (
              <Select
                value={type}
                onValueChange={(v) =>
                  form.setValue('type', v as OfferingForm['type'], { shouldDirty: true })
                }
              >
                <SelectTrigger id={p.id} className="min-h-11 sm:min-h-9">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="SERVICE">Service</SelectItem>
                  <SelectItem value="PRODUCT">Product</SelectItem>
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field label="Description" error={errors.description?.message}>
            {(p) => <Textarea {...p} rows={3} {...form.register('description')} />}
          </Field>
          <Field
            label="Key features"
            error={errors.keyFeatures?.message}
            hint="One per line, up to 8"
          >
            {(p) => <Textarea {...p} rows={3} {...form.register('keyFeatures')} />}
          </Field>
          <Field label="Use cases" error={errors.useCases?.message} hint="One per line, up to 6">
            {(p) => <Textarea {...p} rows={2} {...form.register('useCases')} />}
          </Field>
          <Field label="Ideal buyer notes" error={errors.targetCustomerNotes?.message}>
            {(p) => <Textarea {...p} rows={2} {...form.register('targetCustomerNotes')} />}
          </Field>
          <Field label="Pricing notes" error={errors.pricingNotes?.message}>
            {(p) => <Textarea {...p} rows={2} {...form.register('pricingNotes')} />}
          </Field>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 sm:min-h-9"
              onClick={onClose}
            >
              Cancel
            </Button>
            <SubmitButton className="min-h-11 sm:min-h-9" pending={isSubmitting}>
              {isNew ? 'Add offering' : 'Save offering'}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
