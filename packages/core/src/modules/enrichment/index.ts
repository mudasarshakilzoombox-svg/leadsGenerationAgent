// Public surface of the enrichment module (PRD ENR-01, ENR-03, ENR-04 basic; ADR-0050): owner
// of `research_facts` and of contact and company enrichment. Other modules import only from
// here or from the pure ./domain/index.ts.
export * from './application/enrichment.service.js';
export * from './application/auto-research.js';
export * from './application/enrichment.runner.js';
export * from './application/enrichment.reconcilers.js';
export * from './infrastructure/enrichment-jobs.js';
export * from './infrastructure/research-eval-cases.js';
export * from './domain/index.js';
