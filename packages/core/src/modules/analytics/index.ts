// Public surface of the analytics module (owner of `campaign_daily_stats`, `mailbox_daily_stats`
// and `analytics_rollup_state`; ADR-0025, ADR-0068): the rollups and the figures read through
// them. It depends on no other module, so the writers of events may use it. The reports built on
// top are in the insights module.
export * from './application/analytics-invalidation.js';
export * from './application/analytics-rollup.service.js';
export * from './application/event-stats.js';
export * from './domain/index.js';
