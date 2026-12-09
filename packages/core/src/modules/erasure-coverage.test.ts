import { describe, expect, it } from 'vitest';
import type { AuditService } from './audit/index.js';
import { CampaignsErasure } from './campaigns/application/campaigns.erasure.js';
import { ProspectingErasure } from './prospecting/application/prospecting.erasure.js';
import { VerificationErasure } from './verification/application/verification.erasure.js';
import { ComplianceErasure } from './compliance/application/compliance.erasure.js';
import { ERASURE_COVERAGE } from './compliance/application/erasure-coverage.js';
import type { ErasureParticipant } from './compliance/application/erasure.js';
import { OutreachHistoryErasure } from './compliance/application/outreach-history.erasure.js';
import type { SuppressionWriter } from './compliance/application/suppression-writer.js';

// Next to modules.ts (the composition root) because it reads several modules' participants.
// The same participants modules.ts registers (ADR-0059).
const participants: ErasureParticipant[] = [
  new OutreachHistoryErasure(),
  new ComplianceErasure({} as SuppressionWriter),
  new CampaignsErasure({} as AuditService),
  new VerificationErasure(),
  new ProspectingErasure(),
];

describe('erasure coverage', () => {
  const handled = new Set(participants.flatMap((p) => p.models));

  it('has a participant for every erased, cascaded and redacted table', () => {
    const missing = Object.entries(ERASURE_COVERAGE)
      .filter(([, t]) => t === 'erased' || t === 'cascade' || t === 'redacted')
      .map(([model]) => model)
      .filter((model) => !handled.has(model as never));
    expect(missing).toEqual([]);
  });

  it('lists only tables the coverage map says an erasure touches', () => {
    const untouched = [...handled].filter(
      (model) => ERASURE_COVERAGE[model] === 'none' || ERASURE_COVERAGE[model] === 'retention',
    );
    expect(untouched).toEqual([]);
  });

  it('runs the redaction first and the contact delete last', () => {
    const order = [...participants].sort((a, b) => a.order - b.order).map((p) => p.key);
    expect(order).toEqual([
      'outreach-history',
      'compliance',
      'campaigns',
      'verification',
      'prospecting',
    ]);
    expect(new Set(participants.map((p) => p.order)).size).toBe(participants.length);
  });
});
