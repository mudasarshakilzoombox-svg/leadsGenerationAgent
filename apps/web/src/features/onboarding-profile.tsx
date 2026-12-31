'use client';

// PRD WS-08 (P1.4, ADR-0043): the guided first run. Website → review the profile → review the
// proposed ICPs → activate one, with a one-time milestone at the end. The step comes from the
// server on every load (derived from the records), so leaving and coming back resumes.
import { BusinessProfileDetailSchema } from '@lga/contracts';
import { useQuery } from '@tanstack/react-query';
import { CardSkeleton, ErrorPanel } from '@/components/states';
import { api } from '@/lib/api/client';
import { useWorkspace } from '@/lib/workspace-context';
import { ProfileAnalysisPanel } from './business-profiles';

// ------------------------------------------------------------------ 2. review the profile

export function ProfileStep({
  profileId,
  onConfirmed,
}: {
  profileId: string;
  onConfirmed: () => void;
}) {
  const { base, membership } = useWorkspace();
  // Same key as the profile page, so both share one cached copy.
  const query = useQuery({
    queryKey: ['ws', membership.workspace.id, 'business-profile', profileId],
    queryFn: () => api(`${base}/business-profiles/${profileId}`, BusinessProfileDetailSchema),
  });
  if (query.isError) return <ErrorPanel error={query.error} onRetry={() => void query.refetch()} />;
  if (!query.data) return <CardSkeleton className="h-64" />;
  return (
    <ProfileAnalysisPanel
      initial={query.data}
      onChange={(p) => {
        if (p.status === 'READY') onConfirmed();
      }}
    />
  );
}
