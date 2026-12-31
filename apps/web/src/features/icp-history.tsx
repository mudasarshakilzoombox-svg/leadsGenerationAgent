'use client';

// ICP versions (PRD ICP-03, ADR-0042): the list beside the editor and the comparison.
import { LocalTime } from '@/components/local-time';
import { type IcpDetail, IcpVersionsSchema } from '@lga/contracts';
import { Badge } from '@lga/ui/components/badge';
import { Button } from '@lga/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@lga/ui/components/card';
import { useQuery } from '@tanstack/react-query';
import { GitCompare, History } from 'lucide-react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { useState } from 'react';
import { ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';

import { useWorkspace } from '@/lib/workspace-context';

const CompareDialog = dynamic(() => import('./icp-compare').then((m) => m.CompareDialog), {
  ssr: false,
});

export function IcpHistory({ icp }: { icp: IcpDetail }) {
  const { base, href } = useWorkspace();
  const [compareOpen, setCompareOpen] = useState(false);
  const versions = useQuery({
    queryKey: ['icp-versions', icp.id],
    queryFn: () => api(`${base}/icps/${icp.id}/versions`, IcpVersionsSchema),
  });
  return (
    <>
      <Card className="gap-3 py-4">
        <CardHeader className="px-4">
          <CardTitle className="flex items-center gap-2 text-base">
            <History className="size-4" aria-hidden /> History
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-2 px-4">
          {versions.isError && !versions.data ? (
            <ErrorPanel error={versions.error} onRetry={() => void versions.refetch()} />
          ) : (
            (versions.data?.data.map((v) => (
              <Link
                key={v.id}
                href={href(`icps/${v.id}`)}
                className={`flex min-h-11 items-center justify-between gap-2 rounded-md px-2 text-sm hover:bg-accent ${v.id === icp.id ? 'bg-accent font-medium' : ''}`}
                aria-current={v.id === icp.id ? 'page' : undefined}
              >
                <span>Version {v.version}</span>
                <span className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">
                    <LocalTime iso={v.createdAt} />
                  </span>
                  <Badge variant="outline">
                    {v.status === 'ACTIVE' ? 'Active' : v.status === 'DRAFT' ? 'Draft' : 'Archived'}
                  </Badge>
                </span>
              </Link>
            )) ?? <p className="text-sm text-muted-foreground">Loading…</p>)
          )}
          {icp.previousVersionId && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 w-full sm:min-h-8"
              onClick={() => setCompareOpen(true)}
            >
              <GitCompare aria-hidden /> Compare with previous
            </Button>
          )}
        </CardContent>
      </Card>
      {compareOpen && <CompareDialog icpId={icp.id} onClose={() => setCompareOpen(false)} />}
    </>
  );
}
