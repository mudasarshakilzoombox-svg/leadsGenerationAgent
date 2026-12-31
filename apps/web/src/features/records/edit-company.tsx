'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { type CompanyDetail, CompanyDetailSchema } from '@lga/contracts';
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
import { useRouter } from 'next/navigation';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { api } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';
import { companyForm, nullable, staleToast, CompanyFacts } from './form-parts';

const editCompanyForm = companyForm.extend({ description: z.string().max(2000) });
type EditCompanyForm = z.infer<typeof editCompanyForm>;

export function EditCompanyDialog({
  company,
  open,
  onOpenChange,
}: {
  company: CompanyDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { base } = useWorkspace();
  const router = useRouter();
  const initial: EditCompanyForm = {
    name: company.name,
    website: company.domain,
    industry: company.industry ?? '',
    employeeRange: company.employeeRange ?? '',
    hqCountry: company.hqCountry ?? '',
    description: company.description ?? '',
  };
  const form = useForm<EditCompanyForm>({
    resolver: zodResolver(editCompanyForm),
    mode: 'onBlur',
    values: initial,
  });
  const editFacts = useWatch({ control: form.control });
  const errors = form.formState.errors;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Edit company</DialogTitle>
          <DialogDescription>Changed fields are recorded as entered by you.</DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={form.handleSubmit(async (v) => {
            const changed: Record<string, string | null> = {};
            for (const k of Object.keys(v) as Array<keyof EditCompanyForm>) {
              if (v[k].trim() === initial[k]) continue;
              changed[k] = k === 'name' || k === 'website' ? v[k].trim() : nullable(v[k]);
            }
            if (Object.keys(changed).length === 0) {
              onOpenChange(false);
              return;
            }
            try {
              await api(`${base}/companies/${company.id}`, CompanyDetailSchema, {
                method: 'PATCH',
                headers: { 'if-match': `W/"${company.rowVersion}"` },
                body: changed,
              });
              toast.success('Company saved.');
              onOpenChange(false);
              router.refresh();
            } catch (error) {
              if (error instanceof ApiError && error.status === 412) {
                onOpenChange(false);
                staleToast(router);
                return;
              }
              applyApiError(error, form.setError, ['name', 'website', 'description']);
            }
          })}
        >
          <Field label="Company name" error={errors.name?.message}>
            {(p) => <Input {...p} {...form.register('name')} />}
          </Field>
          <Field label="Website" error={errors.website?.message}>
            {(p) => <Input {...p} {...form.register('website')} />}
          </Field>
          <CompanyFacts
            values={{
              industry: editFacts.industry ?? '',
              employeeRange: editFacts.employeeRange ?? '',
              hqCountry: editFacts.hqCountry ?? '',
            }}
            onChange={(k, val) => form.setValue(k, val)}
          />
          <Field label="Description" error={errors.description?.message}>
            {(p) => <Input {...p} {...form.register('description')} />}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={form.formState.isSubmitting}>Save changes</SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
