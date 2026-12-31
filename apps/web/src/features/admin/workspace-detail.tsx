'use client';

// One workspace for a Super Admin (PRD SA-01 to SA-05): numbers, standing, credits, custom limits,
// kill switches and support access. Never contacts or messages: those need support access.
import { LocalTime, RelativeTime, useLocalDates } from '@/components/local-time';
import {
  type AdminWorkspaceDetail,
  AdminWorkspaceDetailSchema,
  CUSTOM_LIMIT_KEYS,
  CUSTOM_LIMIT_LABELS,
  type CustomLimitKey,
} from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { useQuery } from '@tanstack/react-query';
import { Eye } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { DetailList, PageHeader, StatusBadge } from '@/components/data';
import { CardSkeleton, ErrorPanel } from '@/components/states';
import { formatCredits } from '@/features/credit-balance';
import { api } from '@/lib/api/client';
import { formatCount, formatPercent, humanize } from '@/lib/format';
import { ClearSwitchDialog, SCOPE_LABEL, SetSwitchDialog } from './kill-switches';
import { reasonOf, STANDING_TEXT } from './admin-data';
import { StartSupportDialog } from './support';
import { StandingDialog, CreditsDialog, LimitDialog, EndLimitDialog } from './workspace-dialogs';

type Open =
  | { kind: 'standing' | 'credits' | 'support' | 'switch' }
  | { kind: 'limit' | 'end-limit'; key: CustomLimitKey }
  | { kind: 'clear-switch'; id: string }
  | null;

