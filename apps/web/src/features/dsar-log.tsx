'use client';

import {
  type CreateDsarRequest,
  DSAR_NOTES_MAX,
  DSAR_RECEIVED_MAX_AGE_DAYS,
  type DsarDetail,
  DsarDetailSchema,
  type DsarType,
  SuppressionEmailSchema,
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
import { cn } from '@lga/ui/lib/utils';
import { type FormEvent, useId, useState } from 'react';
import { toast } from 'sonner';
import { Field, SubmitButton } from '@/components/forms';
import { api, idempotencyKey } from '@/lib/api/client';
import { ApiError, errorMessage } from '@/lib/api/errors';
import { useWorkspace } from '@/lib/workspace-context';
import { DSAR_TYPE_HINT, DSAR_TYPE_LABEL } from './dsar-parts';

// ------------------------------------------------------------------ log a request

const todayIso = () => new Date().toISOString().slice(0, 10);
const daysAgoIso = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);

/** A past day is sent as the end of that day, so it stays inside the 30-day window. */
function receivedAtOf(day: string): string | undefined {
  if (!day || day >= todayIso()) return undefined;
  return new Date(`${day}T23:59:00`).toISOString();
}

export function LogRequestDialog({
  open,
  onOpenChange,
  onLogged,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLogged: (detail: DsarDetail) => Promise<void>;
}) {
  const { base } = useWorkspace();
  const groupId = useId();
  const [type, setType] = useState<DsarType>('ACCESS');
  const [email, setEmail] = useState('');
  const [day, setDay] = useState(todayIso());
  const [notes, setNotes] = useState('');
  const [errors, setErrors] = useState<{ email?: string; day?: string }>({});
  const [pending, setPending] = useState(false);
  const [key, setKey] = useState(idempotencyKey);

  const reset = () => {
    setType('ACCESS');
    setEmail('');
    setDay(todayIso());
    setNotes('');
    setErrors({});
    setKey(idempotencyKey());
  };
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const parsed = SuppressionEmailSchema.safeParse(email);
    if (!parsed.success) {
      setErrors({ email: parsed.error.issues[0]?.message ?? 'Enter an email address.' });
      return;
    }
    setPending(true);
    try {
      const receivedAt = receivedAtOf(day);
      const body: CreateDsarRequest = {
        type,
        email: parsed.data,
        ...(receivedAt ? { receivedAt } : {}),
        ...(notes.trim() ? { notes: notes.trim() } : {}),
      };
      const detail = await api(`${base}/dsar-requests`, DsarDetailSchema, {
        method: 'POST',
        body,
        headers: { 'Idempotency-Key': key },
      });
      toast.success(`${DSAR_TYPE_LABEL[type]} request logged`);
      reset();
      onOpenChange(false);
      await onLogged(detail);
    } catch (err) {
      if (err instanceof ApiError && err.extensions.reason === 'DSAR_RECEIVED_AT_RANGE') {
        setErrors({ day: errorMessage(err) });
      } else if (err instanceof ApiError && err.fieldErrors.length > 0) {
        setErrors({ email: err.fieldErrors[0]?.message ?? errorMessage(err) });
      } else toast.error(errorMessage(err));
      setKey(idempotencyKey());
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (onOpenChange(o), o || reset())}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Log a data request</DialogTitle>
          <DialogDescription>
            Record a request a person sent you by email or another channel. You have 30 days from
            the day it arrived to answer.
          </DialogDescription>
        </DialogHeader>
        <form method="post" onSubmit={(e) => void submit(e)} noValidate className="space-y-4">
          <fieldset className="space-y-2">
            <legend className="mb-2 text-sm font-medium">Type of request</legend>
            {(['ACCESS', 'ERASURE', 'OBJECTION'] as const).map((t) => (
              <label
                key={t}
                htmlFor={`${groupId}-${t}`}
                className={cn(
                  'flex min-h-11 cursor-pointer items-start gap-3 rounded-md border p-3 text-sm',
                  type === t && 'border-primary bg-accent/40',
                )}
              >
                <input
                  id={`${groupId}-${t}`}
                  type="radio"
                  name={`${groupId}-type`}
                  value={t}
                  checked={type === t}
                  onChange={() => setType(t)}
                  className="mt-0.5 size-4 accent-[var(--primary)]"
                />
                <span>
                  <span className="font-medium">{DSAR_TYPE_LABEL[t]}</span>
                  <span className="block text-muted-foreground">{DSAR_TYPE_HINT[t]}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <Field label="Email address of the person" error={errors.email}>
            {(p) => (
              <Input
                {...p}
                type="email"
                autoComplete="off"
                placeholder="name@company.com"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  setErrors({});
                }}
              />
            )}
          </Field>
          <Field
            label="Received on"
            hint={`Today or up to ${DSAR_RECEIVED_MAX_AGE_DAYS} days ago. The due date counts from this day.`}
            error={errors.day}
          >
            {(p) => (
              <Input
                {...p}
                type="date"
                min={daysAgoIso(DSAR_RECEIVED_MAX_AGE_DAYS - 1)}
                max={todayIso()}
                value={day}
                onChange={(e) => {
                  setDay(e.target.value);
                  setErrors({});
                }}
                className="sm:w-48"
              />
            )}
          </Field>
          <Field
            label="Notes (optional)"
            hint="How the request arrived and what you checked. Don't put personal details here."
          >
            {(p) => (
              <Textarea
                {...p}
                rows={3}
                maxLength={DSAR_NOTES_MAX}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
              />
            )}
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <SubmitButton pending={pending} pendingLabel="Logging…">
              Log request
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
