'use client';

// Lead scoring v1 (PRD SCO-01 to SCO-05, ADR-0052): the score cell of the leads grids, the score
// cards on the contact detail (breakdown with reasons, override, disqualify, history), the
// scoring weights of the ICP editor and the rescore card with progress.
import { type IcpScoring, IcpScoringSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@lga/ui/components/card';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, RefreshCw } from 'lucide-react';
import { toast } from 'sonner';
import { JobProgress } from '@/components/job-progress';
import { ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useCan, useWorkspace } from '@/lib/workspace-context';

/**
 * Lead scores of an active ICP version (SCO-04, ICP-03 AC2): counts, "Rescore" (moving leads of
 * older versions to this one) and live progress from the server while leads are pending.
 */
export function IcpScoringCard({ icpId }: { icpId: string }) {
  const { base, membership } = useWorkspace();
  const qc = useQueryClient();
  const canEdit = useCan('contacts.edit');
  const key = ['ws', membership.workspace.id, 'icp-scoring', icpId];
  const query = useQuery({
    queryKey: key,
    queryFn: () => api(`${base}/icps/${icpId}/scoring`, IcpScoringSchema),
    refetchInterval: (q) => ((q.state.data?.leads.pending ?? 0) > 0 ? 3_000 : false),
  });
  const rescore = useMutation({
    mutationFn: () =>
      api(`${base}/leads/rescore`, IcpScoringSchema, { method: 'POST', body: { icpId } }),
    onSuccess: (data) => {
      qc.setQueryData(key, data);
      toast.success(`Rescoring ${data.leads.total} leads with version ${data.version}.`);
    },
    onError: (e) => toast.error(errorMessage(e)),
  });
  if (query.isPending) {
    return (
      <Card>
        <CardHeader>
          <CardTitle className="text-base">Lead scores</CardTitle>
          <CardDescription>Loading…</CardDescription>
        </CardHeader>
      </Card>
    );
  }
  if (query.isError) return <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />;
  const data: IcpScoring = query.data;
  const { total, pending, onOlderVersions } = data.leads;
  const toRescore = total + onOlderVersions;
  return (
    <div className="space-y-3">
      {pending > 0 ? (
        <JobProgress
          title="Scoring leads"
          description="You can leave this page; scoring continues."
          steps={[
            { key: 'queued', label: 'Leads queued' },
            { key: 'scoring', label: 'Scoring', detail: `${total - pending} of ${total} leads` },
            { key: 'done', label: 'Done' },
          ]}
          currentStep="scoring"
          percent={total ? ((total - pending) / total) * 100 : 0}
        />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Lead scores</CardTitle>
            <CardDescription>
              {total === 0 && onOlderVersions === 0
                ? 'No leads for this ICP yet. Run discovery or import a CSV to add some.'
                : onOlderVersions > 0
                  ? `${total} leads use version ${data.version}. ${onOlderVersions} still keep the score of an earlier version.`
                  : `${total} leads are scored with version ${data.version}.`}
            </CardDescription>
          </CardHeader>
          {canEdit && toRescore > 0 && (
            <CardContent>
              <Button
                variant={onOlderVersions > 0 ? 'default' : 'outline'}
                className="min-h-11 sm:min-h-9"
                disabled={rescore.isPending || data.status !== 'ACTIVE'}
                onClick={() => rescore.mutate()}
              >
                {rescore.isPending ? (
                  <Loader2 className="animate-spin" aria-hidden />
                ) : (
                  <RefreshCw aria-hidden />
                )}
                {onOlderVersions > 0
                  ? `Rescore with version ${data.version}`
                  : `Rescore ${toRescore} leads`}
              </Button>
            </CardContent>
          )}
        </Card>
      )}
    </div>
  );
}
