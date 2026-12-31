'use client';

// Kill switches (PRD SA-03, ADR-0062): stop sending, AI or a provider at once.
import { LocalTime, useLocalDates } from '@/components/local-time';
import {
  KILL_SWITCH_SCOPES,
  KillSwitchSchema,
  type KillSwitchScope,
  SetKillSwitchResultSchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Checkbox } from '@lga/ui/components/checkbox';
import { Input } from '@lga/ui/components/input';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { OctagonPause } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';
import { z } from 'zod';
import { StatusBadge } from '@/components/data';
import { Field } from '@/components/forms';
import { ConfirmDialog, EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';
import { api, toQuery } from '@/lib/api/client';

import { ActionDialog } from './action-dialog';
import { reasonOf } from './admin-data';
import { useAdminAction } from './use-admin-action';
import { Pick } from './workspaces';

export const SCOPE_LABEL: Record<KillSwitchScope, string> = {
  SENDING_GLOBAL: 'All sending, everywhere',
  SENDING_WORKSPACE: 'All sending of one workspace',
  SENDING_MAILBOX: 'Sending from one mailbox',
  AI_GLOBAL: 'All AI, everywhere',
  AI_WORKSPACE: 'All AI of one workspace',
  AI_TASK: 'One AI task',
  PROVIDER: 'One data provider',
};
const NEEDS_WORKSPACE: readonly KillSwitchScope[] = [
  'SENDING_WORKSPACE',
  'SENDING_MAILBOX',
  'AI_WORKSPACE',
];
const TARGET: Partial<Record<KillSwitchScope, { label: string; hint: string }>> = {
  SENDING_MAILBOX: { label: 'Mailbox id', hint: 'From the Channels page, in support view.' },
  AI_TASK: { label: 'AI task', hint: 'For example draft.generate or reply.suggest.' },
  PROVIDER: { label: 'Provider', hint: 'For example hunter, apollo or millionverifier.' },
};

export function SetSwitchDialog({
  workspaceId,
  ...dialog
}: {
  /** Fixed on a workspace's own page. */
  workspaceId?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const scopes = workspaceId ? NEEDS_WORKSPACE : KILL_SWITCH_SCOPES;
  const [scope, setScope] = useState<KillSwitchScope>(scopes[0]!);
  const [ws, setWs] = useState('');
  const [target, setTarget] = useState('');
  const needsWorkspace = NEEDS_WORKSPACE.includes(scope);
  const targetField = TARGET[scope];
  const wsId = workspaceId ?? ws.trim();
  return (
    <ActionDialog
      open={dialog.open}
      onOpenChange={dialog.onOpenChange}
      title="Turn on a kill switch"
      description="It works at once and stays on until someone turns it off. Campaigns keep their place."
      submitLabel="Turn on"
      destructive
      valid={(!needsWorkspace || wsId !== '') && (!targetField || target.trim() !== '')}
      reasonHint="Kept in the platform log. Customers only see that sending is paused."
      onSubmit={async (reason) => {
        const res = await api('/admin/kill-switches', SetKillSwitchResultSchema, {
          method: 'POST',
          body: {
            scope,
            reason,
            ...(needsWorkspace ? { workspaceId: wsId } : {}),
            ...(targetField ? { target: target.trim() } : {}),
          },
        });
        toast.success(res.created ? 'The kill switch is on.' : 'It was already on.');
        setTarget('');
      }}
    >
      <Pick
        label="What to stop"
        value={scope}
        onChange={(v) => setScope(v as KillSwitchScope)}
        options={scopes.map((s) => [s, SCOPE_LABEL[s]])}
        className="w-full"
      />
      {needsWorkspace && !workspaceId && (
        <Field label="Workspace id" hint="From the workspace's page in this console.">
          {(p) => <Input {...p} value={ws} onChange={(e) => setWs(e.target.value)} />}
        </Field>
      )}
      {targetField && (
        <Field label={targetField.label} hint={targetField.hint}>
          {(p) => <Input {...p} value={target} onChange={(e) => setTarget(e.target.value)} />}
        </Field>
      )}
    </ActionDialog>
  );
}

export function ClearSwitchDialog({
  id,
  open,
  onOpenChange,
}: {
  id: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const { run, dialog } = useAdminAction();
  const [pending, setPending] = useState(false);
  const clear = () => {
    setPending(true);
    void run(async () => {
      await api(`/admin/kill-switches/${id}`, z.object({ killSwitch: KillSwitchSchema }), {
        method: 'DELETE',
      });
      toast.success('The kill switch is off.');
      onOpenChange(false);
      await queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] === 'admin' && q.queryKey[1] !== 'mfa',
      });
    }).finally(() => setPending(false));
  };
  return (
    <>
      <ConfirmDialog
        open={open}
        onOpenChange={onOpenChange}
        title="Turn this kill switch off?"
        consequence="Whatever it stopped starts again within a minute."
        confirmLabel="Turn off"
        destructive={false}
        pending={pending}
        onConfirm={clear}
      />
      {dialog}
    </>
  );
}

export function KillSwitchesView() {
  const { localDateTime } = useLocalDates();
  const [includeCleared, setIncludeCleared] = useState(false);
  const [setting, setSetting] = useState(false);
  const [clearing, setClearing] = useState<string | null>(null);
  const query = useQuery({
    queryKey: ['admin', 'kill-switches', includeCleared],
    queryFn: () =>
      api(
        `/admin/kill-switches${toQuery({ includeCleared: String(includeCleared) })}`,
        z.object({ data: z.array(KillSwitchSchema) }),
      ),
  });
  const rows = query.data?.data ?? [];
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={includeCleared}
            onChange={(e) => setIncludeCleared(e.target.checked)}
          />
          Show the ones that are off
        </label>
        <Button variant="destructive" onClick={() => setSetting(true)}>
          <OctagonPause aria-hidden /> Turn on a kill switch
        </Button>
      </div>
      {query.isPending ? (
        <TableSkeleton rows={3} />
      ) : query.isError ? (
        <ErrorPanel message={reasonOf(query.error)} onRetry={() => void query.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={OctagonPause}
          title="No kill switch is on"
          description="Sending, AI and providers work normally."
        />
      ) : (
        <ul className="divide-y rounded-lg border bg-card text-sm">
          {rows.map((k) => (
            <li key={k.id} className="flex items-center gap-4 p-4">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="flex items-center gap-2 font-medium">
                  {SCOPE_LABEL[k.scope]}
                  <StatusBadge
                    status={k.clearedAt ? 'DRAFT' : 'FAILED'}
                    label={k.clearedAt ? 'Off' : 'On'}
                  />
                </p>
                <p>{k.reason}</p>
                <p className="text-muted-foreground">
                  On since <LocalTime iso={k.setAt} time />
                  {k.clearedAt && `, off since ${localDateTime(k.clearedAt)}`}
                  {k.target && ` · ${k.target}`}
                  {k.workspaceId && (
                    <>
                      {' · '}
                      <Link href={`/admin/workspaces/${k.workspaceId}`} className="underline">
                        Open workspace
                      </Link>
                    </>
                  )}
                </p>
              </div>
              {!k.clearedAt && (
                <Button variant="outline" onClick={() => setClearing(k.id)}>
                  Turn off
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      <SetSwitchDialog open={setting} onOpenChange={setSetting} />
      {clearing && (
        <ClearSwitchDialog id={clearing} open onOpenChange={(o) => !o && setClearing(null)} />
      )}
    </div>
  );
}
