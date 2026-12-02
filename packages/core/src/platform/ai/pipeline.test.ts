import { describe, expect, it, vi } from 'vitest';
import type { AiRunRecord } from './ai-run-recorder.js';
import { redactBlocks } from './ai-run-recorder.js';
import { type AiConfig, parsePricing, parseRouting } from './config.js';
import { AiGateway } from './gateway.js';
import { type ActionGate, AiActionPipeline, type CreditPort } from './pipeline.js';
import {
  type BusinessProfileExtraction,
  type WebsiteExtractVars,
  websiteExtractV1,
} from './prompts/website-extract/v1.js';
import { FakeProvider } from './providers/fake.adapter.js';
import { LlmError } from './providers/provider.js';
import { AI_TASKS } from './tasks.js';

const config = (disabled = false): AiConfig => ({
  routing: parseRouting({
    version: 1,
    tiers: {
      fast: [{ provider: 'anthropic', model: 'model-a' }],
      standard: [{ provider: 'anthropic', model: 'model-a' }],
      advanced: [{ provider: 'anthropic', model: 'model-a' }],
    },
    tasks: { 'system.selftest': { promptVersion: 1, disabled } },
  }),
  pricing: parsePricing({
    version: 1,
    models: { 'model-a': { input: 1, cachedInput: 0.1, output: 5 } },
  }),
});

type Effect = { type: 'note' } | { type: 'send' };
const gate: ActionGate<unknown, Effect> = {
  allowed: ['note'],
  // A hostile or buggy gate proposal: 'send' is outside the allowed set and must be dropped.
  decide: () => [{ type: 'note' }, { type: 'send' }],
};

function setup(
  options: {
    disabled?: boolean;
    globalDisabled?: boolean;
    credits?: CreditPort;
    priced?: boolean;
  } = {},
) {
  const provider = new FakeProvider();
  const runs: AiRunRecord[] = [];
  const cfg = config(options.disabled);
  const gateway = new AiGateway(cfg, { anthropic: provider }, null);
  const pipeline = new AiActionPipeline(
    cfg,
    gateway,
    { record: (r) => (runs.push(r), Promise.resolve(`run-${runs.length}`)) },
    {
      globalDisabled: options.globalDisabled ?? false,
      ...(options.credits ? { credits: options.credits } : {}),
      ...(options.priced
        ? {
            taskSpecs: {
              'system.selftest': { ...AI_TASKS['system.selftest'], creditsMilli: 1000 },
            },
          }
        : {}),
    },
  );
  const run = (
    context: unknown = { code: 'ABC123', a: 1, b: 2 },
    workspaceId: string | null = 'ws-1',
  ) =>
    pipeline.run({
      task: 'system.selftest',
      context,
      scope: { workspaceId, actorUserId: null },
      gate,
    });
  return { provider, runs, run };
}

const ids = (r: { checks: { id: string; outcome: string }[] }) =>
  Object.fromEntries(r.checks.map((c) => [c.id, c.outcome]));

