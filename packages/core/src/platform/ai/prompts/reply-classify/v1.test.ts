import { REPLY_CATEGORIES } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import { labelMetrics, loadCases } from '../../eval/run-eval.js';
import {
  groundedReferral,
  type ReplyClassificationOutput,
  ReplyClassifyExpectedSchema,
  type ReplyClassifyVars,
  replyClassifyV1 as prompt,
} from './v1.js';

const vars: ReplyClassifyVars = {
  subject: 'Re: Quick question',
  senderDomain: 'globex.example',
  reply: 'Please speak to Priya Nair, priya.nair@globex.example.',
  previousMessage: null,
};
const out = (referral: ReplyClassificationOutput['referral']): ReplyClassificationOutput => ({
  category: 'REFERRAL',
  confidence: 0.9,
  sentiment: 'NEUTRAL',
  summary: 'Points to a colleague.',
  referral,
  questions: [],
});

describe('reply.classify v1', () => {
  it('keeps only a referral that is written in the reply', () => {
    expect(
      groundedReferral(vars, out({ name: 'Priya Nair', email: 'priya.nair@globex.example' })),
    ).toEqual({ name: 'Priya Nair', email: 'priya.nair@globex.example' });
    const invented = out({ name: 'Eve Mallory', email: 'eve@evil.example' });
    expect(groundedReferral(vars, invented)).toBeNull();
    expect(prompt.outputChecks!(vars, invented)[0]?.outcome).toBe('WARN');
    expect(groundedReferral(vars, out(null))).toBeNull();
  });

  it('sends the reply as untrusted data and rejects unknown context fields', () => {
    const blocks = prompt.buildUser({ ...vars, previousMessage: 'Hi' });
    expect(blocks.find((b) => b.text.includes('Priya'))?.kind).toBe('untrusted');
    expect(prompt.contextSchema.safeParse({ ...vars, contactName: 'x' }).success).toBe(false);
  });

  it('has a golden set of at least 200 replies covering every category (INB-02)', () => {
    const cases = loadCases('reply.classify');
    expect(cases.length).toBeGreaterThanOrEqual(200);
    expect(new Set(cases.map((c) => c.id)).size).toBe(cases.length);
    const labels = cases.map((c) => {
      expect(prompt.contextSchema.safeParse(c.context).success).toBe(true);
      const expected = ReplyClassifyExpectedSchema.parse(c.expected);
      if (expected.category === 'UNSUBSCRIBE') expect(expected.alsoOk).toEqual([]);
      return expected.category;
    });
    expect(new Set(labels)).toEqual(new Set(REPLY_CATEGORIES));
    // Enough opt-outs that one miss is visible against the 98% limit.
    expect(labels.filter((l) => l === 'UNSUBSCRIBE').length).toBeGreaterThanOrEqual(30);
  });

  it('computes precision and recall per label; no answer counts as a miss', () => {
    expect(
      labelMetrics([
        { expected: 'A', actual: 'A' },
        { expected: 'A', actual: null },
        { expected: 'B', actual: 'A' },
      ]),
    ).toEqual([
      { label: 'A', cases: 2, recall: 0.5, precision: 0.5 },
      { label: 'B', cases: 1, recall: 0, precision: null },
    ]);
  });
});
