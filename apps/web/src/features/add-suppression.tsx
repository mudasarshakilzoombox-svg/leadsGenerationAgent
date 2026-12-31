'use client';

import {
  CreateSuppressionResponseSchema,
  MANUAL_SUPPRESSION_REASONS,
  SuppressionDomainSchema,
  SuppressionEmailSchema,
  type SuppressionKind,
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
import { Input, Textarea } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { type FormEvent, useState } from 'react';
import { toast } from 'sonner';
import { FilterPills } from '@/components/data';
import { Field, SubmitButton } from '@/components/forms';
import { api } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';
import { SUPPRESSION_REASON_LABEL } from './suppression-labels';

// ------------------------------------------------------------------ suppression list

export function AddSuppressionDialog({
  open,
  onOpenChange,
  onAdded,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAdded: () => Promise<void>;
}) {
  const { base } = useWorkspace();
  const [kind, setKind] = useState<SuppressionKind>('EMAIL');
  const [value, setValue] = useState('');
  const [reason, setReason] = useState<(typeof MANUAL_SUPPRESSION_REASONS)[number]>('MANUAL');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  const reset = () => {
    setValue('');
    setNote('');
    setError(null);
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = (kind === 'EMAIL' ? SuppressionEmailSchema : SuppressionDomainSchema).safeParse(
      value,
    );
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? 'Check the value.');
      return;
    }
    setPending(true);
    try {
      const res = await api(`${base}/suppressions`, CreateSuppressionResponseSchema, {
        method: 'POST',
        body: {
          [kind === 'EMAIL' ? 'email' : 'domain']: parsed.data,
          reason,
          ...(note.trim() ? { note: note.trim() } : {}),
        },
      });
      toast.success(
        res.alreadySuppressed
          ? `${parsed.data} was already suppressed`
          : `${parsed.data} is now suppressed`,
      );
      reset();
      onOpenChange(false);
      await onAdded();
    } catch (err) {
      if (err instanceof ApiError && err.fieldErrors.length > 0) {
        setError(err.fieldErrors[0]?.message ?? errorMessage(err));
      } else toast.error(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (onOpenChange(o), o || reset())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Suppress an address or domain</DialogTitle>
          <DialogDescription>
            Suppressed people are never added as contacts, charged for or emailed. A domain also
            covers its subdomains.
          </DialogDescription>
        </DialogHeader>
        <form method="post" onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
          <FilterPills<SuppressionKind>
            label="What to suppress"
            options={[
              { value: 'EMAIL', label: 'Email address' },
              { value: 'DOMAIN', label: 'Domain' },
            ]}
            value={kind}
            onChange={(v) => {
              if (v) setKind(v);
              setError(null);
            }}
          />
          <Field label={kind === 'EMAIL' ? 'Email address' : 'Domain'} error={error ?? undefined}>
            {(p) => (
              <Input
                {...p}
                type={kind === 'EMAIL' ? 'email' : 'text'}
                autoComplete="off"
                placeholder={kind === 'EMAIL' ? 'name@company.com' : 'company.com'}
                value={value}
                onChange={(e) => {
                  setValue(e.target.value);
                  setError(null);
                }}
              />
            )}
          </Field>
          <Field label="Reason">
            {(p) => (
              <Select value={reason} onValueChange={(v) => setReason(v as typeof reason)}>
                <SelectTrigger id={p.id} aria-describedby={p['aria-describedby']}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {MANUAL_SUPPRESSION_REASONS.map((r) => (
                    <SelectItem key={r} value={r}>
                      {SUPPRESSION_REASON_LABEL[r]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            )}
          </Field>
          <Field label="Note (optional)" hint="Visible to Owners and Admins only.">
            {(p) => (
              <Textarea
                {...p}
                rows={2}
                maxLength={500}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            )}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={pending} pendingLabel="Adding…">
              Suppress
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
