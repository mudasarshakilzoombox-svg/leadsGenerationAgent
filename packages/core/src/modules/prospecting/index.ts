// Public surface of the prospecting module (owner of discovery runs, companies, contacts, leads,
// data sources and field provenance). P2.1 added the provenance recorder; P2.3 adds discovery
// (ADR-0047). Imports, enrichment and records editing arrive later in Phase 2.
export * from './application/data-source-recorder.js';
export * from './application/discovery-mapper.js';
export * from './application/discovery.queries.js';
export * from './application/discovery.service.js';
export * from './application/discovery.runner.js';
export * from './application/discovery.reconciler.js';
export * from './application/contact-admission.js';
export * from './application/import-mapper.js';
export * from './application/import.queries.js';
export * from './application/import.service.js';
export * from './application/import.runner.js';
export * from './application/import.reconcilers.js';
export * from './infrastructure/discovery-jobs.js';
export * from './infrastructure/import-jobs.js';
export * from './domain/index.js';
