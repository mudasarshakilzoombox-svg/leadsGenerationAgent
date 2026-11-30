import { describe, expect, it } from 'vitest';
import { pendingMilestones } from './milestones.js';
import { type OnboardingFacts, onboardingStep } from './onboarding-step.js';

const analysed = new Date('2026-11-30T10:00:00Z');
const facts = (over: Partial<OnboardingFacts> = {}): OnboardingFacts => ({
  emailVerified: true,
  profile: { status: 'DRAFT', lastAnalyzedAt: analysed },
  analysisStatus: 'COMPLETED',
  icpStatuses: [],
  ...over,
});

describe('onboardingStep (WS-08)', () => {
  it('asks for a verified email before the first business', () => {
    expect(onboardingStep(facts({ profile: null, emailVerified: false }))).toBe('verify_email');
    expect(onboardingStep(facts({ profile: null }))).toBe('website');
  });

  it('shows the analysis while it runs or after a first failure', () => {
    for (const status of ['QUEUED', 'CRAWLING', 'EXTRACTING']) {
      expect(
        onboardingStep(
          facts({ profile: { status: 'ANALYZING', lastAnalyzedAt: null }, analysisStatus: status }),
        ),
      ).toBe('analysis');
    }
    expect(
      onboardingStep(
        facts({ profile: { status: 'FAILED', lastAnalyzedAt: null }, analysisStatus: 'FAILED' }),
      ),
    ).toBe('analysis');
    expect(
      onboardingStep(
        facts({ profile: { status: 'DRAFT', lastAnalyzedAt: null }, analysisStatus: 'FAILED' }),
      ),
    ).toBe('analysis');
    // A re-analysis of a reviewed draft shows progress too.
    expect(onboardingStep(facts({ analysisStatus: 'CRAWLING' }))).toBe('analysis');
  });

  it('asks for review once analysed (or entered manually)', () => {
    expect(onboardingStep(facts())).toBe('review');
    expect(
      onboardingStep(
        facts({ profile: { status: 'DRAFT', lastAnalyzedAt: null }, analysisStatus: null }),
      ),
    ).toBe('review');
  });

  it('moves to ICPs after "Looks right", and is done with an active ICP', () => {
    const ready = { status: 'READY' as const, lastAnalyzedAt: analysed };
    expect(onboardingStep(facts({ profile: ready }))).toBe('icps');
    expect(onboardingStep(facts({ profile: ready, analysisStatus: 'CRAWLING' }))).toBe('icps');
    expect(onboardingStep(facts({ profile: ready, icpStatuses: ['DRAFT', 'DRAFT'] }))).toBe('icps');
    expect(onboardingStep(facts({ profile: ready, icpStatuses: ['ARCHIVED'] }))).toBe('icps');
    expect(onboardingStep(facts({ profile: ready, icpStatuses: ['ARCHIVED', 'ACTIVE'] }))).toBe(
      'done',
    );
  });
});

describe('pendingMilestones (shown once)', () => {
  const joinedAt = new Date('2026-11-01T00:00:00Z');
  const at = new Date('2026-11-30T12:00:00Z');

  it('celebrates a milestone reached while a member, until seen', () => {
    expect(
      pendingMilestones({ achieved: { FIRST_ICP_ACTIVATED: at }, joinedAt, seen: new Set() }),
    ).toEqual([{ key: 'FIRST_ICP_ACTIVATED', achievedAt: at.toISOString() }]);
    expect(
      pendingMilestones({
        achieved: { FIRST_ICP_ACTIVATED: at },
        joinedAt,
        seen: new Set(['FIRST_ICP_ACTIVATED']),
      }),
    ).toEqual([]);
  });

  it('skips milestones not reached, or reached before the member joined', () => {
    expect(
      pendingMilestones({ achieved: { FIRST_ICP_ACTIVATED: null }, joinedAt, seen: new Set() }),
    ).toEqual([]);
    expect(
      pendingMilestones({
        achieved: { FIRST_ICP_ACTIVATED: new Date('2026-10-01T00:00:00Z') },
        joinedAt,
        seen: new Set(),
      }),
    ).toEqual([]);
  });
});