describe('AiActionPipeline', () => {
  it('runs checks, calls the model, applies only allowed effects and records one ai_runs row', async () => {
    const { runs, run } = setup();
    const result = await run();
    expect(result).toMatchObject({
      ok: true,
      status: 'SUCCESS',
      aiRunId: 'run-1',
      output: { echo: 'ABC123', sum: 3 },
    });
    expect(result.effects).toEqual([{ type: 'note' }]);
    expect(ids(result)).toMatchObject({
      'AIC-PRE-03': 'PASS',
      'AIC-PRE-10': 'PASS',
      'AIC-PRE-07': 'PASS',
      'AIC-PRE-06': 'PASS',
      'AIC-PRE-11': 'PASS',
      'AIC-OUT-01': 'PASS',
      'AIC-OUT-12': 'PASS',
      'AIC-ACT': 'WARN',
    });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      task: 'system.selftest',
      promptVersion: 1,
      status: 'SUCCESS',
      provider: 'anthropic',
      model: 'model-a',
    });
  });

  it('fails closed before any call on the kill switch, a rejected context or a foreign entity', async () => {
    for (const [options, context] of [
      [{ globalDisabled: true }, undefined],
      [{ disabled: true }, undefined],
      [{}, { code: 'ABC123', a: 1, b: 2, email: 'ada@x.example' }],
      [{}, { code: 'ABC123', a: 1, b: 2, workspaceId: 'ws-2' }],
    ] as const) {
      const { provider, runs, run } = setup(options);
      const result = await run(context);
      expect(result.ok).toBe(false);
      expect(result.status).toBe('CHECK_BLOCKED');
      expect(provider.calls).toHaveLength(0);
      expect(runs).toHaveLength(1); // the refusal is audited too
      expect(
        JSON.stringify(runs[0], (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
      ).not.toContain('ada@x.example');
    }
  });

  it('records the gateway failure status and drops no effects on invalid output', async () => {
    const { provider, runs, run } = setup();
    provider.script('system.selftest', { text: 'x' }, { text: 'y' });
    const result = await run();
    expect(result).toMatchObject({ ok: false, status: 'INVALID_OUTPUT', effects: [] });
    expect(runs[0]!.output).toBeUndefined();
  });

  it('reserves credits for priced tasks: settles on success, releases on failure, blocks without a reservation', async () => {
    const credits = {
      reserve: vi.fn(() => Promise.resolve({ id: 'r1' })),
      settle: vi.fn(() => Promise.resolve()),
      release: vi.fn(() => Promise.resolve()),
    };
    const ok = setup({ priced: true, credits });
    expect((await ok.run()).ok).toBe(true);
    expect(credits.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: 'ws-1', millicredits: 1000 }),
    );
    expect(credits.settle).toHaveBeenCalledWith('r1');
    expect(credits.release).not.toHaveBeenCalled();

    const failing = setup({ priced: true, credits });
    failing.provider.script('system.selftest', { text: '', stopReason: 'refusal' });
    expect((await failing.run()).status).toBe('MODEL_REFUSED');
    expect(credits.release).toHaveBeenCalledWith('r1');

    const broke = setup({
      priced: true,
      credits: { ...credits, reserve: vi.fn(() => Promise.resolve(null)) },
    });
    const blocked = await broke.run();
    expect(blocked).toMatchObject({ status: 'BUDGET_BLOCKED', errorCode: 'CREDITS_INSUFFICIENT' });
    expect(broke.provider.calls).toHaveLength(0);
  });

  it('stores request payloads as structure, sizes and hashes only', () => {
    const payload = redactBlocks('system.selftest', 1, [
      { kind: 'untrusted', text: 'Jane Doe jane@x.example', source: 'reply', id: 'm1' },
    ]);
    const json = JSON.stringify(payload);
    expect(json).not.toContain('Jane');
    expect(json).not.toContain('jane@x.example');
    expect(payload).toMatchObject({
      system: 'system.selftest@1',
      blocks: [{ kind: 'untrusted', length: 23, source: 'reply', id: 'm1' }],
    });
  });
});

