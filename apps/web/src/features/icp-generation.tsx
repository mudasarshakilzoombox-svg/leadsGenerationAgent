'use client';

import { type IcpGeneration } from '@lga/contracts';
import { JobProgress } from '@/components/job-progress';

export const ACTIVE_GEN = new Set(['QUEUED', 'RUNNING']);
export const generationPoll = (g: IcpGeneration | null | undefined, now = Date.now()) =>
  g && ACTIVE_GEN.has(g.status)
    ? now - new Date(g.createdAt).getTime() > 120_000
      ? 5_000
      : 3_000
    : false;

export const isGenerating = (g: IcpGeneration | null | undefined) =>
  Boolean(g && ACTIVE_GEN.has(g.status));

/** ICP-01: progress of a generation (Reading your profile → Proposing ICPs → Done). */
export function IcpGenerationProgress({ generation }: { generation: IcpGeneration }) {
  return (
    <JobProgress
      title={generation.trigger === 'AUTO' ? 'Proposing ICPs for your business' : 'Generating ICPs'}
      description="The agent reads your confirmed profile and proposes 1 to 3 ideal customer profiles."
      steps={[
        { key: 'reading', label: 'Reading your profile' },
        { key: 'proposing', label: 'Proposing ICPs' },
        { key: 'done', label: 'Done' },
      ]}
      currentStep={generation.status === 'QUEUED' ? 'reading' : 'proposing'}
      percent={generation.status === 'QUEUED' ? 15 : 60}
    />
  );
}
