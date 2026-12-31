'use client';

// PRD WS-08 (P1.4, ADR-0043): the guided first run. Website → review the profile → review the
// proposed ICPs → activate one, with a one-time milestone at the end. The step comes from the
// server on every load (derived from the records), so leaving and coming back resumes.
import { ProfileIcpsSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { cn } from '@lga/ui/lib/utils';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, Sparkles, Target } from 'lucide-react';
import { useState } from 'react';
import { CardSkeleton, EmptyState, ErrorPanel } from '@/components/states';
import { countryName } from '@/lib/countries';
import { api } from '@/lib/api/client';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { GenerateIcpsDialog } from './icp-hints-dialog';
import { generationPoll, IcpGenerationProgress, isGenerating } from './icp-generation';
import { StepTitle } from './onboarding-title';

// ------------------------------------------------------------------ 3. review ICPs

export function IcpsStep({
  profileId,
  onChoose,
}: {
  profileId: string;
  onChoose: (id: string) => void;
}) {
  const { base, membership } = useWorkspace();
  const canEdit = useCan('icp.edit');
  const queryClient = useQueryClient();
  // Same key as Project docs, so both share one cached copy.
  const key = ['ws', membership.workspace.id, 'profile-icps', profileId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/business-profiles/${profileId}/icps`, ProfileIcpsSchema),
    refetchInterval: (q) => generationPoll(q.state.data?.latestGeneration),
  });
  const [selected, setSelected] = useState<string | null>(null);
  const [hintsOpen, setHintsOpen] = useState(false);
  const data = query.data;
  const generation = data?.latestGeneration ?? null;
  const generating = isGenerating(generation);
  const proposals = (data?.data ?? []).filter((l) => l.latest.status !== 'ARCHIVED');

  return (
    <section aria-labelledby="step-title" className="space-y-4">
      <StepTitle
        title="Review your ideal customer profiles"
        text="The agent proposed who to sell to. Pick the one to start with; you can edit it before activating, and add more later."
      />
      {query.isError ? (
        <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />
      ) : !data ? (
        <CardSkeleton className="h-40" />
      ) : (
        <>
          {generating && generation && <IcpGenerationProgress generation={generation} />}
          {generation?.status === 'FAILED' && (
            <ErrorPanel
              title="ICPs could not be generated"
              message={`${generation.errorMessage ?? 'Try again in a moment.'} No credits were used.`}
              {...(canEdit ? { onRetry: () => setHintsOpen(true) } : {})}
            />
          )}
          {proposals.length === 0 && !generating && generation?.status !== 'FAILED' && (
            <EmptyState
              icon={Target}
              title="No ICPs yet"
              description="Generate ideal customer profiles from your confirmed business."
              action={
                canEdit ? (
                  <Button className="min-h-11 sm:min-h-9" onClick={() => setHintsOpen(true)}>
                    <Sparkles aria-hidden /> Generate ICPs
                  </Button>
                ) : undefined
              }
            />
          )}
          {proposals.length > 0 && (
            <fieldset className="space-y-3">
              <legend className="sr-only">Choose an ICP to start with</legend>
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {proposals.map((l) => {
                  const id = l.latest.id;
                  const checked = selected === id;
                  return (
                    <label
                      key={l.lineageId}
                      className={cn(
                        'flex min-h-11 cursor-pointer gap-3 rounded-xl border bg-card p-4 transition-colors hover:border-brand/60 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
                        checked && 'border-brand bg-brand-soft/40',
                        !canEdit && 'cursor-default',
                      )}
                    >
                      <input
                        type="radio"
                        name="icp"
                        value={id}
                        checked={checked}
                        disabled={!canEdit}
                        onChange={() => setSelected(id)}
                        className="mt-1 size-4 shrink-0 accent-[var(--brand)]"
                      />
                      <span className="min-w-0 space-y-1">
                        <span className="block font-medium break-words">{l.latest.name}</span>
                        {(l.industries.length > 0 || l.countries.length > 0) && (
                          <span className="block text-sm break-words text-muted-foreground">
                            {[
                              ...l.industries.slice(0, 3),
                              ...l.countries.slice(0, 3).map(countryName),
                            ].join(' · ')}
                          </span>
                        )}
                        <span className="block text-xs text-muted-foreground">
                          {l.personas} buyer persona{l.personas === 1 ? '' : 's'}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>
          )}
          {canEdit && (proposals.length > 0 || generating) && (
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              {!generating && (
                <Button
                  variant="outline"
                  className="min-h-11 sm:min-h-9"
                  onClick={() => setHintsOpen(true)}
                >
                  <Sparkles aria-hidden /> Generate different ICPs
                </Button>
              )}
              <Button
                className="min-h-11 sm:min-h-9"
                disabled={!selected}
                title={selected ? undefined : 'Choose an ICP first'}
                onClick={() => selected && onChoose(selected)}
              >
                Continue <ArrowRight aria-hidden />
              </Button>
            </div>
          )}
          <GenerateIcpsDialog
            open={hintsOpen}
            onOpenChange={setHintsOpen}
            profileId={profileId}
            cost={data.nextGeneration}
            onStarted={() => void queryClient.invalidateQueries({ queryKey: key })}
          />
        </>
      )}
    </section>
  );
}
