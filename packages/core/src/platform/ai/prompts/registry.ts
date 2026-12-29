import type { PromptModule } from '../tasks.js';
import { systemSelftestV1 } from './system-selftest/v1.js';
import { icpGenerateV1 } from './icp-generate/v1.js';
import { websiteExtractV1 } from './website-extract/v1.js';
import { researchExtractV1 } from './research-extract/v1.js';
import { draftGenerateV1 } from './draft-generate/v1.js';
import { replyClassifyV1 } from './reply-classify/v1.js';
import { replySuggestV1 } from './reply-suggest/v1.js';

/**
 * Prompt registry (ADR-0031): `task@version` → module. The active version per task comes from
 * ai-routing.yaml, so rolling back is a config change. Every prompt change bumps the version.
 */
// `any` here: the registry holds modules of different input/output types; callers narrow by task.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const PROMPTS: Record<string, PromptModule<any, any>> = {
  [`${systemSelftestV1.task}@${systemSelftestV1.version}`]: systemSelftestV1,
  [`${websiteExtractV1.task}@${websiteExtractV1.version}`]: websiteExtractV1,
  [`${icpGenerateV1.task}@${icpGenerateV1.version}`]: icpGenerateV1,
  [`${researchExtractV1.task}@${researchExtractV1.version}`]: researchExtractV1,
  [`${draftGenerateV1.task}@${draftGenerateV1.version}`]: draftGenerateV1,
  [`${replyClassifyV1.task}@${replyClassifyV1.version}`]: replyClassifyV1,
  [`${replySuggestV1.task}@${replySuggestV1.version}`]: replySuggestV1,
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function getPrompt(task: string, version: number): PromptModule<any, any> {
  const prompt = PROMPTS[`${task}@${version}`];
  if (!prompt) throw new Error(`No prompt registered for ${task}@${version}`);
  return prompt;
}

export function registeredPrompts(): string[] {
  return Object.keys(PROMPTS);
}
