import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { AiRunRecord, AiRunSink } from '../ai-run-recorder.js';
import { AI_CONFIG_DIR, type AiConfig, type AiRoute } from '../config.js';
import { AiGateway } from '../gateway.js';
import { type ActionGate, AiActionPipeline } from '../pipeline.js';
import { getPrompt } from '../prompts/registry.js';
import type { LlmProvider } from '../providers/provider.js';
import { type AiTaskKey, taskSpec } from '../tasks.js';

/**
 * Eval harness (05-ai-orchestration §11, ADR-0031): runs a task's golden cases through the real
 * AiActionPipeline (every check included) against one provider, scores each output with the
 * prompt module's scorer and reports pass rate, latency, tokens and cost. Nothing is written to
 * the database: runs go to an in-memory sink.
 */

export const EVAL_DIR = path.resolve(AI_CONFIG_DIR, '../test/ai-evals');

export interface EvalCase {
  id: string;
  context: unknown;
  /** Golden answer for the task's scorer (optional: some tasks score from the context alone). */
  expected?: unknown;
}

export interface EvalCaseResult {
  id: string;
  pass: boolean;
  status: string;
  detail?: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: string;
  label?: { expected: string; actual: string | null };
  /** Tries it took: only a provider that did not answer is tried again, never a wrong answer. */
  attempts: number;
  /** What the model wrote (made-up cases only), so a person can read it in the report. */
  output?: unknown;
}

/** Quality per label of a classification task. */
export interface LabelMetrics {
  label: string;
  cases: number;
  /** Of the cases with this golden label, the share given it. */
  recall: number;
  /** Of the answers with this label, the share that was right; null when it was never given. */
  precision: number | null;
}

export interface EvalReport {
  task: string;
  promptVersion: number;
  provider: string;
  model: string;
  cases: number;
  passed: number;
  passRate: number;
  meanLatencyMs: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: string;
  /** Classification tasks only. */
  labels?: LabelMetrics[];
  /** Labels whose recall is below the prompt's `minRecall`. */
  belowMinRecall: string[];
  /** Cases that needed another try because the provider did not answer. */
  retried: number;
  results: EvalCaseResult[];
}

export function loadCases(task: string, dir = EVAL_DIR): EvalCase[] {
  const file = path.join(dir, task, 'cases.jsonl');
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.trim().startsWith('//'))
    .map((line, index) => {
      const value = JSON.parse(line) as Partial<EvalCase>;
      if (!value.id || value.context === undefined)
        throw new Error(`${file}:${index + 1}: needs "id" and "context"`);
      return {
        id: value.id,
        context: value.context,
        ...(value.expected === undefined ? {} : { expected: value.expected }),
      };
    });
}

class MemorySink implements AiRunSink {
  readonly runs: AiRunRecord[] = [];
  record(run: AiRunRecord): Promise<string> {
    this.runs.push(run);
    return Promise.resolve(`eval-${this.runs.length}`);
  }
}

/** Precision and recall per label. A case that failed before an answer counts against recall. */
export function labelMetrics(
  labels: readonly { expected: string; actual: string | null }[],
): LabelMetrics[] {
  const names = [...new Set(labels.map((l) => l.expected))].sort();
  return names.map((label) => {
    const golden = labels.filter((l) => l.expected === label);
    const given = labels.filter((l) => l.actual === label);
    return {
      label,
      cases: golden.length,
      recall: golden.filter((l) => l.actual === label).length / golden.length,
      precision: given.length
        ? given.filter((l) => l.expected === label).length / given.length
        : null,
    };
  });
}

/** As the jobs do: a provider that did not answer gets three tries in all. */
const MAX_ATTEMPTS = 3;
const NO_ANSWER = new Set(['TIMEOUT', 'PROVIDER_ERROR']);

const NO_EFFECTS: ActionGate<unknown, { type: 'none' }> = { allowed: [], decide: () => [] };

