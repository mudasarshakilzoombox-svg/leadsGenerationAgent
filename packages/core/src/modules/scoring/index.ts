// Public surface of the scoring module (PRD SCO-01 to SCO-04, ADR-0052): scores, tiers, overrides
// and rescoring of leads; owner (with prospecting) of `leads`, and of `lead_scores` and
// `lead_activities`. Lead lists stay in prospecting (ADR-0049). Other modules import only from
// here or from the pure ./domain/index.ts.
export * from './application/lead-score-cards.js';
export * from './application/lead-scoring.service.js';
export * from './application/lead-stage.writer.js';
export * from './application/scoring.runner.js';
export * from './application/scoring.triggers.js';
export * from './application/scoring.reconciler.js';
export * from './infrastructure/scoring-jobs.js';
export * from './domain/index.js';
