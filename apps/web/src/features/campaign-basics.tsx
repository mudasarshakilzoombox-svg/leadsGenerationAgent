'use client';

import { IcpOverviewSchema, BusinessProfileDetailSchema } from '@lga/contracts';
import { Input } from '@lga/ui/components/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@lga/ui/components/select';
import { cn } from '@lga/ui/lib/utils';
import { useQuery } from '@tanstack/react-query';
import { Loader2, Monitor } from 'lucide-react';
import Link from 'next/link';
import { useMemo } from 'react';
import { Field, FormMessage } from '@/components/forms';
import { ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';

export const toggleClass = (on: boolean) =>
  cn(
    'h-11 min-w-12 rounded-md border px-3 text-sm font-medium transition-colors sm:h-9',
    'focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
    'disabled:cursor-not-allowed disabled:opacity-60',
    on
      ? 'border-[var(--brand)] bg-[var(--brand)]/10 text-foreground'
      : 'bg-background text-muted-foreground hover:bg-accent',
  );

/** Active ICPs grouped by business profile (the campaign's basics). */
export function useActiveIcps() {
  const { base, membership } = useWorkspace();
  const query = useQuery({
    queryKey: ['ws', membership.workspace.id, 'icps'],
    queryFn: () => api(`${base}/icps`, IcpOverviewSchema),
  });
  const icps = useMemo(
    () =>
      (query.data?.profiles ?? []).flatMap((p) =>
        p.icps
          .filter((i) => i.status === 'ACTIVE')
          .map((i) => ({ id: i.id, name: i.name, profileId: p.id, profileName: p.name })),
      ),
    [query.data],
  );
  return { icps, query };
}

function useOfferings(profileId: string | null) {
  const { base, membership } = useWorkspace();
  return useQuery({
    queryKey: ['ws', membership.workspace.id, 'business-profile', profileId],
    queryFn: () => api(`${base}/business-profiles/${profileId}`, BusinessProfileDetailSchema),
    enabled: Boolean(profileId),
    select: (p) => p.offerings.filter((o) => !o.archived),
  });
}

const NO_OFFERING = '__none__';

export function BasicsFields({
  name,
  onName,
  nameError,
  icpId,
  onIcp,
  offeringId,
  onOffering,
  basicsEditable,
  disabled,
}: {
  name: string;
  onName: (v: string) => void;
  nameError?: string | undefined;
  icpId: string;
  onIcp: (icp: { id: string; profileId: string }) => void;
  offeringId: string | null;
  onOffering: (id: string | null) => void;
  basicsEditable: boolean;
  disabled: boolean;
}) {
  const { href } = useWorkspace();
  const { icps, query } = useActiveIcps();
  const selected = icps.find((i) => i.id === icpId);
  const offerings = useOfferings(selected?.profileId ?? null);
  return (
    <div className="space-y-4">
      <Field label="Campaign name" error={nameError}>
        {(p) => (
          <Input
            {...p}
            value={name}
            maxLength={120}
            disabled={disabled}
            onChange={(e) => onName(e.target.value)}
            className="h-11 sm:h-9"
          />
        )}
      </Field>
      {query.isPending ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Loading ICPs…
        </p>
      ) : query.isError ? (
        <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />
      ) : icps.length === 0 ? (
        <FormMessage>
          Activate an ICP first: a campaign targets the leads of one ICP.{' '}
          <Link className="underline" href={href('icp')}>
            Open Project docs
          </Link>
        </FormMessage>
      ) : (
        <Field
          label="ICP"
          hint={
            basicsEditable
              ? 'The business and the ideal customer this campaign targets.'
              : 'Fixed once the campaign is submitted.'
          }
        >
          {(p) => (
            <Select
              value={icpId}
              disabled={disabled || !basicsEditable}
              onValueChange={(v) => {
                const icp = icps.find((i) => i.id === v);
                if (icp) onIcp({ id: icp.id, profileId: icp.profileId });
              }}
            >
              <SelectTrigger
                id={p.id}
                aria-describedby={p['aria-describedby']}
                className="h-11 w-full sm:h-9"
              >
                <SelectValue placeholder="Choose an ICP" />
              </SelectTrigger>
              <SelectContent>
                {icps.map((i) => (
                  <SelectItem key={i.id} value={i.id}>
                    {i.name} · {i.profileName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
      )}
      {selected && (
        <Field label="Offering (optional)" hint="What the emails focus on. Leave empty for all.">
          {(p) => (
            <Select
              value={offeringId ?? NO_OFFERING}
              disabled={disabled || !basicsEditable || offerings.isPending}
              onValueChange={(v) => onOffering(v === NO_OFFERING ? null : v)}
            >
              <SelectTrigger
                id={p.id}
                aria-describedby={p['aria-describedby']}
                className="h-11 w-full sm:h-9"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={NO_OFFERING}>All offerings</SelectItem>
                {(offerings.data ?? []).map((o) => (
                  <SelectItem key={o.id} value={o.id}>
                    {o.name}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </Field>
      )}
    </div>
  );
}

export function DesktopHint() {
  return (
    <p className="flex items-center gap-2 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground md:hidden">
      <Monitor className="size-4 shrink-0" aria-hidden />
      Building a campaign works best on a larger screen. Everything still works here.
    </p>
  );
}
