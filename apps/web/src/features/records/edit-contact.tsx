'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { type ContactDetail, ContactDetailSchema } from '@lga/contracts';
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
import { countryOptions } from '@/lib/countries';
import { api } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';
import { nullable, staleToast, OptionSelect } from './form-parts';

const editContactForm = z.object({
  firstName: z.string().max(100),
  lastName: z.string().max(100),
  email: z.union([z.literal(''), z.email('Enter a valid business email address.').max(254)]),
  title: z.string().max(200),
  linkedinUrl: z.union([
    z.literal(''),
    z
      .string()
      .max(300)
      .regex(/linkedin\.com\//i, 'Enter a LinkedIn profile URL.'),
  ]),
  country: z.string(),
});
type EditContactForm = z.infer<typeof editContactForm>;

/** DISC-06 AC1: edit contact fields (If-Match); each change is recorded as a manual source. */
export function EditContactDialog({
  contact,
  open,
  onOpenChange,
}: {
  contact: ContactDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { base } = useWorkspace();
  const router = useRouter();
  const initial: EditContactForm = {
    firstName: contact.firstName ?? '',
    lastName: contact.lastName ?? '',
    email: contact.email ?? '',
    title: contact.title ?? '',
    linkedinUrl: contact.linkedinUrl ?? '',
    country: contact.country ?? '',
  };
  const form = useForm<EditContactForm>({
    resolver: zodResolver(editContactForm),
    mode: 'onBlur',
    values: initial,
  });
  const editCountry = useWatch({ control: form.control, name: 'country' });
  const errors = form.formState.errors;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Edit contact</DialogTitle>
          <DialogDescription>
            Changed fields are recorded as entered by you, with today&apos;s date.
          </DialogDescription>
        </DialogHeader>
        <form
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={form.handleSubmit(async (v) => {
            const changed = Object.fromEntries(
              (Object.keys(v) as Array<keyof EditContactForm>)
                .filter((k) => v[k].trim() !== initial[k])
                .map((k) => [k, nullable(v[k])]),
            );
            if (Object.keys(changed).length === 0) {
              onOpenChange(false);
              return;
            }
            try {
              await api(`${base}/contacts/${contact.id}`, ContactDetailSchema, {
                method: 'PATCH',
                headers: { 'if-match': `W/"${contact.rowVersion}"` },
                body: changed,
              });
              toast.success('Contact saved.');
              onOpenChange(false);
              router.refresh();
            } catch (error) {
              if (error instanceof ApiError && error.status === 412) {
                onOpenChange(false);
                staleToast(router);
                return;
              }
              applyApiError(error, form.setError, Object.keys(initial));
            }
          })}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="First name" error={errors.firstName?.message}>
              {(p) => <Input {...p} {...form.register('firstName')} />}
            </Field>
            <Field label="Last name" error={errors.lastName?.message}>
              {(p) => <Input {...p} {...form.register('lastName')} />}
            </Field>
          </div>
          <Field
            label="Business email"
            error={errors.email?.message}
            hint="A new address shows as unverified until it is checked."
          >
            {(p) => <Input {...p} type="email" {...form.register('email')} />}
          </Field>
          <Field label="Job title" error={errors.title?.message}>
            {(p) => <Input {...p} {...form.register('title')} />}
          </Field>
          <Field label="LinkedIn profile URL" error={errors.linkedinUrl?.message}>
            {(p) => <Input {...p} type="url" {...form.register('linkedinUrl')} />}
          </Field>
          <Field label="Country">
            {(p) => (
              <OptionSelect
                id={p.id}
                value={editCountry}
                onChange={(v) => form.setValue('country', v)}
                options={countryOptions()}
                placeholder="Not set"
              />
            )}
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
