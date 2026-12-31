'use client';

// PRD ICP-01 to ICP-03 (P1.3, ADR-0042): generate ICP proposals with hints, edit them with
// structured inputs, version (editing an active ICP creates the next version), activate, history
// and compare. Countries: the client chooses from all countries (owner decision 2026-11-30).
import { type IcpCompare, IcpCompareSchema, type ScoringWeights } from '@lga/contracts';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@lga/ui/components/dialog';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { countryName } from '@/lib/countries';
import { useWorkspace } from '@/lib/workspace-context';

const FIELD_LABELS: Record<string, string> = {
  name: 'Name',
  offeringIds: 'Offerings',
  'firmographics.industries': 'Industries',
  'firmographics.employeeRanges': 'Company size',
  'firmographics.revenueRanges': 'Revenue',
  'firmographics.countries': 'Countries',
  'firmographics.technologies': 'Technologies',
  'firmographics.keywords': 'Keywords',
  'exclusions.industries': 'Excluded industries',
  'exclusions.countries': 'Excluded countries',
  'exclusions.domains': 'Excluded domains',
  painPoints: 'Pain points',
  buyingTriggers: 'Buying triggers',
  rationale: 'Rationale',
  personas: 'Personas',
  scoringWeights: 'Scoring weights',
};

function show(field: string, value: unknown): string {
  if (value === null || value === undefined || (Array.isArray(value) && !value.length)) return '—';
  if (field === 'scoringWeights' && typeof value === 'object') {
    const w = value as Partial<ScoringWeights>;
    return `Fit ${w.fit ?? '?'} · Persona ${w.persona ?? '?'} · Data quality ${w.dataQuality ?? '?'}`;
  }
  if (field === 'personas' && Array.isArray(value))
    return value.map((p) => (p as { name?: string }).name ?? '').join(', ');
  if (field.endsWith('countries') && Array.isArray(value))
    return value.map((c) => countryName(String(c))).join(', ');
  return Array.isArray(value) ? value.join(', ') : String(value);
}

export function CompareDialog({ icpId, onClose }: { icpId: string; onClose: () => void }) {
  const { base } = useWorkspace();
  const query = useQuery({
    queryKey: ['icp-compare', icpId],
    queryFn: () => api(`${base}/icps/${icpId}/compare`, IcpCompareSchema),
  });
  const data: IcpCompare | undefined = query.data;
  const rows = useMemo(() => data?.changes ?? [], [data]);
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Compare with version {data?.previous?.version ?? '…'}</DialogTitle>
          <DialogDescription>Only the fields that changed are listed.</DialogDescription>
        </DialogHeader>
        {query.isError ? (
          <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />
        ) : !data ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">No changes.</p>
        ) : (
          <dl className="space-y-3">
            {rows.map((c) => (
              <div key={c.field} className="rounded-md border p-3 text-sm">
                <dt className="font-medium">{FIELD_LABELS[c.field] ?? c.field}</dt>
                <dd className="mt-1 grid grid-cols-1 gap-1 sm:grid-cols-2">
                  <span className="text-muted-foreground">
                    <span className="sr-only">Before: </span>
                    {show(c.field, c.before)}
                  </span>
                  <span>
                    <span className="sr-only">After: </span>
                    {show(c.field, c.after)}
                  </span>
                </dd>
              </div>
            ))}
          </dl>
        )}
      </DialogContent>
    </Dialog>
  );
}
