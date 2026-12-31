'use client';

import { RelativeTime } from '@/components/local-time';
import { type SessionSummary, SessionSummarySchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Laptop, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { ErrorPanel, TableSkeleton } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';

import { hardNavigate } from '@/lib/navigate';
import { list } from './team-data';

// ------------------------------------------------------------------ sessions

export function SessionsTab() {
  const queryClient = useQueryClient();
  const sessions = useQuery({
    queryKey: ['me', 'sessions'],
    queryFn: () => api('/auth/sessions', list(SessionSummarySchema)),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['me', 'sessions'] });
  const revoke = useMutation({
    mutationFn: (s: SessionSummary) => api(`/auth/sessions/${s.id}`, null, { method: 'DELETE' }),
    onSuccess: async (_v, s) => {
      if (s.current) return hardNavigate('/login');
      toast.success('Session signed out');
      await refresh();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  const revokeOthers = useMutation({
    mutationFn: () => api('/auth/sessions/revoke-others', null, { method: 'POST' }),
    onSuccess: async () => (toast.success('Signed out of all other sessions'), refresh()),
    onError: (e) => toast.error(errorMessage(e)),
  });
  const others = sessions.data?.data.filter((s) => !s.current).length ?? 0;
  return (
    <Card className="gap-2">
      <CardHeader className="flex flex-row items-start justify-between gap-2">
        <div className="space-y-1">
          <CardTitle className="text-base">Active sessions</CardTitle>
          <CardDescription>
            Devices signed in to your account. Sessions end after 7 idle days.
          </CardDescription>
        </div>
        <Button
          variant="outline"
          onClick={() => revokeOthers.mutate()}
          disabled={others === 0 || revokeOthers.isPending}
        >
          {revokeOthers.isPending && <Loader2 className="animate-spin" aria-hidden />}
          Sign out other sessions
        </Button>
      </CardHeader>
      <CardContent>
        {sessions.isPending ? (
          <TableSkeleton rows={2} columns={3} />
        ) : sessions.isError ? (
          <ErrorPanel error={sessions.error} onRetry={() => void sessions.refetch()} />
        ) : (
          <ul className="divide-y">
            {sessions.data.data.map((s) => (
              <li key={s.id} className="flex flex-wrap items-center gap-3 py-3">
                <Laptop className="size-5 text-muted-foreground" aria-hidden />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">
                    {describeAgent(s.userAgent)}{' '}
                    {s.current && <span className="text-brand-text">· This device</span>}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">
                    {s.ip ?? 'Unknown network'} · active <RelativeTime iso={s.lastSeenAt} />
                  </p>
                </div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => revoke.mutate(s)}
                  disabled={revoke.isPending}
                >
                  {s.current ? 'Sign out' : 'Revoke'}
                </Button>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function describeAgent(ua: string | null): string {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : 'Browser';
  const os = /Windows/.test(ua)
    ? 'Windows'
    : /Android/.test(ua)
      ? 'Android'
      : /iPhone|iPad/.test(ua)
        ? 'iOS'
        : /Mac OS X/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : 'device';
  return `${browser} on ${os}`;
}
