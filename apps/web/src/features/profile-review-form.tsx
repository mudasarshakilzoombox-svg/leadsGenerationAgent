'use client';

// PRD BIZ-01 to BIZ-03 (P1.1): add a business by its website, watch the analysis, review and edit
// the extracted profile, confirm it ("Looks right"). Profiles are "projects" (ADR-0036).
import { zodResolver } from '@hookform/resolvers/zod';
import {
  type BusinessProfileDetail,
  BusinessProfileDetailSchema,
  type EditableProfileField,
  type OfferingSummary,
  type ProofPoint,
  UpdateBusinessProfileRequestSchema,
} from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Input, Textarea } from '@lga/ui/components/input';
import { AlertTriangle, CheckCircle2, ExternalLink, Plus, Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useFieldArray, useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { useUnsavedGuard } from '@/lib/use-unsaved-guard';
import { useWorkspace } from '@/lib/workspace-context';
import { OfferingsEditor } from './offerings-editor';

// ------------------------------------------------------------------ review form (BIZ-03)

const lines = (value: string) =>
  value
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
const commaList = (value: string) =>
  value
    .split(',')
    .map((l) => l.trim())
    .filter(Boolean);

const ReviewFormSchema = z.object({
  name: z.string().trim().min(1, 'Enter the business name.').max(120),
  summary: z.string().max(800, 'Keep the summary under 800 characters.'),
  valueProposition: z.string().max(400, 'Keep this under 400 characters.'),
  industriesServed: z.string(),
  targetMarkets: z.string(),
  differentiators: z.string(),
  proofPoints: z.array(
    z.object({
      text: z.string().trim().min(1, 'Enter the proof point or remove it.').max(300),
      kind: z.string(),
      sourceUrl: z.string().nullable(),
      unverified: z.boolean(),
    }),
  ),
  toneDescription: z.string().max(300),
  toneTraits: z.string(),
  avoidPhrases: z
    .string()
    .refine((v) => lines(v).length <= 50, 'Up to 50 words or phrases.')
    .refine((v) => lines(v).every((l) => l.length <= 80), 'Keep each phrase under 80 characters.'),
  preferredCta: z.string().max(200, 'Keep the call to action under 200 characters.'),
  signature: z.string().max(1000, 'Keep the signature under 1,000 characters.'),
});
type ReviewForm = z.infer<typeof ReviewFormSchema>;

function toForm(p: BusinessProfileDetail): ReviewForm {
  return {
    name: p.name,
    summary: p.summary ?? '',
    valueProposition: p.valueProposition ?? '',
    industriesServed: p.industriesServed.join('\n'),
    targetMarkets: p.targetMarkets.join('\n'),
    differentiators: p.differentiators.join('\n'),
    proofPoints: p.proofPoints.map((pp) => ({
      text: pp.text,
      kind: pp.kind,
      sourceUrl: pp.sourceUrl,
      unverified: Boolean(pp.unverified),
    })),
    toneDescription: p.toneOfVoice?.description ?? '',
    toneTraits: p.toneOfVoice?.traits.join(', ') ?? '',
    avoidPhrases: p.brandVoice.avoidPhrases.join('\n'),
    preferredCta: p.brandVoice.preferredCta ?? '',
    signature: p.brandVoice.signature ?? '',
  };
}

/** Only the fields the user changed are sent, so only those are marked "edited". */
export function toPatch(values: ReviewForm, dirty: Partial<Record<keyof ReviewForm, unknown>>) {
  const patch: Record<string, unknown> = {};
  if (dirty.name) patch.name = values.name.trim();
  const voice: Record<string, unknown> = {};
  if (dirty.avoidPhrases) voice.avoidPhrases = lines(values.avoidPhrases);
  if (dirty.preferredCta) voice.preferredCta = values.preferredCta.trim() || null;
  if (dirty.signature) voice.signature = values.signature.trim() || null;
  if (Object.keys(voice).length) patch.brandVoice = voice;
  if (dirty.summary) patch.summary = values.summary.trim() || null;
  if (dirty.valueProposition) patch.valueProposition = values.valueProposition.trim() || null;
  if (dirty.industriesServed) patch.industriesServed = lines(values.industriesServed);
  if (dirty.targetMarkets) patch.targetMarkets = lines(values.targetMarkets);
  if (dirty.differentiators) patch.differentiators = lines(values.differentiators);
  if (dirty.proofPoints)
    patch.proofPoints = values.proofPoints.map((p) => ({
      text: p.text.trim(),
      kind: p.kind as ProofPoint['kind'],
      sourceUrl: p.sourceUrl,
    }));
  if (dirty.toneDescription || dirty.toneTraits)
    patch.toneOfVoice =
      values.toneDescription.trim() || values.toneTraits.trim()
        ? { description: values.toneDescription.trim(), traits: commaList(values.toneTraits) }
        : null;
  return patch;
}

function FieldTag({ field, edited }: { field: EditableProfileField; edited: Set<string> }) {
  return edited.has(field) ? (
    <Badge variant="outline" className="border-transparent bg-brand-soft text-brand-text">
      Edited
    </Badge>
  ) : null;
}

const TRAITS = ['friendly', 'formal', 'direct', 'warm', 'playful', 'expert'];

export function ProfileReviewForm({
  profile,
  canEdit,
  onSaved,
  onOfferings,
}: {
  profile: BusinessProfileDetail;
  canEdit: boolean;
  onSaved: (p: BusinessProfileDetail) => void;
  onOfferings: (offerings: OfferingSummary[]) => void;
}) {
  const { base } = useWorkspace();
  const router = useRouter();
  const [confirming, setConfirming] = useState(false);
  const form = useForm<ReviewForm>({
    resolver: zodResolver(ReviewFormSchema),
    mode: 'onBlur',
    defaultValues: toForm(profile),
  });
  const proof = useFieldArray({ control: form.control, name: 'proofPoints' });
  const toneTraits = useWatch({ control: form.control, name: 'toneTraits' });
  const { isDirty, dirtyFields, isSubmitting, errors } = form.formState;
  const edited = new Set<string>(profile.editedFields);
  useUnsavedGuard(isDirty && canEdit);

  // A newer version from the server (analysis finished, someone else saved) replaces the form
  // only while the user has no unsaved changes.
  useEffect(() => {
    if (!form.formState.isDirty) form.reset(toForm(profile));
  }, [profile, form]);

  const save = form.handleSubmit(async (values) => {
    const patch = toPatch(values, dirtyFields as Partial<Record<keyof ReviewForm, unknown>>);
    const parsed = UpdateBusinessProfileRequestSchema.safeParse(patch);
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? 'Check the highlighted fields.');
      return;
    }
    try {
      const next = await api(
        `${base}/business-profiles/${profile.id}`,
        BusinessProfileDetailSchema,
        {
          method: 'PATCH',
          body: parsed.data,
          headers: { 'If-Match': `W/"${profile.rowVersion}"` },
        },
      );
      form.reset(toForm(next));
      onSaved(next);
      toast.success('Profile saved');
    } catch (error) {
      if (error instanceof ApiError && error.code === 'PRECONDITION_FAILED') {
        toast.error('This profile changed since you opened it. Reload to see the latest version.');
        return;
      }
      applyApiError(error, form.setError, [
        'name',
        'summary',
        'valueProposition',
        'industriesServed',
        'targetMarkets',
        'differentiators',
      ]);
    }
  });

  const confirm = async () => {
    setConfirming(true);
    try {
      const next = await api(
        `${base}/business-profiles/${profile.id}/confirm`,
        BusinessProfileDetailSchema,
        {
          method: 'POST',
        },
      );
      onSaved(next);
      toast.success('Profile confirmed');
      router.refresh();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setConfirming(false);
    }
  };

  const disabled = !canEdit;
  return (
    <form
      id="profile-review"
      method="post"
      noValidate
      onSubmit={save}
      className="space-y-6 scroll-mt-20"
      aria-label="Business profile"
    >
      <Card>
        <CardHeader>
          <CardTitle className="text-base">What the business does</CardTitle>
          <CardDescription>
            Used to write outreach and to build your ideal customer profile.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          <Field label="Business name" error={errors.name?.message}>
            {(p) => <Input {...p} disabled={disabled} {...form.register('name')} />}
          </Field>
          <Field
            label="Summary"
            error={errors.summary?.message}
            hint={<FieldTag field="summary" edited={edited} />}
          >
            {(p) => <Textarea {...p} rows={4} disabled={disabled} {...form.register('summary')} />}
          </Field>
          <Field
            label="Value proposition"
            error={errors.valueProposition?.message}
            hint={<FieldTag field="valueProposition" edited={edited} />}
          >
            {(p) => (
              <Textarea
                {...p}
                rows={2}
                disabled={disabled}
                {...form.register('valueProposition')}
              />
            )}
          </Field>
        </CardContent>
      </Card>

      <OfferingsEditor profile={profile} canEdit={canEdit} onChange={onOfferings} />

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Customers and positioning</CardTitle>
          <CardDescription>One per line.</CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <Field
            label="Industries served"
            error={errors.industriesServed?.message}
            hint={<FieldTag field="industriesServed" edited={edited} />}
          >
            {(p) => (
              <Textarea
                {...p}
                rows={4}
                disabled={disabled}
                {...form.register('industriesServed')}
              />
            )}
          </Field>
          <Field
            label="Target markets"
            error={errors.targetMarkets?.message}
            hint={<FieldTag field="targetMarkets" edited={edited} />}
          >
            {(p) => (
              <Textarea {...p} rows={4} disabled={disabled} {...form.register('targetMarkets')} />
            )}
          </Field>
          <Field
            label="Differentiators"
            error={errors.differentiators?.message}
            className="md:col-span-2"
            hint={<FieldTag field="differentiators" edited={edited} />}
          >
            {(p) => (
              <Textarea {...p} rows={3} disabled={disabled} {...form.register('differentiators')} />
            )}
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex flex-row items-start justify-between gap-2">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2 text-base">
              Proof points <FieldTag field="proofPoints" edited={edited} />
            </CardTitle>
            <CardDescription>Evidence from your site: results, customers, awards.</CardDescription>
          </div>
          {canEdit && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-8"
              onClick={() =>
                proof.append(
                  { text: '', kind: 'other', sourceUrl: null, unverified: false },
                  { shouldFocus: true },
                )
              }
            >
              <Plus aria-hidden /> Add
            </Button>
          )}
        </CardHeader>
        <CardContent>
          {proof.fields.length === 0 ? (
            <p className="text-sm text-muted-foreground">No proof points yet.</p>
          ) : (
            <ul className="space-y-3">
              {proof.fields.map((item, i) => (
                <li key={item.id} className="space-y-2 rounded-md border p-3">
                  <div className="flex items-start gap-2">
                    <Field
                      label={`Proof point ${i + 1}`}
                      className="min-w-0 flex-1"
                      error={errors.proofPoints?.[i]?.text?.message}
                    >
                      {(p) => (
                        <Input
                          {...p}
                          disabled={disabled}
                          {...form.register(`proofPoints.${i}.text`)}
                        />
                      )}
                    </Field>
                    {canEdit && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="mt-7 size-11 shrink-0 sm:size-9"
                        onClick={() => proof.remove(i)}
                        aria-label={`Remove proof point ${i + 1}`}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    {item.unverified && <UnverifiedBadge />}
                    {item.sourceUrl ? (
                      <a
                        href={item.sourceUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex min-h-11 items-center gap-1 underline-offset-2 hover:underline sm:min-h-6"
                      >
                        Source: {new URL(item.sourceUrl).pathname}
                        <ExternalLink className="size-3" aria-hidden />
                        <span className="sr-only">(opens in a new tab)</span>
                      </a>
                    ) : (
                      <span>Added by you</span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            Brand voice <FieldTag field="toneOfVoice" edited={edited} />
          </CardTitle>
          <CardDescription>
            How the business writes. Every draft for it follows this.
          </CardDescription>
        </CardHeader>
        <CardContent className="grid grid-cols-1 gap-5 md:grid-cols-2">
          <Field label="Tone" error={errors.toneDescription?.message}>
            {(p) => (
              <Input
                {...p}
                placeholder="Warm, plain and to the point"
                disabled={disabled}
                {...form.register('toneDescription')}
              />
            )}
          </Field>
          <Field label="Traits" hint="Comma separated, or pick below">
            {(p) => <Input {...p} disabled={disabled} {...form.register('toneTraits')} />}
          </Field>
          {canEdit && (
            <div
              className="flex flex-wrap gap-2 md:col-span-2"
              role="group"
              aria-label="Add a tone trait"
            >
              {TRAITS.map((trait) => {
                const current = commaList(toneTraits);
                const on = current.some((t) => t.toLowerCase() === trait);
                return (
                  <Button
                    key={trait}
                    type="button"
                    variant={on ? 'default' : 'outline'}
                    size="sm"
                    className="min-h-11 sm:min-h-8"
                    aria-pressed={on}
                    onClick={() =>
                      form.setValue(
                        'toneTraits',
                        (on
                          ? current.filter((t) => t.toLowerCase() !== trait)
                          : [...current, trait]
                        ).join(', '),
                        { shouldDirty: true },
                      )
                    }
                  >
                    {trait}
                  </Button>
                );
              })}
            </div>
          )}
          <Field
            label="Words and phrases to avoid"
            className="md:col-span-2"
            error={errors.avoidPhrases?.message}
            hint="One per line. Drafts never use them."
          >
            {(p) => (
              <Textarea {...p} rows={3} disabled={disabled} {...form.register('avoidPhrases')} />
            )}
          </Field>
          <Field
            label="Preferred call to action"
            className="md:col-span-2"
            error={errors.preferredCta?.message}
          >
            {(p) => (
              <Input
                {...p}
                placeholder="Book a 15-minute call"
                disabled={disabled}
                {...form.register('preferredCta')}
              />
            )}
          </Field>
          <Field
            label="Email signature"
            className="md:col-span-2"
            error={errors.signature?.message}
          >
            {(p) => (
              <Textarea {...p} rows={4} disabled={disabled} {...form.register('signature')} />
            )}
          </Field>
        </CardContent>
      </Card>

      {canEdit && (
        <div className="sticky bottom-[calc(3.5rem+1px+env(safe-area-inset-bottom))] -mx-4 flex sm:bottom-0 flex-col-reverse gap-2 border-t bg-background/95 px-4 py-3 backdrop-blur sm:mx-0 sm:flex-row sm:justify-end sm:rounded-lg sm:border">
          {profile.status === 'DRAFT' && (
            <Button
              type="button"
              variant={isDirty ? 'outline' : 'default'}
              className="min-h-11 sm:min-h-9"
              disabled={isDirty || confirming}
              onClick={() => void confirm()}
              title={isDirty ? 'Save your changes first' : undefined}
            >
              <CheckCircle2 aria-hidden /> {confirming ? 'Confirming…' : 'Looks right'}
            </Button>
          )}
          <SubmitButton
            className="min-h-11 sm:min-h-9"
            variant={isDirty ? 'default' : 'outline'}
            disabled={!isDirty}
            pending={isSubmitting}
          >
            Save changes
          </SubmitButton>
        </div>
      )}
    </form>
  );
}

function UnverifiedBadge() {
  return (
    <Badge variant="outline" className="gap-1 border-transparent bg-warning/15 text-warning-text">
      <AlertTriangle className="size-3" aria-hidden /> Check this
      <span className="sr-only">: not found on the cited page</span>
    </Badge>
  );
}
