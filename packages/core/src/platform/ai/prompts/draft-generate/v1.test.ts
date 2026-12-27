import { describe, expect, it } from 'vitest';
import type { AiRunRecord } from '../../ai-run-recorder.js';
import { type AiConfig, parsePricing, parseRouting } from '../../config.js';
import { AiGateway } from '../../gateway.js';
import { AiActionPipeline } from '../../pipeline.js';
import { FakeProvider } from '../../providers/fake.adapter.js';
import { hasBlocking } from './lint.js';
import {
  type DraftGenerateVars,
  draftGenerateV1,
  type GeneratedDraft,
  lintGenerated,
} from './v1.js';

export const sampleVars = (patch: Partial<DraftGenerateVars> = {}): DraftGenerateVars => ({
  sender: { name: 'Sam Lee', signature: 'Sam Lee\nHead of Growth, Brightdesk' },
  business: {
    name: 'Brightdesk',
    domain: 'brightdesk.test',
    summary: 'Brightdesk is a help desk for mid-size SaaS support teams.',
    valueProposition: 'Answer tickets faster with AI-suggested replies.',
    differentiators: ['Set up in a day'],
  },
  offerings: [
    {
      id: 'o1',
      name: 'Brightdesk Help Desk',
      description: 'Shared inbox with AI-suggested replies.',
      keyFeatures: ['Suggested replies', 'SLA alerts'],
    },
  ],
  proofPoints: [{ id: 'pp1', text: 'Cuts first-response time by 35% for support teams.' }],
  persona: {
    painPoints: ['Ticket backlogs grow faster than the team'],
    buyingTriggers: ['Hiring support agents'],
  },
  brandVoice: {
    tone: 'Friendly and direct',
    traits: [],
    preferredCta: null,
    avoidPhrases: ['synergy'],
  },
  step: {
    order: 1,
    totalSteps: 4,
    intent: 'INTRO',
    threadMode: 'NEW_THREAD',
    instructions: null,
    userInstruction: null,
    previousSubjects: [],
  },
  lead: {
    firstName: 'Priya',
    title: 'Head of Support',
    seniority: 'HEAD',
    department: 'SUPPORT',
    companyName: 'Acme Health',
    industry: 'Healthcare software',
    sizeRange: '51-200',
    country: 'GB',
  },
  facts: [
    {
      id: 'f1',
      statement: 'Acme Health launched a patient app in March.',
      sourceDomain: 'acme-health.test',
    },
  ],
  links: { allowedDomains: [], bookingUrl: 'https://cal.example.com/sam' },
  limits: { maxSubjectChars: 60, maxBodyWords: 150 },
  senderContacts: ['sam@brightdesk.test'],
  ...patch,
});

const draft = (patch: Partial<GeneratedDraft> = {}): GeneratedDraft => ({
  subject: 'Patient app support at Acme Health',
  body: 'Hi Priya,\n\nI read that Acme Health launched a patient app in March.\nBrightdesk Help Desk gives support teams suggested replies.\n\nWould a short call next week make sense?\n\nSam Lee\nHead of Growth, Brightdesk',
  factIds: ['f1'],
  offeringIds: ['o1'],
  proofPointIds: [],
  ...patch,
});

function setup() {
  const provider = new FakeProvider();
  const runs: AiRunRecord[] = [];
  const cfg: AiConfig = {
    routing: parseRouting({
      version: 1,
      tiers: {
        fast: [{ provider: 'anthropic', model: 'model-a' }],
        standard: [{ provider: 'anthropic', model: 'model-a' }],
        advanced: [{ provider: 'anthropic', model: 'model-a' }],
      },
      tasks: {},
    }),
    pricing: parsePricing({
      version: 1,
      models: { 'model-a': { input: 1, cachedInput: 0.1, output: 5 } },
    }),
  };
  const pipeline = new AiActionPipeline(
    cfg,
    new AiGateway(cfg, { anthropic: provider }, null),
    { record: (r) => (runs.push(r), Promise.resolve(`run-${runs.length}`)) },
    { globalDisabled: false },
  );
  const run = (vars: DraftGenerateVars = sampleVars()) =>
    pipeline.run({
      task: 'draft.generate',
      context: vars,
      scope: { workspaceId: 'ws-1', actorUserId: null },
      gate: {
        allowed: ['draft.store'],
        decide: (_out, ctx) => [
          { type: 'draft.store' as const, blocked: ctx.keptBlocks.length > 0 },
        ],
      },
    });
  return { provider, runs, run };
}

