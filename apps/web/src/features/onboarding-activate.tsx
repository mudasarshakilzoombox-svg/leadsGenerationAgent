'use client';

// PRD WS-08 (P1.4, ADR-0043): the guided first run. Website → review the profile → review the
// proposed ICPs → activate one, with a one-time milestone at the end. The step comes from the
// server on every load (derived from the records), so leaving and coming back resumes.
import { EMPLOYEE_RANGES, type IcpDetail, IcpDetailSchema } from '@lga/contracts';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent } from '@lga/ui/components/card';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, CheckCircle2, Loader2, Pencil } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { toast } from 'sonner';
import { CardSkeleton, ErrorPanel } from '@/components/states';
import { countryName } from '@/lib/countries';
import { api } from '@/lib/api/client';
import { errorMessage } from '@/lib/api/errors';
import { useCan, useWorkspace } from '@/lib/workspace-context';
import { StepTitle } from './onboarding-title';

// ------------------------------------------------------------------ 4. activate

const sizeLabel = (ranges: string[]) => {
  if (ranges.length === 0) return null;
  const ordered = EMPLOYEE_RANGES.filter((r) => ranges.includes(r));
  return `${ordered.join(', ')} employees`;
};

export function ActivateStep({
  icpId,
  onBack,
  onActivated,
}: {
  icpId: string;
  onBack: () => void;
  onActivated: () => void;
}) {
  const { base, href } = useWorkspace();
  const canEdit = useCan('icp.edit');
  const [busy, setBusy] = useState(false);
  const query = useQuery({
    queryKey: ['icp', icpId],
    queryFn: () => api(`${base}/icps/${icpId}`, IcpDetailSchema),
  });
  const activate = async (icp: IcpDetail) => {
    setBusy(true);
    try {
      await api(`${base}/icps/${icp.id}/activate`, IcpDetailSchema, {
        method: 'POST',
        headers: { 'If-Match': `W/"${icp.rowVersion}"` },
      });
      toast.success(`${icp.name} is now active`);
      onActivated();
    } catch (error) {
      toast.error(errorMessage(error));
      void query.refetch();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="step-title" className="space-y-4">
      <StepTitle
        title="Activate your ICP"
        text="Activating tells the agent who to look for. You can edit it or switch to another ICP at any time."
      />
      {query.isError ? (
        <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />
      ) : !query.data ? (
        <CardSkeleton className="h-64" />
      ) : (
        <>
          <IcpSummary icp={query.data} />
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center">
            <Button variant="ghost" className="min-h-11 sm:min-h-9" onClick={onBack}>
              <ArrowLeft aria-hidden /> Choose another
            </Button>
            <div className="flex flex-col-reverse gap-2 sm:ml-auto sm:flex-row">
              <Button variant="outline" className="min-h-11 sm:min-h-9" asChild>
                <Link href={href(`icps/${query.data.id}?from=onboarding`)}>
                  <Pencil aria-hidden /> Edit details
                </Link>
              </Button>
              {canEdit && (
                <Button
                  className="min-h-11 sm:min-h-9"
                  disabled={busy}
                  onClick={() => void activate(query.data)}
                >
                  {busy ? (
                    <Loader2 className="animate-spin" aria-hidden />
                  ) : (
                    <CheckCircle2 aria-hidden />
                  )}
                  {busy ? 'Activating…' : 'Activate this ICP'}
                </Button>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}

function IcpSummary({ icp }: { icp: IcpDetail }) {
  const f = icp.firmographics;
  const rows: Array<[string, string | null]> = [
    ['Industries', f.industries.join(', ') || null],
    ['Company size', sizeLabel(f.employeeRanges)],
    ['Countries', f.countries.map(countryName).join(', ') || null],
    ['Pain points', icp.painPoints.join('; ') || null],
  ];
  return (
    <Card className="py-5">
      <CardContent className="space-y-4 px-5">
        <div className="space-y-1">
          <h3 className="text-base font-semibold break-words">{icp.name}</h3>
          {icp.rationale && <p className="text-sm text-muted-foreground">{icp.rationale}</p>}
        </div>
        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {rows
            .filter(([, v]) => v)
            .map(([label, value]) => (
              <div key={label} className="min-w-0">
                <dt className="text-xs font-medium text-muted-foreground uppercase">{label}</dt>
                <dd className="text-sm break-words">{value}</dd>
              </div>
            ))}
        </dl>
        {icp.personas.length > 0 && (
          <div className="space-y-2">
            <h4 className="text-xs font-medium text-muted-foreground uppercase">Buyer personas</h4>
            <ul className="space-y-1.5">
              {icp.personas.map((p) => (
                <li key={p.id} className="text-sm break-words">
                  <span className="font-medium">{p.name}</span>
                  <span className="text-muted-foreground"> · {p.titleKeywords.join(', ')}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