export function WorkspaceDetailView({ workspaceId }: { workspaceId: string }) {
  const query = useQuery({
    queryKey: ['admin', 'workspace', workspaceId],
    queryFn: () => api(`/admin/workspaces/${workspaceId}`, AdminWorkspaceDetailSchema),
  });
  const [open, setOpen] = useState<Open>(null);
  if (query.isPending) return <CardSkeleton />;
  if (!query.data)
    return <ErrorPanel message={reasonOf(query.error)} onRetry={() => void query.refetch()} />;
  const ws = query.data;
  const dialog = (kind: NonNullable<Open>['kind']) => ({
    ws,
    open: open?.kind === kind,
    onOpenChange: (o: boolean) => !o && setOpen(null),
  });
  const limitKey = open && 'key' in open ? open.key : null;
  const activeSwitch = open?.kind === 'clear-switch' ? open.id : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title={ws.name}
        back={{ href: '/admin/workspaces', label: 'Workspaces' }}
        actions={
          <>
            <Button variant="outline" asChild>
              <Link href={`/admin/audit?workspaceId=${ws.id}`}>See its log</Link>
            </Button>
            <Button onClick={() => setOpen({ kind: 'support' })}>
              <Eye aria-hidden /> Open for support
            </Button>
          </>
        }
      />
      <div className="grid-cols-1 grid gap-6 lg:grid-cols-2">
        <Card className="gap-4">
          <CardHeader>
            <CardTitle className="text-base">Overview</CardTitle>
          </CardHeader>
          <CardContent>
            <DetailList
              items={[
                {
                  label: 'Plan',
                  value: (
                    <span className="flex items-center gap-2">
                      {humanize(ws.planKey)} <StatusBadge status={ws.status} />
                    </span>
                  ),
                },
                {
                  label: ws.trialEndsAt ? 'Trial ends' : 'Signed up',
                  value: <LocalTime iso={ws.trialEndsAt ?? ws.createdAt} />,
                },
                { label: 'People', value: formatCount(ws.members) },
                { label: 'Contacts', value: formatCount(ws.contacts) },
                { label: 'Sent, last 7 days', value: formatCount(ws.sends7d) },
                { label: 'Last activity', value: <RelativeTime iso={ws.lastActivityAt} /> },
                {
                  label: 'Hard bounces, last 7 days',
                  value: `${formatCount(ws.hardBounces7d)} · ${formatPercent(ws.bounceRate)}`,
                },
                {
                  label: 'Unsubscribes, last 7 days',
                  value: `${formatCount(ws.unsubscribes7d)} · ${formatPercent(ws.unsubscribeRate)}`,
                },
                {
                  label: 'Workspace id',
                  value: <span className="font-mono text-xs select-all">{ws.id}</span>,
                },
              ]}
            />
          </CardContent>
        </Card>
        <div className="space-y-6">
          <Card className="gap-4">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-base">
                Standing <StatusBadge status={ws.standing} />
              </CardTitle>
              <CardDescription>
                {STANDING_TEXT[ws.standing]}
                {ws.standingReason && ` Reason: ${ws.standingReason}`}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button variant="outline" onClick={() => setOpen({ kind: 'standing' })}>
                Change standing
              </Button>
            </CardContent>
          </Card>
          <Card className="gap-4">
            <CardHeader>
              <CardTitle className="text-base">Credits</CardTitle>
              <CardDescription>
                <span className="tabular text-foreground">
                  {formatCredits(ws.creditsAvailable)}
                </span>{' '}
                available
                {ws.creditsReserved > 0 &&
                  `, ${formatCredits(ws.creditsReserved)} held by work in progress`}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button variant="outline" onClick={() => setOpen({ kind: 'credits' })}>
                Add or remove credits
              </Button>
            </CardContent>
          </Card>
          <Card className="gap-4">
            <CardHeader>
              <CardTitle className="text-base">Kill switches</CardTitle>
              <CardDescription>
                {ws.killSwitches.length === 0
                  ? 'None is on for this workspace.'
                  : 'Turned on for this workspace:'}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-3">
              {ws.killSwitches.length > 0 && (
                <ul className="divide-y text-sm">
                  {ws.killSwitches.map((k) => (
                    <li key={k.id} className="flex items-center justify-between gap-3 py-2">
                      <span className="min-w-0">
                        <span className="block font-medium">{SCOPE_LABEL[k.scope]}</span>
                        <span className="block truncate text-muted-foreground">
                          {k.reason} · <LocalTime iso={k.setAt} time />
                        </span>
                      </span>
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => setOpen({ kind: 'clear-switch', id: k.id })}
                      >
                        Turn off
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
              <Button variant="outline" onClick={() => setOpen({ kind: 'switch' })}>
                Turn on a kill switch
              </Button>
            </CardContent>
          </Card>
        </div>
      </div>
      <Limits ws={ws} onOpen={setOpen} />

      <StandingDialog {...dialog('standing')} />
      <CreditsDialog {...dialog('credits')} />
      <StartSupportDialog {...dialog('support')} />
      <SetSwitchDialog {...dialog('switch')} workspaceId={ws.id} />
      {activeSwitch && (
        <ClearSwitchDialog id={activeSwitch} open onOpenChange={(o) => !o && setOpen(null)} />
      )}
      {limitKey && <LimitDialog key={limitKey} {...dialog('limit')} limitKey={limitKey} />}
      {limitKey && <EndLimitDialog {...dialog('end-limit')} limitKey={limitKey} />}
    </div>
  );
}

const limitText = (value: number | null | undefined) =>
  value === null ? 'Unlimited' : formatCount(value);

function Limits({ ws, onOpen }: { ws: AdminWorkspaceDetail; onOpen: (o: Open) => void }) {
  const { localDate } = useLocalDates();
  // Trial-only limits have no value on paid plans, and the other way round.
  const keys = CUSTOM_LIMIT_KEYS.filter((k) => k in ws.limits);
  return (
    <Card className="gap-4">
      <CardHeader>
        <CardTitle className="text-base">Limits</CardTitle>
        <CardDescription>
          From the plan and add-ons, unless a custom limit is set. Lowering one deletes nothing.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <ul className="divide-y text-sm">
          {keys.map((key) => {
            const custom = ws.customLimits.find((c) => c.key === key);
            return (
              <li key={key} className="flex items-center gap-4 py-2.5">
                <span className="w-52 shrink-0">{CUSTOM_LIMIT_LABELS[key]}</span>
                <span className="tabular w-24 shrink-0 font-medium">
                  {limitText(ws.limits[key])}
                </span>
                <span className="min-w-0 flex-1 truncate text-muted-foreground">
                  {custom &&
                    `Custom ${custom.expiresAt ? `until ${localDate(custom.expiresAt)}` : 'with no end date'}${custom.reason ? ` · ${custom.reason}` : ''}`}
                </span>
                {custom && (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`End custom limit: ${CUSTOM_LIMIT_LABELS[key]}`}
                    onClick={() => onOpen({ kind: 'end-limit', key })}
                  >
                    End
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Set limit: ${CUSTOM_LIMIT_LABELS[key]}`}
                  onClick={() => onOpen({ kind: 'limit', key })}
                >
                  Set
                </Button>
              </li>
            );
          })}
        </ul>
      </CardContent>
    </Card>
  );
}
