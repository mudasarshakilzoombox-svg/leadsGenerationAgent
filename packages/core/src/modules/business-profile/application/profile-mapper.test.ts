import { describe, expect, it } from 'vitest';
import { fieldsOf, parseStoredExtraction, type ProfileRow } from './profile-mapper.js';

const row = (over: Partial<ProfileRow>): ProfileRow => ({
  id: 'p',
  name: 'Acme',
  websiteUrl: 'https://acme.example/',
  domain: 'acme.example',
  status: 'READY',
  summary: null,
  valueProposition: null,
  industriesServed: [],
  targetMarkets: [],
  differentiators: [],
  proofPoints: [],
  brandVoice: {},
  editedFields: [],
  lastAnalyzedAt: null,
  archivedAt: null,
  rowVersion: 1,
  ...over,
});

describe('profile JSON columns written by older versions', () => {
  it('normalises proof points without a kind and drops malformed ones', () => {
    const fields = fieldsOf(
      row({
        proofPoints: [
          { text: '42% faster', sourceUrl: 'https://acme.example/customers' },
          { text: 'Bad link', kind: 'award', sourceUrl: 'javascript:alert(1)' },
          { nope: true },
          'string',
        ],
      }),
    );
    expect(fields.proofPoints).toEqual([
      { text: '42% faster', kind: 'other', sourceUrl: 'https://acme.example/customers' },
      { text: 'Bad link', kind: 'award', sourceUrl: null },
    ]);
  });

  it('reads a tone stored as a plain string', () => {
    expect(fieldsOf(row({ brandVoice: { tone: 'friendly' } })).toneOfVoice).toEqual({
      description: 'friendly',
      traits: [],
    });
    expect(fieldsOf(row({ brandVoice: null })).toneOfVoice).toBeNull();
  });

  it('ignores stored extractions in an older shape', () => {
    expect(parseStoredExtraction({ schemaVersion: 1, offerings: 1 })).toBeNull();
    expect(parseStoredExtraction(null)).toBeNull();
    const current = {
      output: { summary: 's', offerings: [] },
      unverified: { offerings: [], proofPoints: [] },
    };
    expect(parseStoredExtraction(current)).toBe(current);
  });
});
