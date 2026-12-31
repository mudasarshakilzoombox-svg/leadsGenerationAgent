'use client';

import { LocalTime } from '@/components/local-time';
import { type LeadListItem, LeadListItemSchema } from '@lga/contracts';
import { ListChecks } from 'lucide-react';
import { PageHeader } from '@/components/data';
import { EmptyState } from '@/components/states';

import { useWorkspaceList } from '@/lib/use-list';
import { useWorkspace } from '@/lib/workspace-context';
import { Initial, ListBody } from './list-body';
import { NewListButton } from './add-buttons';

export function LeadListsView({ initial }: { initial: Initial<LeadListItem> }) {
  const { href } = useWorkspace();
  const query = useWorkspaceList('lead-lists', LeadListItemSchema, {}, { ...initial, params: {} });
  return (
    <div className="space-y-6">
      <PageHeader
        title="Lead Lists"
        description="Group leads to enroll them in campaigns together."
        actions={<NewListButton />}
      />
      <ListBody
        query={query}
        caption="Lead lists"
        href={(l: LeadListItem) => href(`lead-lists/${l.id}`)}
        filtered={false}
        onClear={() => undefined}
        empty={
          <EmptyState
            icon={ListChecks}
            title="Lists you create will appear here"
            description="Save leads into lists to reuse them across campaigns. Add contacts from the Contacts page."
            action={<NewListButton />}
          />
        }
        columns={[
          { key: 'name', header: 'List', mobile: 'title', cell: (l) => l.name },
          {
            key: 'desc',
            header: 'Description',
            mobile: 'subtitle',
            priority: 2,
            cell: (l) => <span className="text-muted-foreground">{l.description ?? '—'}</span>,
          },
          {
            key: 'members',
            header: 'Leads',
            align: 'right',
            mobile: 'meta',
            cell: (l) => `${l.membersCount} leads`,
          },
          {
            key: 'created',
            header: 'Created',
            align: 'right',
            priority: 3,
            cell: (l) => <LocalTime iso={l.createdAt} />,
          },
        ]}
      />
    </div>
  );
}
