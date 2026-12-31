'use client';

import { LocalTime } from '@/components/local-time';
import { type CompanyFacts, CompanyFactsSchema } from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { toast } from 'sonner';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';

import { useCan, useWorkspace } from '@/lib/workspace-context';
import { EnrichmentButton } from './enrichment';
import { TYPE_LABEL } from './fact-labels';
import { lazyDialog } from '@/components/lazy-dialog';

const AddFactDialog = lazyDialog(() => import('./add-fact-dialog').then((m) => m.AddFactDialog));

const OUTCOME_TEXT: Record<string, string> = {
  NONE: 'Nothing specific was found on the home page. You were not charged.',
  UNREACHABLE: 'The website could not be read. You were not charged; try again later.',
  BLOCKED:
    'The website does not allow automated reading, or the result could not be used. You were not charged.',
};

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
};

/**
 * Short, sourced facts from the company's home page for personalisation (PRD ENR-04 basic). Each
 * fact links to its source; facts can be removed or added by hand (always with a source, AC3).
 * Polls every 3 s while research is pending.
 */
export function HomepageFactsCard({
  companyId,
  initial,
}: {
  companyId: string;
  initial: CompanyFacts;
}) {
  const { base, membership } = useWorkspace();
  const canEdit = useCan('contacts.edit');
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const key = ['ws', membership.workspace.id, 'company-facts', companyId];
  const facts = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/companies/${companyId}/facts`, CompanyFactsSchema),
    initialData: initial,
    // The server just rendered these: no refetch on mount, only the poll while pending.
    staleTime: 10_000,
    refetchInterval: (q) => (q.state.data?.pending ? 3_000 : false),
  });
  const remove = useMutation({
    mutationFn: (factId: string) =>
      api(`${base}/companies/${companyId}/facts/${factId}`, CompanyFactsSchema, {
        method: 'DELETE',
      }),
    onSuccess: (data) => {
      qc.setQueryData(key, data);
      toast.success('Fact removed. It will not be used in emails.');
    },
    onError: (error) => toast.error(errorMessage(error)),
  });
  const data = facts.data;
  return (
    <Card>
      <CardHeader className="gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1.5">
          <CardTitle className="text-base">Homepage facts</CardTitle>
          <CardDescription>
            Short facts from the company&apos;s website for personal first lines. Each one links to
            its source.
          </CardDescription>
        </div>
        <div className="flex flex-wrap gap-2">
          <EnrichmentButton
            kind="research"
            ids={[companyId]}
            label={data.facts.length ? 'Find again' : 'Find facts'}
            variant="outline"
            size="sm"
            className="min-h-11 sm:min-h-8"
            disabled={data.pending}
            onDone={() => void qc.invalidateQueries({ queryKey: key })}
          />
          {canEdit && (
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 sm:min-h-8"
              onClick={() => setAdding(true)}
            >
              <Plus aria-hidden /> Add fact
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {data.pending && (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden />
            Reading the home page and finding facts…
          </p>
        )}
        {!data.pending && data.facts.length === 0 && (
          <p className="text-sm text-muted-foreground">
            {(data.outcome && OUTCOME_TEXT[data.outcome]) ??
              'No facts yet. Find them on the home page (2 credits) or add one by hand.'}
          </p>
        )}
        {data.facts.length > 0 && (
          <ul className="divide-y" aria-label="Homepage facts">
            {data.facts.map((f) => (
              <li key={f.id} className="flex items-start justify-between gap-3 py-3">
                <div className="min-w-0 space-y-1.5">
                  <p className="text-sm">{f.statement}</p>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <Badge variant="secondary">{TYPE_LABEL[f.type]}</Badge>
                    <a
                      href={f.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer nofollow"
                      className="inline-flex min-h-11 items-center gap-1 break-all underline sm:min-h-6"
                    >
                      {f.sourceTitle ?? hostOf(f.sourceUrl)}
                      <ExternalLink className="size-3" aria-hidden />
                      <span className="sr-only">(opens in a new tab)</span>
                    </a>
                    <span>
                      {f.manual ? 'Added by hand' : 'Found'} <LocalTime iso={f.retrievedAt} />
                    </span>
                  </div>
                </div>
                {canEdit && (
                  <Button
                    variant="ghost"
                    size="icon"
                    className="min-h-11 min-w-11 shrink-0 sm:min-h-9 sm:min-w-9"
                    aria-label={`Remove fact: ${f.statement}`}
                    disabled={remove.isPending}
                    onClick={() => remove.mutate(f.id)}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      <AddFactDialog
        companyId={companyId}
        open={adding}
        onOpenChange={setAdding}
        onSaved={(next) => qc.setQueryData(key, next)}
      />
    </Card>
  );
}
