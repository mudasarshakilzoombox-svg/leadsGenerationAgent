'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { CompanyDetailSchema } from '@lga/contracts';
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
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { api, idempotencyKey } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';
import { CompanyForm, companyForm, blank, CompanyFacts } from './form-parts';

export function AddCompanyDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { base, href, membership } = useWorkspace();
  const router = useRouter();
  const qc = useQueryClient();
  const [key, setKey] = useState(idempotencyKey);
  const form = useForm<CompanyForm>({
    resolver: zodResolver(companyForm),
    mode: 'onBlur',
    defaultValues: { name: '', website: '', industry: '', employeeRange: '', hqCountry: '' },
  });
  const facts = useWatch({ control: form.control });
  const errors = form.formState.errors;
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          form.reset();
          setKey(idempotencyKey());
        }
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add a company</DialogTitle>
          <DialogDescription>Companies are matched by their website domain.</DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={form.handleSubmit(async (v) => {
            try {
              const company = await api(`${base}/companies`, CompanyDetailSchema, {
                method: 'POST',
                headers: { 'idempotency-key': key },
                body: {
                  name: v.name,
                  website: v.website,
                  industry: blank(v.industry),
                  employeeRange: blank(v.employeeRange),
                  hqCountry: blank(v.hqCountry),
                },
              });
              toast.success('Company added.');
              void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
              onOpenChange(false);
              router.push(href(`companies/${company.id}`));
            } catch (error) {
              applyApiError(error, form.setError, ['name', 'website']);
            }
          })}
        >
          <Field label="Company name" error={errors.name?.message}>
            {(p) => <Input {...p} {...form.register('name')} />}
          </Field>
          <Field label="Website" error={errors.website?.message}>
            {(p) => <Input {...p} placeholder="acme.com" {...form.register('website')} />}
          </Field>
          <CompanyFacts
            values={{
              industry: facts.industry ?? '',
              employeeRange: facts.employeeRange ?? '',
              hqCountry: facts.hqCountry ?? '',
            }}
            onChange={(k, v) => form.setValue(k, v)}
          />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Adding…">
              Add company
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
