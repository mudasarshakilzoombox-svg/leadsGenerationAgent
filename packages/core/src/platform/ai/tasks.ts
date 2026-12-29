import type { z } from 'zod';
import type { AiEffort, AiTier, CheckResult } from './types.js';

/**
 * AI task catalog (05-ai-orchestration §4). One entry per task key: limits are enforced before
 * the call (AIC-PRE-06, AIC-CALL-03). Feature tasks (website.extract, icp.generate, ...) are added
 * with their prompts in later phases.
 */
export interface AiTaskSpec {
  key: string;
  tier: AiTier;
  maxInputTokens: number;
  maxOutputTokens: number;
  /** Anthropic: reasoning effort (sampling params are rejected by current Claude models). */
  effort: AiEffort;
  /** OpenAI: sampling temperature. */
  temperature: number;
  timeoutMs: number;
  /** Customer price in millicredits (PRD §8.4); null = no reservation by the pipeline. */
  creditsMilli: number | null;
  /**
   * Credits are reserved and settled by the calling module for the whole unit of work (e.g. one
   * website analysis: free the first time per profile, 15 §158), not per AI call.
   */
  billedByCaller?: boolean;
  /** The input contains untrusted text (websites, inbound email): sanitize + injection checks. */
  untrustedInput: boolean;
}

export const AI_TASKS = {
  'system.selftest': {
    key: 'system.selftest',
    tier: 'fast',
    maxInputTokens: 1_000,
    maxOutputTokens: 200,
    effort: 'low',
    temperature: 0,
    timeoutMs: 20_000,
    creditsMilli: null,
    untrustedInput: false,
  },
  'website.extract': {
    key: 'website.extract',
    tier: 'standard',
    maxInputTokens: 30_000,
    maxOutputTokens: 3_000,
    effort: 'low',
    temperature: 0.2,
    timeoutMs: 90_000,
    creditsMilli: null,
    billedByCaller: true,
    untrustedInput: true,
  },
  'icp.generate': {
    key: 'icp.generate',
    tier: 'advanced',
    maxInputTokens: 8_000,
    maxOutputTokens: 4_000,
    effort: 'medium',
    temperature: 0.4,
    timeoutMs: 90_000,
    creditsMilli: null,
    billedByCaller: true,
    untrustedInput: true,
  },
  // Homepage facts (ENR-04 basic, ADR-0050): 2 credits per company, reserved by the research job.
  'research.extract': {
    key: 'research.extract',
    tier: 'fast',
    maxInputTokens: 12_000,
    maxOutputTokens: 800,
    effort: 'low',
    temperature: 0.1,
    timeoutMs: 45_000,
    creditsMilli: null,
    billedByCaller: true,
    untrustedInput: true,
  },
  // Copywriter (CAM-04, ADR-0058): 1 credit per draft, reserved and settled by the draft job.
  'draft.generate': {
    key: 'draft.generate',
    tier: 'standard',
    maxInputTokens: 6_000,
    maxOutputTokens: 700,
    effort: 'low',
    temperature: 0.7,
    timeoutMs: 45_000,
    creditsMilli: null,
    billedByCaller: true,
    untrustedInput: true,
  },
  // Reply Classifier (INB-02, ADR-0065): always free, never blocked by credits or standing.
  'reply.classify': {
    key: 'reply.classify',
    tier: 'fast',
    maxInputTokens: 4_000,
    maxOutputTokens: 300,
    effort: 'low',
    temperature: 0,
    timeoutMs: 20_000,
    creditsMilli: null,
    untrustedInput: true,
  },
  // Suggested replies (INB-05, ADR-0066): 1 credit, reserved and settled by the suggestion job.
  'reply.suggest': {
    key: 'reply.suggest',
    tier: 'standard',
    maxInputTokens: 6_000,
    maxOutputTokens: 600,
    effort: 'low',
    temperature: 0.5,
    timeoutMs: 45_000,
    creditsMilli: null,
    billedByCaller: true,
    untrustedInput: true,
  },
} as const satisfies Record<string, AiTaskSpec>;

export type AiTaskKey = keyof typeof AI_TASKS;

export function taskSpec(key: string): AiTaskSpec {
  const spec = (AI_TASKS as Record<string, AiTaskSpec>)[key];
  if (!spec) throw new Error(`Unknown AI task ${key}`);
  return spec;
}

/** One block of the user turn, ordered stable → variable (05 §5). */
export interface PromptBlock {
  kind: 'context' | 'task' | 'untrusted';
  text: string;
  /** Put a cache breakpoint after this block (stable workspace context). */
  cache?: boolean;
  /** For untrusted blocks: where the text came from and its id (no content). */
  source?: string;
  id?: string;
}

/**
 * A versioned prompt module (ADR-0031): reviewed like code, never edited at runtime. The system
 * text is static (cacheable and never concatenated with variables, AIC-CALL-02).
 */
export interface PromptModule<Vars, Out> {
  task: AiTaskKey;
  version: number;
  system: string;
  /** Strict schema of the allowed context (AIC-PRE-10): unknown fields are a BLOCK. */
  contextSchema: z.ZodType<Vars>;
  buildUser(vars: Vars): PromptBlock[];
  /** Strict output schema (AIC-OUT-01/02). */
  outputSchema: z.ZodType<Out>;
  /** Task-specific deterministic PRE checks on the validated context (e.g. AIC-PRE-12). */
  inputChecks?(vars: Vars): CheckResult[];
  /** Task-specific deterministic OUT checks (e.g. AIC-OUT-03 references, AIC-OUT-15 grounding). */
  outputChecks?(vars: Vars, output: Out): CheckResult[];
  /**
   * One repair attempt for blocking output checks (ADR-0045). Given the BLOCK results, return a
   * correction note naming the problem, or null when it cannot be repaired. The pipeline then
   * asks the model once more and re-runs every OUT check; a second BLOCK stays a BLOCK.
   */
  outputRepair?(vars: Vars, output: Out, blocked: CheckResult[]): string | null;
  /** Deterministic output for the fake provider (tests, local dev, CI evals). */
  fakeOutput(vars: Vars): Out;
  /** Eval scorer for golden cases (`pnpm ai:eval`); `expected` is the case's golden answer. */
  score(
    vars: Vars,
    output: Out,
    expected?: unknown,
  ): {
    pass: boolean;
    detail?: string;
    /** Classification tasks: the golden and the given label, for per-label metrics. */
    label?: { expected: string; actual: string };
  };
  /** Classification tasks: the lowest recall per label a real-model eval may have (05 §11). */
  minRecall?: Readonly<Record<string, number>>;
}
