'use client';

// Upcoming and past meetings (PRD MTG-02 AC3).
import { ACTIVE_MEETING_STATUSES, type MeetingItem, MeetingItemSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@lga/ui/components/tabs';
import { useQuery } from '@tanstack/react-query';
import { CalendarDays, ExternalLink, MessageSquare } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { z } from 'zod';
import { PageHeader, StatusBadge } from '@/components/data';
import { ComingSoon, EmptyState, ErrorPanel, PhaseNote, TableSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';
import { formatDate } from '@/lib/format';
import { PHASE } from '@/lib/navigation';
import { useWorkspace } from '@/lib/workspace-context';
import { LogMeetingForAnyone, MeetingActions } from './meeting-actions';
import { meetingWhen } from './meeting-time';

type When = 'upcoming' | 'past';
const ListSchema = z.object({ data: z.array(MeetingItemSchema) });

export function MeetingsView({ upcoming }: { upcoming: MeetingItem[] }) {
  const { base, membership } = useWorkspace();
  const [when, setWhen] = useState<When>('upcoming');
  const meetings = useQuery({
    queryKey: ['ws', membership.workspace.id, 'meetings', when],
    queryFn: () => api(`${base}/meetings?when=${when}`, ListSchema),
    ...(when === 'upcoming' ? { initialData: { data: upcoming }, staleTime: 30_000 } : {}),
  });
  return (
    <div className="space-y-6">
      <PageHeader
        title="Meetings"
        description="Meetings that came out of your campaigns and inbox."
        actions={
          <>
            <ComingSoon
              phase={PHASE.meetings}
              label="Connect calendar"
              icon={CalendarDays}
              reason="Google, Microsoft, Cal.com or Calendly."
            />
            <LogMeetingForAnyone />
          </>
        }
      />
      <Tabs value={when} onValueChange={(v) => setWhen(v as When)}>
        <TabsList>
          <TabsTrigger value="upcoming">Upcoming</TabsTrigger>
          <TabsTrigger value="past">Past</TabsTrigger>
        </TabsList>
        {(['upcoming', 'past'] as const).map((tab) => (
          <TabsContent key={tab} value={tab} className="pt-4">
            {meetings.isPending ? (
              <TableSkeleton rows={4} />
            ) : !meetings.data ? (
              <ErrorPanel error={meetings.error} onRetry={() => void meetings.refetch()} />
            ) : (
              <MeetingList when={tab} rows={meetings.data.data} />
            )}
          </TabsContent>
        ))}
      </Tabs>
      <PhaseNote phase={PHASE.meetings}>
        calendar sync, reminders and meeting outcomes. Until then, keep your own calendar up to
        date.
      </PhaseNote>
    </div>
  );
}

function MeetingList({ when, rows }: { when: When; rows: MeetingItem[] }) {
  const { href } = useWorkspace();
  if (rows.length === 0)
    return (
      <EmptyState
        icon={CalendarDays}
        title={when === 'upcoming' ? 'No upcoming meetings' : 'No past meetings'}
        description={
          when === 'upcoming'
            ? 'When someone agrees to meet, log it here or in the inbox. Their sequence stops and the meeting counts in your reports.'
            : 'Meetings that are over or canceled appear here.'
        }
        {...(when === 'upcoming'
          ? {
              action: <LogMeetingForAnyone />,
              secondary: (
                <Button asChild variant="outline" className="h-11 sm:h-9">
                  <Link href={href('settings?tab=workspace')}>Set booking link</Link>
                </Button>
              ),
            }
          : {})}
      />
    );
  return (
    <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
      {rows.map((m) => (
        <MeetingCard key={m.id} meeting={m} />
      ))}
    </ul>
  );
}

const link =
  'inline-flex min-h-11 max-w-full items-center gap-1 text-xs text-muted-foreground hover:underline sm:min-h-6';

function MeetingCard({ meeting: m }: { meeting: MeetingItem }) {
  const { href } = useWorkspace();
  const zone = m.timezone ? { timeZone: m.timezone } : {};
  const active = (ACTIVE_MEETING_STATUSES as readonly string[]).includes(m.status);
  return (
    <li className="flex gap-4 rounded-lg border bg-card p-4">
      <div className="flex w-14 shrink-0 flex-col items-center justify-center self-start rounded-md bg-brand-soft py-2 text-brand-text">
        <span className="text-xs font-medium uppercase">
          {formatDate(m.startsAt, { month: 'short', ...zone })}
        </span>
        <span className="text-xl font-semibold">
          {formatDate(m.startsAt, { day: 'numeric', ...zone })}
        </span>
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex items-center justify-between gap-2">
          {m.contact ? (
            <Link
              href={href(`contacts/${m.contact.id}`)}
              className="inline-flex min-h-11 min-w-0 items-center font-medium hover:underline sm:min-h-6"
            >
              <span className="truncate">{m.contact.fullName ?? m.contact.email ?? 'Contact'}</span>
            </Link>
          ) : (
            <p className="font-medium">Meeting</p>
          )}
          <StatusBadge status={m.status} />
        </div>
        <p className="text-sm text-muted-foreground">
          {meetingWhen(m)}
          {m.hostName && ` · Host: ${m.hostName}`}
        </p>
        {m.notes && <p className="text-sm break-words whitespace-pre-wrap">{m.notes}</p>}
        <div className="flex flex-wrap items-center gap-x-4">
          {m.meetingUrl && active && (
            <a
              href={m.meetingUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center gap-1 text-sm font-medium text-brand-text hover:underline sm:min-h-6"
            >
              Join meeting <ExternalLink className="size-3.5" aria-hidden />
            </a>
          )}
          {m.conversationId && (
            <Link href={href(`inbox?c=${m.conversationId}`)} className={link}>
              <MessageSquare className="size-3.5" aria-hidden /> Conversation
            </Link>
          )}
          {m.campaign && (
            <Link href={href(`campaigns/${m.campaign.id}`)} className={link}>
              <span className="truncate">From {m.campaign.name}</span>
            </Link>
          )}
        </div>
        {active && (
          <div className="-ml-3">
            <MeetingActions meeting={m} />
          </div>
        )}
      </div>
    </li>
  );
}
