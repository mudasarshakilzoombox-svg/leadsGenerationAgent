'use client';

// The workspace's audit log (PRD CMP-06, ADR-0071): who did what and when, in plain sentences.
import { LocalTime } from '@/components/local-time';
import {
  AUDIT_GROUP_KEYS,
  AUDIT_GROUPS,
  type AuditLogItem,
  AuditLogItemSchema,
  MemberSummarySchema,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Input } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { useQuery } from '@tanstack/react-query';
import { ScrollText } from 'lucide-react';
import { useState } from 'react';
import { z } from 'zod';
import { type Column, DataTable, LoadMore } from '@/components/data-table';
import { PageHeader } from '@/components/data';
import { EmptyState, ErrorPanel, PermissionPanel, TableSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';

import { useWorkspaceList } from '@/lib/use-list';
import { useCan, useWorkspace } from '@/lib/workspace-context';

const ANY = 'any';

export function actorName(actor: AuditLogItem['actor']): string {
  if (actor.kind === 'SUPPORT') return 'Support';
  if (actor.kind === 'SYSTEM') return 'The system';
  return actor.name ?? 'A former member';
}

const COLUMNS: Column<AuditLogItem>[] = [
  {
    key: 'what',
    header: 'What happened',
    cell: (r) => (
      <span className="whitespace-normal">
        {actorName(r.actor)} <span className="font-normal">{r.text}</span>
      </span>
    ),
    mobile: 'title',
  },
  {
    key: 'detail',
    header: 'Details',
    cell: (r) => (
      <span className="block max-w-md whitespace-normal text-muted-foreground">
        {r.detail ?? '—'}
      </span>
    ),
    mobile: 'subtitle',
  },
  { key: 'at', header: 'When', cell: (r) => <LocalTime iso={r.at} time />, mobile: 'meta' },
];

export function AuditLogView() {
  const { href } = useWorkspace();
  const allowed = useCan('audit.view');
  return (
    <div className="space-y-6">
      <PageHeader
        title="Audit log"
        description="Who changed what in this workspace, and when our support looked in."
        back={{ href: href('settings'), label: 'Settings' }}
      />
      {allowed ? <AuditLogList /> : <PermissionPanel what="the audit log" />}
    </div>
  );
}

function AuditLogList() {
  const { base, membership } = useWorkspace();
  const [group, setGroup] = useState(ANY);
  const [actor, setActor] = useState(ANY);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const members = useQuery({
    queryKey: ['ws', membership.workspace.id, 'members'],
    queryFn: () => api(`${base}/members`, z.object({ data: z.array(MemberSummarySchema) })),
  });
  const list = useWorkspaceList('audit-log', AuditLogItemSchema, {
    group: group === ANY ? undefined : group,
    actor: actor === ANY ? undefined : actor,
    from: from || undefined,
    to: to || undefined,
  });
  const filtered = group !== ANY || actor !== ANY || from !== '' || to !== '';
  const people: [string, string][] = [
    [ANY, 'Everyone'],
    ...(members.data?.data ?? []).map((m): [string, string] => [m.userId, m.name ?? m.email]),
    ['support', 'Support'],
    ['system', 'The system'],
  ];
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">
        <Select value={group} onValueChange={setGroup}>
          <SelectTrigger aria-label="What" className="sm:w-56">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>Everything</SelectItem>
            {AUDIT_GROUP_KEYS.map((g) => (
              <SelectItem key={g} value={g}>
                {AUDIT_GROUPS[g]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={actor} onValueChange={setActor}>
          <SelectTrigger aria-label="Who" className="sm:w-48">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {people.map(([id, label]) => (
              <SelectItem key={id} value={id}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          type="date"
          aria-label="From"
          className="sm:w-40"
          value={from}
          max={to || undefined}
          onChange={(e) => setFrom(e.target.value)}
        />
        <Input
          type="date"
          aria-label="To"
          className="sm:w-40"
          value={to}
          min={from || undefined}
          onChange={(e) => setTo(e.target.value)}
        />
      </div>
      {list.isPending ? (
        <TableSkeleton columns={3} />
      ) : list.isError && list.rows.length === 0 ? (
        <ErrorPanel
          title="The audit log could not be loaded"
          message={errorMessage(list.error)}
          onRetry={() => void list.refetch()}
        />
      ) : list.rows.length === 0 ? (
        <EmptyState
          icon={ScrollText}
          title={filtered ? 'Nothing matches' : 'Nothing recorded yet'}
          description={
            filtered
              ? 'Choose other dates, people or topics.'
              : 'Changes to settings, members, campaigns and data appear here.'
          }
          {...(filtered
            ? {
                action: (
                  <Button
                    variant="outline"
                    className="h-11 sm:h-9"
                    onClick={() => {
                      setGroup(ANY);
                      setActor(ANY);
                      setFrom('');
                      setTo('');
                    }}
                  >
                    Clear filters
                  </Button>
                ),
              }
            : {})}
        />
      ) : (
        <DataTable
          columns={COLUMNS}
          rows={list.rows}
          caption="Audit log"
          footer={
            <LoadMore
              hasMore={list.hasNextPage}
              loading={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            />
          }
        />
      )}
    </div>
  );
}
