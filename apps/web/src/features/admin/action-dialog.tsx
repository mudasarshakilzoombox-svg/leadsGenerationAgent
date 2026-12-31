'use client';

// Building blocks of the Super Admin console (ADR-0071). Every change goes through ActionDialog:
// a reason, a recent confirmation (a code from the app) and a plain result.
import { Button } from '@lga/ui/components/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { Textarea } from '@lga/ui/components/input';
import { useQueryClient } from '@tanstack/react-query';
import { type FormEvent, type ReactNode, useState } from 'react';
import { toast } from 'sonner';
import { Field, FormMessage, SubmitButton } from '@/components/forms';
import { useAdminAction } from './use-admin-action';

/** A change with its reason. `onSubmit` throws to show what went wrong; the dialog stays open. */
export function ActionDialog({
  open,
  onOpenChange,
  title,
  description,
  submitLabel,
  destructive = false,
  valid = true,
  minReason = 3,
  reasonHint,
  done,
  onSubmit,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  submitLabel: string;
  destructive?: boolean;
  valid?: boolean;
  minReason?: number;
  /** Who reads the reason. */
  reasonHint: string;
  done?: string;
  onSubmit: (reason: string) => Promise<void>;
  children?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const { run, dialog } = useAdminAction();
  const [reason, setReason] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const close = () => {
    setReason('');
    setError(null);
    onOpenChange(false);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (reason.trim().length < minReason)
      return setError(
        minReason > 3 ? `Say why, in at least ${minReason} characters.` : 'Give a reason.',
      );
    setError(null);
    setPending(true);
    void run(async () => {
      setPending(true);
      await onSubmit(reason.trim());
      if (done) toast.success(done);
      close();
      await queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'admin' && q.queryKey[1] !== 'mfa',
      });
    }, setError).finally(() => setPending(false));
  };
  return (
    <>
      <Dialog open={open} onOpenChange={(o) => (o ? onOpenChange(true) : close())}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription asChild>
              <div className="space-y-2">{description}</div>
            </DialogDescription>
          </DialogHeader>
          <form method="post" noValidate className="space-y-4" onSubmit={submit}>
            {children}
            <Field label="Reason" hint={reasonHint}>
              {(p) => (
                <Textarea
                  {...p}
                  rows={2}
                  maxLength={300}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                />
              )}
            </Field>
            {error && <FormMessage tone="error">{error}</FormMessage>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={close}>
                Cancel
              </Button>
              <SubmitButton
                pending={pending}
                disabled={!valid}
                variant={destructive ? 'destructive' : 'default'}
              >
                {submitLabel}
              </SubmitButton>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
      {dialog}
    </>
  );
}
