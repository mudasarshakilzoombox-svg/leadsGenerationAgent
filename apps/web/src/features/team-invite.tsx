'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import {
  ASSIGNABLE_ROLE_VALUES,
  type AssignableRole,
  CreateInvitationRequestSchema,
  InvitationSummarySchema,
  type LimitInfo,
} from '@lga/contracts';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useForm, useWatch } from 'react-hook-form';
import { toast } from 'sonner';
import { applyApiError, Field, SubmitButton } from '@/components/forms';
import { limitOfError, LimitReachedPanel } from '@/components/limits';
import { api, idempotencyKey } from '@/lib/api/client';
import { humanize } from '@/lib/format';
import { useWorkspace } from '@/lib/workspace-context';
import { ROLE_HELP } from './team-data';

export function InviteDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
}) {
  const { base, membership } = useWorkspace();
  const queryClient = useQueryClient();
  // One key per user intent (03-api §6): reused if the same submission is retried.
  const [intentKey, setIntentKey] = useState(idempotencyKey);
  const [limit, setLimit] = useState<LimitInfo | null>(null);
  const form = useForm<{ email: string; roleKey: AssignableRole }>({
    resolver: zodResolver(CreateInvitationRequestSchema),
    mode: 'onBlur',
    defaultValues: { email: '', roleKey: 'MEMBER' },
  });
  const roleKey = useWatch({ control: form.control, name: 'roleKey' });
  const submit = form.handleSubmit(async (values) => {
    try {
      await api(`${base}/invitations`, InvitationSummarySchema, {
        method: 'POST',
        body: values,
        headers: { 'Idempotency-Key': intentKey },
      });
      toast.success(`Invitation sent to ${values.email}`);
      setIntentKey(idempotencyKey());
      form.reset();
      onOpenChange(false);
      await queryClient.invalidateQueries({
        queryKey: ['ws', membership.workspace.id, 'invitations'],
      });
    } catch (error) {
      setIntentKey(idempotencyKey());
      const reached = limitOfError(error);
      if (reached) return setLimit(reached);
      applyApiError(error, form.setError, ['email', 'roleKey']);
    }
  });
  return (
    <Dialog open={open} onOpenChange={(o) => (onOpenChange(o), setLimit(null))}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Invite a teammate</DialogTitle>
          <DialogDescription>
            They get an email with a link that is valid for 7 days.
          </DialogDescription>
        </DialogHeader>
        {limit ? (
          <LimitReachedPanel limit={limit} onManagePage />
        ) : (
          <form method="post" onSubmit={submit} noValidate className="space-y-4">
            <Field label="Email" error={form.formState.errors.email?.message}>
              {(p) => <Input {...p} type="email" autoComplete="off" {...form.register('email')} />}
            </Field>
            <Field label="Role" hint={ROLE_HELP[roleKey]}>
              {(p) => (
                <Select
                  value={roleKey}
                  onValueChange={(v) => form.setValue('roleKey', v as AssignableRole)}
                >
                  <SelectTrigger id={p.id} aria-describedby={p['aria-describedby']}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ASSIGNABLE_ROLE_VALUES.map((r) => (
                      <SelectItem key={r} value={r}>
                        {humanize(r)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            </Field>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <SubmitButton pending={form.formState.isSubmitting} pendingLabel="Sending…">
                Send invitation
              </SubmitButton>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
