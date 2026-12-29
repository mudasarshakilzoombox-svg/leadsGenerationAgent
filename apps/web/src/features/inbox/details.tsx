'use client';

// Who the person is and which campaign the thread belongs to (INB-04 AC1).
import type { ConversationDetail } from '@lga/contracts';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { DetailList, ScoreBadge } from '@/components/data';
import { humanize } from '@/lib/format';
import { useWorkspace } from '@/lib/workspace-context';

const link = 'inline-flex min-h-11 items-center underline underline-offset-4 sm:min-h-0';

export function ConversationDetails({ data }: { data: ConversationDetail }) {
  const { href } = useWorkspace();
  const { contact, context: c } = data;
  if (!contact)
    return (
      <p className="text-sm text-muted-foreground">
        This message matches none of your contacts, so it is under Other.
      </p>
    );
  const items: { label: string; value: ReactNode }[] = [
    {
      label: 'Contact',
      value: (
        <Link href={href(`contacts/${contact.id}`)} className={link}>
          {contact.fullName ?? contact.email ?? 'Open contact'}
        </Link>
      ),
    },
    { label: 'Email', value: <span className="break-all">{contact.email ?? '—'}</span> },
    { label: 'Role', value: [c?.title, c?.company].filter(Boolean).join(' at ') || '—' },
  ];
  if (c?.stage)
    items.push(
      { label: 'Lead', value: <ScoreBadge tier={c.tier} score={c.score} /> },
      { label: 'Stage', value: humanize(c.stage) },
    );
  if (c?.campaign)
    items.push(
      {
        label: 'Campaign',
        value: (
          <Link href={href(`campaigns/${c.campaign.id}`)} className={link}>
            {c.campaign.name}
          </Link>
        ),
      },
      {
        label: 'In this campaign',
        value: [
          c.recipientStatus && humanize(c.recipientStatus),
          c.stepOrder ? `after step ${c.stepOrder}` : null,
        ]
          .filter(Boolean)
          .join(' '),
      },
    );
  items.push({
    label: 'Mailbox',
    value: <span className="break-all">{data.mailbox.emailAddress}</span>,
  });
  return <DetailList items={items} />;
}
