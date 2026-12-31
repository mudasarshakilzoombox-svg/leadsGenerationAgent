'use client';

import { ProfileIcpsSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent } from '@lga/ui/components/card';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles, Target } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { StatusBadge } from '@/components/data';
import { EmptyState, ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { countryName } from '@/lib/countries';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { generationPoll, ACTIVE_GEN, IcpGenerationProgress } from './icp-generation';
import { lazyDialog } from '@/components/lazy-dialog';

const GenerateIcpsDialog = lazyDialog(() =>
  import('./icp-hints-dialog').then((m) => m.GenerateIcpsDialog),
);

// ------------------------------------------------------------------ Project docs section

/** One business's ICPs on Project docs: generate (with hints), progress, lineage cards. */
export function ProfileIcpsSection({
  profileId,
  profileStatus,
}: {
  profileId: string;
  profileStatus: string;
}) {
  const { base, href, membership } = useWorkspace();
  const canEdit = useCan('icp.edit');
  const queryClient = useQueryClient();
  const key = ['ws', membership.workspace.id, 'profile-icps', profileId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/business-profiles/${profileId}/icps`, ProfileIcpsSchema),
    refetchInterval: (q) => generationPoll(q.state.data?.latestGeneration),
  });
  const [hintsOpen, setHintsOpen] = useState(false);
  const data = query.data;
  const generation = data?.latestGeneration ?? null;
  const generating = Boolean(generation && ACTIVE_GEN.has(generation.status));
  const ready = profileStatus === 'READY';

  if (query.isError) return <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />;
  if (!data) return <p className="text-sm text-muted-foreground">Loading ICPs…</p>;

  return (
    <div className="space-y-3">
      {generating && generation && <IcpGenerationProgress generation={generation} />}
      {generation?.status === 'FAILED' && (
        <ErrorPanel
          title="ICPs could not be generated"
          message={generation.errorMessage ?? 'Try again in a moment.'}
          {...(canEdit && ready ? { onRetry: () => setHintsOpen(true) } : {})}
        />
      )}
      {data.data.length === 0 && !generating ? (
        <EmptyState
          icon={Target}
          title="No ICPs yet"
          description={
            ready
              ? 'Generate ideal customer profiles from this business. You review every proposal before it is used.'
              : 'Confirm the business profile ("Looks right") first; ICPs are proposed from it.'
          }
          action={
            canEdit && ready ? (
              <Button className="min-h-11 sm:min-h-9" onClick={() => setHintsOpen(true)}>
                <Sparkles aria-hidden /> Generate ICPs
              </Button>
            ) : !ready ? (
              <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
                <Link href={href(`business-profiles/${profileId}`)}>Review the profile</Link>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <ul className="grid grid-cols-1 gap-3 md:grid-cols-2">
            {data.data.map((l) => (
              <li key={l.lineageId}>
                <Card className="h-full gap-3 py-4">
                  <CardContent className="space-y-2 px-4">
                    <div className="flex items-start justify-between gap-2">
                      <Link
                        href={href(`icps/${l.latest.id}`)}
                        className="min-h-11 font-medium underline-offset-2 hover:underline sm:min-h-6"
                      >
                        {l.latest.name}
                      </Link>
                      <StatusBadge status={l.latest.status} />
                    </div>
                    <p className="text-xs text-muted-foreground">
                      Version {l.latest.version}
                      {l.active && l.active.id !== l.latest.id
                        ? ` · v${l.active.version} is active`
                        : ''}{' '}
                      · {l.personas} persona{l.personas === 1 ? '' : 's'}
                    </p>
                    {(l.industries.length > 0 || l.countries.length > 0) && (
                      <p className="text-sm text-muted-foreground">
                        {[
                          ...l.industries.slice(0, 3),
                          ...l.countries.slice(0, 3).map(countryName),
                        ].join(' · ')}
                      </p>
                    )}
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>
          {canEdit && ready && !generating && (
            <Button
              variant="outline"
              className="min-h-11 sm:min-h-9"
              onClick={() => setHintsOpen(true)}
            >
              <Sparkles aria-hidden /> Generate more ICPs
            </Button>
          )}
        </>
      )}
      <GenerateIcpsDialog
        open={hintsOpen}
        onOpenChange={setHintsOpen}
        profileId={profileId}
        cost={data.nextGeneration}
        onStarted={() => void queryClient.invalidateQueries({ queryKey: key })}
      />
    </div>
  );
}
