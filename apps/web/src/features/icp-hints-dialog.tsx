'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { IcpGenerationSchema, type ProfileIcps } from '@lga/contracts';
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
import { useState } from 'react';
import { Controller, useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { Field, FormMessage, SubmitButton } from '@/components/forms';
import { ChipInput, MultiSelect } from '@/components/multi-select';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { countryOptions } from '@/lib/countries';
import { useWorkspace } from '@/lib/workspace-context';

// ------------------------------------------------------------------ hints dialog (ICP-01 AC3)

const HintsFormSchema = z.object({
  bestCustomers: z.array(z.string()),
  dealSize: z.string().max(120),
  countries: z.array(z.string()),
  excludeCompanies: z.array(z.string()),
  notes: z.string().max(500, 'Keep notes under 500 characters.'),
});
type HintsForm = z.infer<typeof HintsFormSchema>;

export function GenerateIcpsDialog({
  open,
  onOpenChange,
  profileId,
  cost,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profileId: string;
  cost: ProfileIcps['nextGeneration'];
  onStarted: () => void;
}) {
  const { base } = useWorkspace();
  const [intentKey, setIntentKey] = useState(idempotencyKey);
  const form = useForm<HintsForm>({
    resolver: zodResolver(HintsFormSchema),
    defaultValues: {
      bestCustomers: [],
      dealSize: '',
      countries: [],
      excludeCompanies: [],
      notes: '',
    },
  });
  const { errors, isSubmitting } = form.formState;
  const submit = form.handleSubmit(async (v) => {
    try {
      await api(`${base}/business-profiles/${profileId}/icp-generations`, IcpGenerationSchema, {
        method: 'POST',
        body: {
          hints: {
            bestCustomers: v.bestCustomers,
            dealSize: v.dealSize.trim() || null,
            countries: v.countries,
            excludeCompanies: v.excludeCompanies,
            notes: v.notes.trim() || null,
          },
        },
        headers: { 'Idempotency-Key': intentKey },
      });
      toast.success('Generating ICPs');
      form.reset();
      onOpenChange(false);
      onStarted();
    } catch (error) {
      if (error instanceof ApiError && error.fieldErrors.some((f) => f.pointer === '/hints/notes'))
        form.setError('notes', { type: 'server', message: error.fieldErrors[0]!.message });
      else toast.error(errorMessage(error));
    } finally {
      setIntentKey(idempotencyKey());
    }
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Generate ICPs</DialogTitle>
          <DialogDescription>
            Optional hints make the proposals sharper. You review and edit every ICP before it is
            used.
          </DialogDescription>
        </DialogHeader>
        <form method="post" noValidate className="space-y-4" onSubmit={(e) => void submit(e)}>
          <Field label="Best current customers" hint="Names or domains">
            {(p) => (
              <Controller
                control={form.control}
                name="bestCustomers"
                render={({ field }) => (
                  <ChipInput
                    id={p.id}
                    label="Best current customers"
                    value={field.value}
                    onChange={field.onChange}
                    max={20}
                    maxLength={120}
                  />
                )}
              />
            )}
          </Field>
          <Field label="Typical deal size">
            {(p) => <Input {...p} placeholder="$10k a year" {...form.register('dealSize')} />}
          </Field>
          <Field label="Target countries" hint="Choose any countries you sell to">
            {(p) => (
              <Controller
                control={form.control}
                name="countries"
                render={({ field }) => (
                  <MultiSelect
                    id={p.id}
                    label="Target countries"
                    options={countryOptions()}
                    value={field.value}
                    onChange={field.onChange}
                    placeholder="Search countries…"
                    max={60}
                  />
                )}
              />
            )}
          </Field>
          <Field label="Companies to exclude" hint="Names or domains">
            {(p) => (
              <Controller
                control={form.control}
                name="excludeCompanies"
                render={({ field }) => (
                  <ChipInput
                    id={p.id}
                    label="Companies to exclude"
                    value={field.value}
                    onChange={field.onChange}
                    max={50}
                    maxLength={120}
                  />
                )}
              />
            )}
          </Field>
          <Field label="Notes" error={errors.notes?.message} hint="Up to 500 characters">
            {(p) => <Textarea {...p} rows={3} maxLength={500} {...form.register('notes')} />}
          </Field>
          <FormMessage tone="info">
            {cost.free
              ? `Free: ${cost.freeRemaining} free generation${cost.freeRemaining === 1 ? '' : 's'} left for this business.`
              : `This generation uses ${cost.credits} credits.`}
          </FormMessage>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 sm:min-h-9"
              onClick={() => onOpenChange(false)}
            >
              Cancel
            </Button>
            <SubmitButton
              className="min-h-11 sm:min-h-9"
              pending={isSubmitting}
              pendingLabel="Starting…"
            >
              {cost.free ? 'Generate ICPs' : `Use ${cost.credits} credits`}
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