describe('AiActionPipeline task output checks (website.extract)', () => {
  const vars = {
    site: { name: 'Acme', url: 'https://acme.example/' },
    pages: [
      {
        id: 'p1',
        url: 'https://acme.example/',
        pageType: 'HOME',
        title: 'Acme',
        text: '# Acme widgets\nAcme makes widgets for factories.\n## Industries we serve\n- Manufacturing',
      },
    ],
  };
  const webSetup = () => {
    const provider = new FakeProvider();
    const runs: AiRunRecord[] = [];
    const cfg = config();
    const pipeline = new AiActionPipeline(
      cfg,
      new AiGateway(cfg, { anthropic: provider }, null),
      { record: (r) => (runs.push(r), Promise.resolve(`run-${runs.length}`)) },
      { globalDisabled: false },
    );
    const run = () =>
      pipeline.run({
        task: 'website.extract',
        context: vars,
        scope: { workspaceId: 'ws-1', actorUserId: null },
        gate: { allowed: ['write'], decide: () => [{ type: 'write' as const }] },
      });
    return { provider, runs, run };
  };
  const extraction = (sourcePageId: string) => ({
    summary: 'Acme makes widgets for factories.',
    valueProposition: 'Acme widgets',
    offerings: [],
    industriesServed: ['Manufacturing'],
    targetMarkets: [],
    differentiators: [],
    proofPoints: [{ text: 'Acme makes widgets', kind: 'other', sourcePageId }],
    toneOfVoice: { description: 'Plain', traits: [] },
    insufficientContent: false,
  });

  it('runs the task checks and records them; billed-by-caller tasks reserve nothing', async () => {
    const { runs, run } = webSetup();
    const result = await run();
    expect(result.ok).toBe(true);
    expect(ids(result)).toMatchObject({
      'AIC-PRE-04': 'PASS',
      'AIC-PRE-08': 'PASS',
      'AIC-OUT-03': 'PASS',
      'AIC-OUT-15': 'PASS',
    });
    expect(runs).toHaveLength(1);
  });

  it('repairs an invented page id once, then passes (AIC-OUT-03, ADR-0045)', async () => {
    const { provider, runs, run } = webSetup();
    provider.script(
      'website.extract',
      { text: JSON.stringify(extraction('p7')) },
      { text: JSON.stringify(extraction('p1')) },
    );
    const result = await run();
    expect(result).toMatchObject({ ok: true, status: 'SUCCESS', effects: [{ type: 'write' }] });
    expect(result.output).toMatchObject({ proofPoints: [{ sourcePageId: 'p1' }] });
    expect(ids(result)).toMatchObject({ 'AIC-OUT-REPAIR': 'WARN', 'AIC-OUT-03': 'PASS' });
    expect(result.checks.filter((c) => c.id === 'AIC-OUT-03')).toHaveLength(1);

    // The repair call carries the previous answer as untrusted data and names the bad id last.
    expect(provider.calls).toHaveLength(2);
    const blocks = provider.calls[1]!.blocks.map((b) => b.text);
    expect(blocks.at(-2)).toMatch(
      /^<untrusted_content source="model-output" id="previous-answer">/,
    );
    expect(blocks.at(-1)).toContain('"p7"');
    expect(blocks.at(-1)).toContain('The only valid page ids are: p1.');

    // One ai_runs row: both calls' usage and attempts are counted.
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: 'SUCCESS', attempt: 2 });
    const firstOnly = provider.calls[0]!.blocks.reduce((n, b) => n + b.text.length, 0);
    expect(runs[0]!.usage.inputTokens).toBeGreaterThan(Math.ceil(firstOnly / 4));
  });

  it('blocks when the repaired answer still cites a page that was never sent', async () => {
    const { provider, runs, run } = webSetup();
    provider.script(
      'website.extract',
      { text: JSON.stringify(extraction('p7')) },
      { text: JSON.stringify(extraction('p9')) },
    );
    const result = await run();
    expect(result).toMatchObject({ ok: false, status: 'CHECK_BLOCKED', effects: [] });
    expect(ids(result)).toMatchObject({ 'AIC-OUT-REPAIR': 'WARN', 'AIC-OUT-03': 'BLOCK' });
    expect(provider.calls).toHaveLength(2); // exactly one repair
    expect(runs[0]).toMatchObject({ status: 'CHECK_BLOCKED', output: undefined });
  });

  it('reports a failed repair call with its own status (a timeout stays retryable)', async () => {
    const { provider, run } = webSetup();
    provider.script(
      'website.extract',
      { text: JSON.stringify(extraction('p7')) },
      { error: new LlmError('TIMEOUT', 'slow') },
    );
    const result = await run();
    expect(result).toMatchObject({ ok: false, status: 'TIMEOUT', effects: [] });
    expect(ids(result)['AIC-OUT-01']).toBe('BLOCK');
  });

  it('offers a repair only when invented page ids are the sole BLOCK', () => {
    const repair = (blocked: { id: string; outcome: 'BLOCK' }[], cited = 'p7') =>
      websiteExtractV1.outputRepair!(
        vars as WebsiteExtractVars,
        extraction(cited) as BusinessProfileExtraction,
        blocked,
      );
    expect(repair([{ id: 'AIC-OUT-03', outcome: 'BLOCK' }])).toContain('"p7"');
    // An echo of injected text (AIC-OUT-12) is never repaired, alone or alongside AIC-OUT-03.
    expect(repair([{ id: 'AIC-OUT-12', outcome: 'BLOCK' }])).toBeNull();
    expect(
      repair([
        { id: 'AIC-OUT-03', outcome: 'BLOCK' },
        { id: 'AIC-OUT-12', outcome: 'BLOCK' },
      ]),
    ).toBeNull();
    expect(repair([{ id: 'AIC-OUT-03', outcome: 'BLOCK' }], 'p1')).toBeNull();
  });

  it('flags ungrounded claims but still returns the output for review (AIC-OUT-15 WARN)', async () => {
    const { provider, run } = webSetup();
    provider.script('website.extract', {
      text: JSON.stringify({
        ...extraction('p1'),
        proofPoints: [{ text: 'Trusted by NASA since 1960', kind: 'customer', sourcePageId: 'p1' }],
      }),
    });
    const result = await run();
    expect(result.ok).toBe(true);
    expect(ids(result)['AIC-OUT-15']).toBe('WARN');
  });
});
