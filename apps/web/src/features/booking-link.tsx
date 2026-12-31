'use client';

// The person's own booking link (PRD MTG-01): suggested replies offer it before the workspace's.
import { BookingLinksSchema, BookingUrlSchema } from '@lga/contracts';
import { zodResolver } from '@hookform/resolvers/zod';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { Input } from '@lga/ui/components/input';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarDays } from 'lucide-react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { CardSkeleton, ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';

export const BookingFormSchema = z.object({ url: BookingUrlSchema.or(z.literal('')) });

export function PersonalBookingLinkCard() {
  const { base, membership } = useWorkspace();
  const links = useQuery({
    queryKey: ['ws', membership.workspace.id, 'booking-link'],
    queryFn: () => api(`${base}/booking-link`, BookingLinksSchema),
  });
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <CalendarDays className="size-4 text-muted-foreground" aria-hidden /> Your booking link
        </CardTitle>
        <CardDescription>
          The page where people pick a time with you, for example Calendly or Cal.com. Suggested
          replies offer it in {membership.workspace.name}.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {links.isPending ? (
          <CardSkeleton />
        ) : links.isError ? (
          <ErrorPanel error={links.error} onRetry={() => void links.refetch()} />
        ) : (
          <LinkForm personal={links.data.personal} workspace={links.data.workspace} />
        )}
      </CardContent>
    </Card>
  );
}

function LinkForm({ personal, workspace }: { personal: string | null; workspace: string | null }) {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  const form = useForm<z.infer<typeof BookingFormSchema>>({
    resolver: zodResolver(BookingFormSchema),
    defaultValues: { url: personal ?? '' },
  });
  return (
    <form
      method="post"
      noValidate
      className="space-y-4"
      onSubmit={form.handleSubmit(async ({ url }) => {
        try {
          const next = await api(`${base}/booking-link`, BookingLinksSchema, {
            method: 'PUT',
            body: { url: url || null },
          });
          qc.setQueryData(['ws', membership.workspace.id, 'booking-link'], next);
          form.reset({ url: next.personal ?? '' });
          toast.success(next.personal ? 'Booking link saved.' : 'Booking link removed.');
        } catch (error) {
          applyApiError(error, form.setError, ['url']);
        }
      })}
    >
      <Field
        label="Booking link"
        error={form.formState.errors.url?.message}
        hint={
          workspace
            ? 'Leave it empty to use the link of the workspace.'
            : 'The workspace has no link, so without one no link is offered.'
        }
      >
        {(p) => (
          <Input
            {...p}
            type="url"
            inputMode="url"
            placeholder="https://cal.com/your-name"
            {...form.register('url')}
          />
        )}
      </Field>
      <SubmitButton pending={form.formState.isSubmitting} disabled={!form.formState.isDirty}>
        Save booking link
      </SubmitButton>
    </form>
  );
}
