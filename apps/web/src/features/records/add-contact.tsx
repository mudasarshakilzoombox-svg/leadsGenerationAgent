'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { ContactDetailSchema, LAWFUL_BASES, type LimitInfo } from '@lga/contracts';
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
import { z } from 'zod';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { limitOfError, LimitReachedPanel } from '@/components/limits';
import { countryOptions } from '@/lib/countries';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';
import { useActiveIcps } from './filters';
import { blank, OptionSelect, LawfulBasisField } from './form-parts';

// ------------------------------------------------------------------ add contact

const contactForm = z
  .object({
    firstName: z.string().max(100),
    lastName: z.string().max(100),
    email: z.union([z.literal(''), z.email('Enter a valid business email address.').max(254)]),
    title: z.string().max(200),
    companyName: z.string().max(200),
    companyWebsite: z.string().max(300),
    linkedinUrl: z.union([
      z.literal(''),
      z
        .string()
        .max(300)
        .regex(/linkedin\.com\//i, 'Enter a LinkedIn profile URL.'),
    ]),
    country: z.string(),
    lawfulBasis: z.union([z.literal(''), z.enum(LAWFUL_BASES)]),
    icpId: z.string(),
  })
  .refine((v) => v.lawfulBasis !== '', {
    message: 'Choose the lawful basis for storing this contact.',
    path: ['lawfulBasis'],
  })
  .refine((v) => Boolean(v.email.trim() || (v.firstName.trim() && v.lastName.trim())), {
    message: 'Enter an email, or a first and last name.',
    path: ['email'],
  });
type ContactForm = z.infer<typeof contactForm>;

const CONTACT_FIELDS = [
  'firstName',
  'lastName',
  'email',
  'title',
  'companyName',
  'companyWebsite',
  'linkedinUrl',
  'country',
  'lawfulBasis',
  'icpId',
];

/** PRD DISC-06 AC1: one contact by hand; the lawful basis is required. */
export function AddContactDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { base, href, membership } = useWorkspace();
  const router = useRouter();
  const qc = useQueryClient();
  const [limit, setLimit] = useState<LimitInfo | null>(null);
  const [key, setKey] = useState(idempotencyKey);
  const { icps } = useActiveIcps(open);
  const form = useForm<ContactForm>({
    resolver: zodResolver(contactForm),
    mode: 'onBlur',
    defaultValues: {
      firstName: '',
      lastName: '',
      email: '',
      title: '',
      companyName: '',
      companyWebsite: '',
      linkedinUrl: '',
      country: '',
      lawfulBasis: '',
      icpId: '',
    },
  });
  const [cCountry, cBasis, cIcp] = useWatch({
    control: form.control,
    name: ['country', 'lawfulBasis', 'icpId'],
  });
  const errors = form.formState.errors;
  const country = countryOptions();
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        onOpenChange(o);
        if (!o) {
          form.reset();
          setLimit(null);
          setKey(idempotencyKey());
        }
      }}
    >
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Add a contact</DialogTitle>
          <DialogDescription>
            Business contacts only. Personal addresses (Gmail, Outlook and similar) are not stored.
          </DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={form.handleSubmit(async (v) => {
            setLimit(null);
            try {
              const contact = await api(`${base}/contacts`, ContactDetailSchema, {
                method: 'POST',
                headers: { 'idempotency-key': key },
                body: {
                  firstName: blank(v.firstName),
                  lastName: blank(v.lastName),
                  email: blank(v.email),
                  title: blank(v.title),
                  companyName: blank(v.companyName),
                  companyWebsite: blank(v.companyWebsite),
                  linkedinUrl: blank(v.linkedinUrl),
                  country: blank(v.country),
                  lawfulBasis: v.lawfulBasis,
                  icpId: blank(v.icpId),
                },
              });
              toast.success('Contact added.');
              void qc.invalidateQueries({ queryKey: ['ws', membership.workspace.id] });
              onOpenChange(false);
              form.reset();
              setKey(idempotencyKey());
              router.push(href(`contacts/${contact.id}`));
            } catch (error) {
              const reached = limitOfError(error);
              if (reached) {
                setLimit(reached);
                return;
              }
              if (error instanceof ApiError && error.status === 409 && error.extensions.contactId) {
                form.setError('email', {
                  message: 'This contact already exists in your workspace.',
                });
                return;
              }
              applyApiError(error, form.setError, CONTACT_FIELDS);
            }
          })}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="First name" error={errors.firstName?.message}>
              {(p) => <Input {...p} autoComplete="off" {...form.register('firstName')} />}
            </Field>
            <Field label="Last name" error={errors.lastName?.message}>
              {(p) => <Input {...p} autoComplete="off" {...form.register('lastName')} />}
            </Field>
          </div>
          <Field label="Business email" error={errors.email?.message}>
            {(p) => <Input {...p} type="email" autoComplete="off" {...form.register('email')} />}
          </Field>
          <Field label="Job title" error={errors.title?.message}>
            {(p) => <Input {...p} {...form.register('title')} />}
          </Field>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Company" error={errors.companyName?.message}>
              {(p) => <Input {...p} {...form.register('companyName')} />}
            </Field>
            <Field
              label="Company website"
              error={errors.companyWebsite?.message}
              hint="Defaults to the email's domain."
            >
              {(p) => <Input {...p} placeholder="acme.com" {...form.register('companyWebsite')} />}
            </Field>
          </div>
          <Field label="LinkedIn profile URL" error={errors.linkedinUrl?.message}>
            {(p) => <Input {...p} type="url" {...form.register('linkedinUrl')} />}
          </Field>
          <Field label="Country" error={errors.country?.message}>
            {(p) => (
              <OptionSelect
                id={p.id}
                value={cCountry}
                onChange={(v) => form.setValue('country', v)}
                options={country}
                placeholder="Not set"
              />
            )}
          </Field>
          <LawfulBasisField
            value={cBasis}
            onChange={(v) => form.setValue('lawfulBasis', v, { shouldValidate: true })}
            error={errors.lawfulBasis?.message}
          />
          <Field
            label="Also add as a lead for an ICP (optional)"
            hint={icps.length === 0 ? 'No active ICP yet.' : undefined}
          >
            {(p) => (
              <OptionSelect
                id={p.id}
                value={cIcp}
                onChange={(v) => form.setValue('icpId', v)}
                options={icps.map((i) => ({
                  value: i.id,
                  label: `${i.name} · ${i.profileName}`,
                }))}
                placeholder="Contact only"
              />
            )}
          </Field>
          {limit && <LimitReachedPanel limit={limit} onManagePage />}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Adding…">
              Add contact
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
