import { OnboardingStateSchema } from '@lga/contracts';
import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { OnboardingView } from '@/features/onboarding';
import { ApiError, serverApi, wsPath } from '@/lib/api/server';
import { loadWorkspace } from '@/lib/auth/session';

export const metadata: Metadata = { title: 'Set up your agent' };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** PRD WS-08 (ADR-0043): the guided setup, resumed from wherever the records stand. */
export default async function OnboardingPage({
  params,
  searchParams,
}: {
  params: Promise<{ workspaceSlug: string }>;
  searchParams: Promise<{ profile?: string }>;
}) {
  const { membership } = await loadWorkspace(params);
  const { profile } = await searchParams;
  const profileParam = profile && UUID.test(profile) ? profile : undefined;
  const state = await serverApi(
    wsPath(membership.workspace.id, `onboarding${profileParam ? `?profile=${profileParam}` : ''}`),
    OnboardingStateSchema,
  ).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 404) notFound();
    throw error;
  });
  return (
    <OnboardingView key={profileParam ?? 'latest'} initial={state} profileParam={profileParam} />
  );
}
