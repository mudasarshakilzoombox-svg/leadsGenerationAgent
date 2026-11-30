'use client';

// PRD BIZ-04 AC1 (P1.2): add, edit, archive and reorder offerings. Reorder and archive are
// low-risk toggles, so they update optimistically and roll back on error; edits use a dialog form.
import { zodResolver } from '@hookform/resolvers/zod';
import {
  type BusinessProfileDetail,
  MAX_ACTIVE_OFFERINGS,
  type OfferingSummary,
  OfferingSummarySchema,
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
import { AlertTriangle, Archive, ArrowDown, ArrowUp, Pencil, Plus, RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';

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

/** Move one id up or down within the list; returns a new order. */
export function moved(ids: string[], id: string, delta: -1 | 1): string[] {
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return ids;
  const next = [...ids];
  [next[i], next[j]] = [next[j]!, next[i]!];
  return next;
}

export function OfferingsEditor({
  profile,
  canEdit,
  onChange,
}: {
  profile: BusinessProfileDetail;
  canEdit: boolean;
  /** Apply the new offerings to the cached profile (optimistic or confirmed). */
  onChange: (offerings: OfferingSummary[]) => void;
}) {
  const { base } = useWorkspace();
  const path = `${base}/business-profiles/${profile.id}/offerings`;
  const [editing, setEditing] = useState<OfferingSummary | 'new' | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const active = profile.offerings.filter((o) => !o.archived);
  const archived = profile.offerings.filter((o) => o.archived);
  const atLimit = active.length >= MAX_ACTIVE_OFFERINGS;

  const replace = (list: OfferingSummary[], changed: OfferingSummary) =>
    list.map((o) => (o.id === changed.id ? changed : o));

  const reorder = async (id: string, delta: -1 | 1) => {
    const before = profile.offerings;
    const ids = moved(
      active.map((o) => o.id),
      id,
      delta,
    );
    const byId = new Map(before.map((o) => [o.id, o]));
    onChange([...ids.map((x) => byId.get(x)!), ...archived]);
    try {
      const res = await api(`${path}/order`, z.object({ data: z.array(OfferingSummarySchema) }), {
        method: 'PUT',
        body: { ids },
      });
      onChange(res.data);
    } catch (error) {
      onChange(before);
      toast.error(errorMessage(error));
    }
  };

  const setArchived = async (o: OfferingSummary, value: boolean) => {
    const before = profile.offerings;
    onChange(replace(before, { ...o, archived: value }));
    try {
      const saved = await api(`${path}/${o.id}`, OfferingSummarySchema, {
        method: 'PATCH',
        body: { archived: value },
      });
      onChange(replace(before, saved));
      toast.success(value ? `${o.name} archived` : `${o.name} restored`, {
        ...(value
          ? { action: { label: 'Undo', onClick: () => void setArchived(saved, false) } }
          : {}),
      });
    } catch (error) {
      onChange(before);
      toast.error(errorMessage(error));
    }
  };

  return (
    <Card>
      <CardHeader className="flex flex-col items-start justify-between gap-3 sm:flex-row">
        <div className="space-y-1.5">
          <CardTitle className="text-base">Offerings</CardTitle>
          <CardDescription>
            What the business sells. Drafts and ICPs use them; edits are never overwritten by a
            re-analysis.
          </CardDescription>
        </div>
        {canEdit && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-8"
            disabled={atLimit}
            title={atLimit ? `Up to ${MAX_ACTIVE_OFFERINGS} active offerings` : undefined}
            onClick={() => setEditing('new')}
          >
            <Plus aria-hidden /> Add offering
          </Button>
        )}
      </CardHeader>
      <CardContent className="space-y-3">
        {active.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No offerings yet.{canEdit ? ' Add what the business sells.' : ''}
          </p>
        ) : (
          <ol className="space-y-3" aria-label="Offerings in display order">
            {active.map((o, i) => (
              <li key={o.id} className="rounded-md border p-3 text-sm">
                <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium">{o.name}</span>
                      <Badge variant="outline">
                        {o.type === 'PRODUCT' ? 'Product' : 'Service'}
                      </Badge>
                      <Badge variant="outline" className="text-muted-foreground">
                        {o.origin === 'AI' ? 'From website' : 'Yours'}
                      </Badge>
                      {o.unverified && (
                        <Badge
                          variant="outline"
                          className="gap-1 border-transparent bg-warning/15 text-warning-text"
                        >
                          <AlertTriangle className="size-3" aria-hidden /> Check this
                          <span className="sr-only">: not found on the cited page</span>
                        </Badge>
                      )}
                    </div>
                    {o.description && <p className="text-muted-foreground">{o.description}</p>}
                    {o.keyFeatures.length > 0 && (
                      <p className="text-xs text-muted-foreground">{o.keyFeatures.join(' · ')}</p>
                    )}
                    {o.targetCustomerNotes && (
                      <p className="text-xs text-muted-foreground">
                        Ideal buyer: {o.targetCustomerNotes}
                      </p>
                    )}
                  </div>
                  {canEdit && (
                    <div className="flex shrink-0 flex-wrap gap-1">
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-11 sm:size-9"
                        aria-label={`Move ${o.name} up`}
                        disabled={i === 0}
                        onClick={() => void reorder(o.id, -1)}
                      >
                        <ArrowUp aria-hidden />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-11 sm:size-9"
                        aria-label={`Move ${o.name} down`}
                        disabled={i === active.length - 1}
                        onClick={() => void reorder(o.id, 1)}
                      >
                        <ArrowDown aria-hidden />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-11 sm:size-9"
                        aria-label={`Edit ${o.name}`}
                        onClick={() => setEditing(o)}
                      >
                        <Pencil aria-hidden />
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="size-11 sm:size-9"
                        aria-label={`Archive ${o.name}`}
                        onClick={() => void setArchived(o, true)}
                      >
                        <Archive aria-hidden />
                      </Button>
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ol>
        )}

        {archived.length > 0 && (
          <div className="space-y-2">
            <Button
              type="button"
              variant="link"
              className="min-h-11 px-0 sm:min-h-8"
              aria-expanded={showArchived}
              onClick={() => setShowArchived((v) => !v)}
            >
              {showArchived ? 'Hide' : 'Show'} archived offerings ({archived.length})
            </Button>
            {showArchived && (
              <ul className="space-y-2">
                {archived.map((o) => (
                  <li
                    key={o.id}
                    className="flex items-center justify-between gap-2 rounded-md border border-dashed p-3 text-sm text-muted-foreground"
                  >
                    <span className="min-w-0 truncate">{o.name}</span>
                    {canEdit && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 sm:min-h-8"
                        disabled={atLimit}
                        onClick={() => void setArchived(o, false)}
                      >
                        <RotateCcw aria-hidden /> Restore
                        <span className="sr-only"> {o.name}</span>
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>

      <OfferingDialog
        key={editing === null ? 'closed' : editing === 'new' ? 'new' : editing.id}
        editing={editing}
        path={path}
        onClose={() => setEditing(null)}
        onSaved={(saved) => {
          const exists = profile.offerings.some((o) => o.id === saved.id);
          onChange(exists ? replace(profile.offerings, saved) : [...active, saved, ...archived]);
          setEditing(null);
        }}
      />
    </Card>
  );
}

function OfferingDialog({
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
