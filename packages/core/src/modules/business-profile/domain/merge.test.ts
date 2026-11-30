import { describe, expect, it } from 'vitest';
import { canTransition, isTerminal, stepOf } from './analysis-state.js';
import {
  editedKeys,
  mergeProfileFields,
  type OfferingSnapshot,
  planOfferings,
  type ProfileFields,
} from './merge.js';

const current: ProfileFields = {
  summary: 'Old summary',
  valueProposition: 'Old value',
  industriesServed: ['Retail'],
  targetMarkets: ['SMB'],
  differentiators: ['Fast'],
  proofPoints: [{ text: '10% faster', kind: 'metric', sourceUrl: 'https://a.example/' }],
  toneOfVoice: { description: 'Friendly', traits: ['friendly'] },
};

const incoming: ProfileFields = {
  summary: 'New summary',
  valueProposition: 'New value',
  industriesServed: ['Retail', 'Grocery'],
  targetMarkets: [],
  differentiators: ['Faster'],
  proofPoints: [{ text: '20% faster', kind: 'metric', sourceUrl: 'https://a.example/x' }],
  toneOfVoice: { description: '', traits: [] },
};

describe('re-analysis merge (BIZ-03 AC2)', () => {
  it('keeps every field a user edited', () => {
    const merged = mergeProfileFields(current, ['summary', 'proofPoints', 'toneOfVoice'], incoming);
    expect(merged.fields.summary).toBe('Old summary');
    expect(merged.fields.proofPoints).toEqual(current.proofPoints);
    expect(merged.kept).toEqual(['summary', 'proofPoints', 'toneOfVoice']);
  });

  it('takes new values for fields nobody edited', () => {
    const merged = mergeProfileFields(current, [], incoming);
    expect(merged.fields.summary).toBe('New summary');
    expect(merged.fields.industriesServed).toEqual(['Retail', 'Grocery']);
    expect(merged.changed).toContain('differentiators');
  });

  it('never blanks a field because the new extraction found nothing', () => {
    const merged = mergeProfileFields(current, [], incoming);
    expect(merged.fields.targetMarkets).toEqual(['SMB']);
    expect(merged.fields.toneOfVoice).toEqual(current.toneOfVoice);
  });

  it('detects which fields an edit changed', () => {
    expect(
      editedKeys(current, { summary: 'Old summary', industriesServed: ['Retail', 'Food'] }),
    ).toEqual(['industriesServed']);
  });
});

describe('offering merge', () => {
  const existing: OfferingSnapshot[] = [
    { id: 'ai-1', name: 'Forecast Studio', origin: 'AI', archived: false, sortOrder: 0 },
    { id: 'ai-2', name: 'Old Product', origin: 'AI', archived: false, sortOrder: 1 },
    { id: 'user-1', name: 'Consulting', origin: 'USER', archived: false, sortOrder: 2 },
    { id: 'arch-1', name: 'Retired Thing', origin: 'AI', archived: true, sortOrder: 3 },
  ];
  const offering = (name: string) => ({
    name,
    type: 'PRODUCT' as const,
    description: `${name} description`,
    keyFeatures: [],
    useCases: [],
  });

  it('updates matched AI offerings, appends new ones and archives missing AI ones', () => {
    const plan = planOfferings(existing, [
      offering('forecast studio!'),
      offering('Markdown Optimizer'),
      offering('Consulting'),
      offering('Retired Thing'),
      offering('Markdown optimizer'),
    ]);
    expect(plan.update.map((u) => u.id)).toEqual(['ai-1']);
    expect(plan.create.map((c) => [c.name, c.sortOrder])).toEqual([['Markdown Optimizer', 4]]);
    expect(plan.archive).toEqual(['ai-2']);
  });

  it('never touches user offerings or archived ones', () => {
    const plan = planOfferings(existing, []);
    expect(plan.archive).toEqual(['ai-1', 'ai-2']);
    expect(plan.update).toEqual([]);
  });
});

describe('analysis states', () => {
  it('allows the forward path and failures, nothing out of a terminal state', () => {
    expect(canTransition('QUEUED', 'CRAWLING')).toBe(true);
    expect(canTransition('QUEUED', 'EXTRACTING')).toBe(true); // pasted text
    expect(canTransition('CRAWLING', 'EXTRACTING')).toBe(true);
    expect(canTransition('EXTRACTING', 'COMPLETED')).toBe(true);
    expect(canTransition('CRAWLING', 'FAILED')).toBe(true);
    expect(canTransition('COMPLETED', 'EXTRACTING')).toBe(false);
    expect(canTransition('FAILED', 'CRAWLING')).toBe(false);
    expect(isTerminal('CANCELED')).toBe(true);
  });

  it('maps statuses to the progress steps', () => {
    expect(stepOf('CRAWLING')).toBe('reading');
    expect(stepOf('EXTRACTING')).toBe('understanding');
    expect(stepOf('COMPLETED')).toBe('done');
  });
});