export async function runEval(options: {
  task: AiTaskKey;
  config: AiConfig;
  provider: LlmProvider;
  model: string;
  cases: EvalCase[];
  /** Cases run at the same time (default 1). */
  concurrency?: number;
}): Promise<EvalReport> {
  const spec = taskSpec(options.task);
  const tier = options.config.routing.tasks[options.task]?.tier ?? spec.tier;
  const route: AiRoute = {
    provider: options.provider.name,
    model: options.model,
    rpm: 1_000,
    serverFallback: false,
    // Same sampling/effort behaviour as the routed entry for this model (default: reasoning model).
    reasoning:
      options.config.routing.tiers[tier].find(
        (r) => r.provider === options.provider.name && r.model === options.model,
      )?.reasoning ?? true,
  };
  // Pin the task's tier to the one provider/model under test (no fallback during evals).
  const config: AiConfig = {
    ...options.config,
    routing: {
      ...options.config.routing,
      tiers: { ...options.config.routing.tiers, [tier]: [route] },
    },
  };
  const fakeMode = options.provider.name === 'fake';
  const gateway = new AiGateway(config, { [options.provider.name]: options.provider }, null, {
    fakeMode,
  });
  const version = config.routing.tasks[options.task]?.promptVersion ?? 1;
  const prompt = getPrompt(options.task, version);

  const runCase = async (testCase: EvalCase): Promise<EvalCaseResult> => {
    // A sink per case: cases may run at the same time.
    const sink = new MemorySink();
    const pipeline = new AiActionPipeline(config, gateway, sink, { globalDisabled: false });
    const attempt = () =>
      pipeline.run({
        task: options.task,
        context: testCase.context,
        scope: { workspaceId: null, actorUserId: null, entity: { type: 'eval', id: testCase.id } },
        gate: NO_EFFECTS,
      });
    let result = await attempt();
    let attempts = 1;
    while (!result.ok && NO_ANSWER.has(result.status) && attempts < MAX_ATTEMPTS) {
      result = await attempt();
      attempts += 1;
    }
    const run = sink.runs.at(-1)!;
    const scored: ReturnType<typeof prompt.score> = result.ok
      ? prompt.score(testCase.context, result.output, testCase.expected)
      : { pass: false, detail: result.errorCode ?? result.status };
    const golden = (testCase.expected as { category?: unknown } | undefined)?.category;
    const label = scored.label ?? (typeof golden === 'string' ? { expected: golden } : null);
    return {
      id: testCase.id,
      pass: scored.pass,
      status: result.status,
      ...(scored.detail ? { detail: scored.detail } : {}),
      latencyMs: run.latencyMs,
      inputTokens: run.usage.inputTokens,
      outputTokens: run.usage.outputTokens,
      costMicros: run.costMicros.toString(),
      attempts,
      ...(label ? { label: { actual: null, ...label } } : {}),
      ...(result.ok ? { output: result.output } : {}),
    };
  };
  const results: EvalCaseResult[] = [];
  const size = Math.max(1, options.concurrency ?? 1);
  for (let i = 0; i < options.cases.length; i += size) {
    results.push(...(await Promise.all(options.cases.slice(i, i + size).map(runCase))));
  }
  const labelled = results.flatMap((r) => (r.label ? [r.label] : []));
  const labels = labelled.length ? labelMetrics(labelled) : undefined;
  const belowMinRecall = Object.entries(prompt.minRecall ?? {})
    .filter(([name, min]) => (labels?.find((l) => l.label === name)?.recall ?? 1) < min)
    .map(([name]) => name);

  const passed = results.filter((r) => r.pass).length;
  const sum = (pick: (r: EvalCaseResult) => number) => results.reduce((n, r) => n + pick(r), 0);
  return {
    task: options.task,
    promptVersion: version,
    provider: options.provider.name,
    model: options.model,
    cases: results.length,
    passed,
    passRate: results.length ? passed / results.length : 0,
    meanLatencyMs: results.length ? Math.round(sum((r) => r.latencyMs) / results.length) : 0,
    inputTokens: sum((r) => r.inputTokens),
    outputTokens: sum((r) => r.outputTokens),
    costMicros: results.reduce((n, r) => n + BigInt(r.costMicros), 0n).toString(),
    ...(labels ? { labels } : {}),
    belowMinRecall,
    retried: results.filter((r) => r.attempts > 1).length,
    results,
  };
}
