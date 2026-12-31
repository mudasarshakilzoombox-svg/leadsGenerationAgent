'use client';

// One workspace for a Super Admin (PRD SA-01 to SA-05): numbers, standing, credits, custom limits,
// kill switches and support access. Never contacts or messages: those need support access.
import {
  type AdminWorkspaceDetail,
  AdminWorkspaceDetailSchema,
  AdjustCreditsResultSchema,
  CUSTOM_LIMIT_LABELS,
  type CustomLimitKey,
  SetStandingResultSchema,
} from '@lga/contracts';
import { Checkbox } from '@lga/ui/components/checkbox';
import { Input } from '@lga/ui/components/input';
import { useState } from 'react';
import { toast } from 'sonner';
import { Field } from '@/components/forms';
import { formatCredits } from '@/features/credit-balance';
import { api, idempotencyKey } from '@/lib/api/client';
import { humanize } from '@/lib/format';
import { ActionDialog } from './action-dialog';
import { endOfDay, type Standing, STANDING_TEXT, tomorrow } from './admin-data';
import { Pick } from './workspaces';

interface DialogProps {
  ws: AdminWorkspaceDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function StandingDialog({ ws, ...dialog }: DialogProps) {
  const [standing, setStanding] = useState<Standing>(ws.standing);
  return (
    <ActionDialog
      {...dialog}
      title="Change standing"
      description={STANDING_TEXT[standing]}
      submitLabel="Save"
      destructive={standing === 'SUSPENDED' || standing === 'RESTRICTED'}
      valid={standing !== ws.standing}
      reasonHint="The customer reads it, in the app and by email."
      onSubmit={async (reason) => {
        const res = await api(`/admin/workspaces/${ws.id}/standing`, SetStandingResultSchema, {
          method: 'PATCH',
          body: { standing, reason },
        });
        toast.success(
          `Standing is now ${humanize(res.standing)}.${res.campaignsPaused > 0 ? ` Campaigns paused: ${res.campaignsPaused}.` : ''}`,
        );
      }}
    >
      <Pick
        label="New standing"
        value={standing}
        onChange={(v) => setStanding(v as Standing)}
        options={Object.keys(STANDING_TEXT).map((s) => [s, humanize(s)])}
      />
    </ActionDialog>
  );
}

export function CreditsDialog({ ws, ...dialog }: DialogProps) {
  const [amount, setAmount] = useState('');
  const [until, setUntil] = useState('');
  // One key per intent: a retry of the same change is never applied twice (03-api §6).
  const [key, setKey] = useState(idempotencyKey);
  const credits = Number(amount);
  const adding = credits > 0;
  return (
    <ActionDialog
      {...dialog}
      title="Add or remove credits"
      description={`${formatCredits(ws.creditsAvailable)} available now. Removing never touches credits held by work in progress.`}
      submitLabel={credits < 0 ? 'Remove credits' : 'Add credits'}
      destructive={credits < 0}
      valid={Number.isInteger(credits) && credits !== 0}
      reasonHint="The Owner reads it in the credit history."
      done="Credits updated."
      onSubmit={async (reason) => {
        await api(`/admin/workspaces/${ws.id}/credits`, AdjustCreditsResultSchema, {
          method: 'POST',
          headers: { 'Idempotency-Key': key },
          body: { credits, reason, ...(adding && until ? { expiresAt: endOfDay(until) } : {}) },
        });
        setKey(idempotencyKey());
        setAmount('');
        setUntil('');
      }}
    >
      <Field label="Credits" hint="500 adds, -500 removes.">
        {(p) => (
          <Input
            {...p}
            type="number"
            step={1}
            value={amount}
            onChange={(e) => {
              setAmount(e.target.value);
              setKey(idempotencyKey());
            }}
          />
        )}
      </Field>
      {adding && (
        <Field label="Expire on (optional)" hint="12 months from today when left empty.">
          {(p) => (
            <Input
              {...p}
              type="date"
              min={tomorrow()}
              value={until}
              onChange={(e) => {
                setUntil(e.target.value);
                setKey(idempotencyKey());
              }}
            />
          )}
        </Field>
      )}
    </ActionDialog>
  );
}

export function LimitDialog({
  ws,
  limitKey,
  ...dialog
}: DialogProps & { limitKey: CustomLimitKey }) {
  const [value, setValue] = useState(String(ws.limits[limitKey] ?? ''));
  const [unlimited, setUnlimited] = useState(false);
  const [until, setUntil] = useState('');
  const n = Number(value);
  return (
    <ActionDialog
      {...dialog}
      title={`${CUSTOM_LIMIT_LABELS[limitKey]}: custom limit`}
      description="It replaces what the plan and add-ons give, until it ends."
      submitLabel="Set limit"
      valid={unlimited || (value !== '' && Number.isInteger(n) && n >= 0)}
      reasonHint="The Owner and Admins read it in the audit log."
      done="Limit set."
      onSubmit={async (reason) => {
        await api(`/admin/workspaces/${ws.id}/limits/${limitKey}`, AdminWorkspaceDetailSchema, {
          method: 'PUT',
          body: {
            value: unlimited ? null : n,
            expiresAt: until ? endOfDay(until) : null,
            reason,
          },
        });
      }}
    >
      <Field label="Limit">
        {(p) => (
          <Input
            {...p}
            type="number"
            min={0}
            step={1}
            disabled={unlimited}
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
        )}
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox checked={unlimited} onChange={(e) => setUnlimited(e.target.checked)} />
        Unlimited
      </label>
      <Field label="Ends on (optional)" hint="Stays until you end it when left empty.">
        {(p) => (
          <Input
            {...p}
            type="date"
            min={tomorrow()}
            value={until}
            onChange={(e) => setUntil(e.target.value)}
          />
        )}
      </Field>
    </ActionDialog>
  );
}

export function EndLimitDialog({
  ws,
  limitKey,
  ...dialog
}: DialogProps & { limitKey: CustomLimitKey }) {
  return (
    <ActionDialog
      {...dialog}
      title={`End the custom limit: ${CUSTOM_LIMIT_LABELS[limitKey]}`}
      description="The plan and add-ons decide again from now on. Nothing is deleted."
      submitLabel="End limit"
      reasonHint="The Owner and Admins read it in the audit log."
      done="Custom limit ended."
      onSubmit={async (reason) => {
        await api(`/admin/workspaces/${ws.id}/limits/${limitKey}/end`, AdminWorkspaceDetailSchema, {
          method: 'POST',
          body: { reason },
        });
      }}
    />
  );
}
