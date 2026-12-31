'use client';

// Campaign wizard (PRD CAM-01, CAM-02, CAM-03, CAM-06, CAM-07; ADR-0057). New campaigns start
// on Basics; once created, every step autosaves (800 ms debounce, If-Match on the campaign's row
// version). A concurrent change shows a reload prompt instead of overwriting. Review hosts the
// launch panel (drafts, launch checks, Launch or Submit for approval: P3.3, ADR-0058).
import { MAX_MAILBOX_WEIGHT, MailboxListSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Checkbox } from '@lga/ui/components/checkbox';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useQuery } from '@tanstack/react-query';
import { Users } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { StatusBadge } from '@/components/data';
import { FormMessage } from '@/components/forms';
import { EmptyState, ErrorPanel, TableSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { Autosave, StepCard } from './wizard-common';

// ------------------------------------------------------------------ 3 senders

export function SendersStep({ auto }: { auto: Autosave }) {
  const { base, membership, user, href } = useWorkspace();
  const { setup, queue } = auto;
  const manageAll = useCan('mailboxes.manage_all');
  const mailboxes = useQuery({
    queryKey: ['ws', membership.workspace.id, 'mailboxes'],
    queryFn: () => api(`${base}/mailboxes`, MailboxListSchema),
  });
  const [chosen, setChosen] = useState(
    () => new Map(setup.mailboxes.map((m) => [m.inboxConnectionId, m.weight])),
  );
  const save = (next: Map<string, number>) => {
    setChosen(next);
    queue(
      {
        mailboxes: [...next].map(([inboxConnectionId, weight]) => ({ inboxConnectionId, weight })),
      },
      0,
    );
  };
  // Members only pick their own mailboxes (owner decision 2026-12-07); ones already on the
  // campaign stay visible.
  const visible = (mailboxes.data?.items ?? []).filter(
    (m) => manageAll || m.owner?.id === user.id || chosen.has(m.id),
  );
  const editable = setup.editable.config;
  return (
    <StepCard
      title="Senders"
      description="The mailboxes this campaign sends from. Leads are shared out by weight and daily capacity, and each lead keeps one sender."
    >
      {!manageAll && (
        <FormMessage>You can send from your own mailboxes. An Admin can add others.</FormMessage>
      )}
      {mailboxes.isPending ? (
        <TableSkeleton rows={2} columns={3} />
      ) : mailboxes.isError ? (
        <ErrorPanel error={mailboxes.error} onRetry={() => void mailboxes.refetch()} />
      ) : visible.length === 0 ? (
        <EmptyState
          icon={Users}
          title="No mailbox to send from"
          description="Connect a mailbox in Channels first."
          action={
            <Button asChild>
              <Link href={href('integrations')}>Open Channels</Link>
            </Button>
          }
        />
      ) : (
        <ul className="divide-y rounded-lg border">
          {visible.map((m) => {
            const on = chosen.has(m.id);
            const weight = chosen.get(m.id) ?? 1;
            const checkboxId = `sender-${m.id}`;
            return (
              <li
                key={m.id}
                className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <label htmlFor={checkboxId} className="flex min-h-11 min-w-0 items-center gap-3">
                  <Checkbox
                    id={checkboxId}
                    checked={on}
                    disabled={!editable}
                    onChange={(e) => {
                      const next = new Map(chosen);
                      if (e.target.checked) next.set(m.id, 1);
                      else next.delete(m.id);
                      save(next);
                    }}
                  />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{m.emailAddress}</span>
                    <span className="block text-xs text-muted-foreground">
                      {m.effectiveDailyLimit}/day{m.rampingUp ? ' (warming up)' : ''}
                      {m.owner?.name ? ` · ${m.owner.name}` : ''}
                    </span>
                  </span>
                </label>
                <div className="flex items-center gap-3 pl-9 sm:pl-0">
                  {m.status !== 'CONNECTED' && <StatusBadge status={m.status} />}
                  {on && (
                    <Select
                      value={String(weight)}
                      disabled={!editable}
                      onValueChange={(v) => save(new Map(chosen).set(m.id, Number(v)))}
                    >
                      <SelectTrigger
                        aria-label={`Weight for ${m.emailAddress}`}
                        className="h-11 w-28 sm:h-9"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {Array.from({ length: MAX_MAILBOX_WEIGHT }, (_, i) => i + 1).map((w) => (
                          <SelectItem key={w} value={String(w)}>
                            Weight {w}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <p className="text-sm" role="status">
        Combined capacity:{' '}
        <span className="font-semibold tabular">{setup.dailyCapacity} emails a day</span>
        {setup.dailyCap ? ` (campaign cap ${setup.dailyCap})` : ''}
      </p>
    </StepCard>
  );
}
