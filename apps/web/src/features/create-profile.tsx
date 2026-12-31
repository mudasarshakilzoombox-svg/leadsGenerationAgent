'use client';

// PRD BIZ-01 to BIZ-03 (P1.1): add a business by its website, watch the analysis, review and edit
// the extracted profile, confirm it ("Looks right"). Profiles are "projects" (ADR-0036).
import { zodResolver } from '@hookform/resolvers/zod';
import {
  CreateBusinessProfileResponseSchema,
  WebsiteInputSchema,
  type LimitInfo,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent } from '@lga/ui/components/card';
import { Input } from '@lga/ui/components/input';
import { Sparkles } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { PageHeader } from '@/components/data';
import { applyApiError, Field, FormMessage, SubmitButton } from '@/components/forms';
import { limitOfError, LimitReachedPanel } from '@/components/limits';
import { PermissionPanel } from '@/components/states';
import { api, idempotencyKey } from '@/lib/api/client';
import { rememberProject } from '@/lib/project-cookie';
import { useCan, useWorkspace } from '@/lib/workspace-context';

// ------------------------------------------------------------------ add a business (BIZ-01)

const CreateFormSchema = z.object({
  name: z.string().trim().min(1, 'Enter the business name.').max(120),
  websiteUrl: WebsiteInputSchema,
});
type CreateForm = z.infer<typeof CreateFormSchema>;

export function NewBusinessProfileView() {
  const { href } = useWorkspace();
  const router = useRouter();
  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <PageHeader
        title="Add your website"
        description="We read up to 25 pages of your site, then describe what you sell and who buys it. You review everything before it is used."
      />
      <CreateProfileForm
        onCreated={(profileId) => {
          router.push(href(`business-profiles/${profileId}`));
          router.refresh();
        }}
      />
    </div>
  );
}

/**
 * BIZ-01: name + website, then analyse (or enter the details manually). Shared by "Add business"
 * and the guided setup (WS-08), which prefills it from the workspace.
 */
export function CreateProfileForm({
  defaults = { name: '', websiteUrl: '' },
  onCreated,
}: {
  defaults?: CreateForm;
  onCreated: (profileId: string, analyze: boolean) => void;
}) {
  const { base, membership } = useWorkspace();
  const canEdit = useCan('business.edit');
  const [intentKey, setIntentKey] = useState(idempotencyKey);
  const [limit, setLimit] = useState<LimitInfo | null>(null);
  const [manual, setManual] = useState(false);
  const form = useForm<CreateForm>({
    resolver: zodResolver(CreateFormSchema),
    mode: 'onBlur',
    defaultValues: defaults,
  });

  const submit = (analyze: boolean) =>
    form.handleSubmit(async (values) => {
      setManual(!analyze);
      try {
        const created = await api(
          `${base}/business-profiles`,
          CreateBusinessProfileResponseSchema,
          {
            method: 'POST',
            body: { ...values, analyze },
            headers: { 'Idempotency-Key': intentKey },
          },
        );
        rememberProject(membership.workspace.id, created.profile.id);
        toast.success(analyze ? 'Analysis started' : 'Business added');
        onCreated(created.profile.id, analyze);
      } catch (error) {
        setIntentKey(idempotencyKey());
        const reached = limitOfError(error);
        if (reached) return setLimit(reached);
        applyApiError(error, form.setError, ['name', 'websiteUrl']);
      }
    });

  if (!canEdit) return <PermissionPanel what="adding businesses" />;
  if (limit) return <LimitReachedPanel limit={limit} />;
  return (
    <Card>
      <CardContent className="pt-6">
        <form method="post" onSubmit={submit(true)} noValidate className="space-y-5">
          <Field label="Business name" error={form.formState.errors.name?.message}>
            {(p) => <Input {...p} autoComplete="organization" {...form.register('name')} />}
          </Field>
          <Field
            label="Website"
            error={form.formState.errors.websiteUrl?.message}
            hint="For example acme.com or https://www.acme.com"
          >
            {(p) => (
              <Input
                {...p}
                inputMode="url"
                autoComplete="url"
                placeholder="acme.com"
                {...form.register('websiteUrl')}
              />
            )}
          </Field>
          <FormMessage tone="info">
            The first analysis of each business is free. It usually takes under 3 minutes.
          </FormMessage>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              className="min-h-11 sm:min-h-9"
              disabled={form.formState.isSubmitting}
              onClick={() => void submit(false)()}
            >
              Enter details manually
            </Button>
            <SubmitButton
              className="min-h-11 sm:min-h-9"
              pending={form.formState.isSubmitting && !manual}
              pendingLabel="Starting…"
            >
              <Sparkles aria-hidden /> Analyze website
            </SubmitButton>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