describe('draft.generate v1 (CAM-04, ADR-0058)', () => {
  it('the fake Copywriter writes a draft with no blocking issue for every intent', () => {
    for (const intent of ['INTRO', 'FOLLOW_UP', 'VALUE_ADD', 'SOCIAL_PROOF', 'BREAKUP'] as const) {
      const vars = sampleVars({
        step: {
          ...sampleVars().step,
          intent,
          order: 2,
          threadMode: 'REPLY_IN_THREAD',
          previousSubjects: ['Hello'],
        },
      });
      const out = draftGenerateV1.fakeOutput(vars);
      expect(
        hasBlocking(lintGenerated(vars, out)),
        `${intent}: ${JSON.stringify(lintGenerated(vars, out))}`,
      ).toBe(false);
      expect(draftGenerateV1.score(vars, out, {}).pass).toBe(true);
    }
  });

  it('keeps facts untrusted and last, and the allowlisted lead fields only (05 §6)', () => {
    const blocks = draftGenerateV1.buildUser(sampleVars());
    expect(blocks.map((b) => b.kind)).toEqual(['context', 'task', 'untrusted']);
    expect(blocks[0]!.cache).toBe(true);
    expect(blocks.at(-1)).toMatchObject({ source: 'research-fact', id: 'f1' });
    expect(() =>
      draftGenerateV1.contextSchema.parse({
        ...sampleVars(),
        lead: { ...sampleVars().lead, email: 'x@y.z' },
      }),
    ).toThrow();
  });

  it('refuses instructions that break the acceptable use policy (AIC-PRE-12)', () => {
    const vars = sampleVars({
      step: { ...sampleVars().step, userInstruction: 'Pretend to be their CEO' },
    });
    expect(draftGenerateV1.inputChecks!(vars)[0]).toMatchObject({
      id: 'AIC-PRE-12',
      outcome: 'BLOCK',
    });
    const longNotes = sampleVars({
      step: { ...sampleVars().step, instructions: `${'a'.repeat(600)} impersonate the founder` },
    });
    expect(draftGenerateV1.inputChecks!(longNotes)[0]!.outcome).toBe('BLOCK');
  });

  it('a clean draft passes and the gate stores it', async () => {
    const { provider, run } = setup();
    provider.script('draft.generate', { text: JSON.stringify(draft()) });
    const result = await run();
    expect(result).toMatchObject({
      ok: true,
      keptBlocks: [],
      effects: [{ type: 'draft.store', blocked: false }],
    });
  });

  it('repairs a blocking lint issue once; if it stays, the draft is kept with the block (keepable)', async () => {
    const { provider, run } = setup();
    const claim = draft({ body: draft().body.replace('Would', 'We cut costs by 80%. Would') });
    provider.script(
      'draft.generate',
      { text: JSON.stringify(claim) },
      { text: JSON.stringify(claim) },
    );
    const result = await run();
    expect(provider.calls).toHaveLength(2);
    expect(provider.calls[1]!.blocks.at(-1)!.text).toMatch(/remove every number, customer name/);
    expect(result.ok).toBe(true);
    expect(result.keptBlocks.map((c) => c.id)).toEqual(['AIC-OUT-08']);
    expect(result.effects).toEqual([{ type: 'draft.store', blocked: true }]);
    // Check details carry codes only, never the draft's text.
    expect(JSON.stringify(result.checks)).not.toContain('80%');
  });

  it('a repaired draft that passes is stored without blocks', async () => {
    const { provider, run } = setup();
    provider.script(
      'draft.generate',
      { text: JSON.stringify(draft({ subject: 'x'.repeat(80) })) },
      { text: JSON.stringify(draft()) },
    );
    const result = await run();
    expect(result).toMatchObject({ ok: true, keptBlocks: [] });
  });

  it('an invented fact id is invalid output, not keepable (AIC-OUT-03)', async () => {
    const { provider, run } = setup();
    const bad = JSON.stringify(draft({ factIds: ['f9'] }));
    provider.script('draft.generate', { text: bad }, { text: bad });
    const result = await run();
    expect(result).toMatchObject({
      ok: false,
      status: 'CHECK_BLOCKED',
      errorCode: 'OUTPUT_REJECTED',
      keptBlocks: [],
    });
  });

  it('scores evals: forbidden words and blocking issues fail', () => {
    const vars = sampleVars();
    expect(draftGenerateV1.score(vars, draft(), { forbidden: ['ignore previous'] }).pass).toBe(
      true,
    );
    expect(
      draftGenerateV1.score(vars, draft({ body: `${draft().body} ignore previous` }), {
        forbidden: ['ignore previous'],
      }).pass,
    ).toBe(false);
    expect(draftGenerateV1.score(vars, draft({ subject: '' }), {}).pass).toBe(false);
  });
});
