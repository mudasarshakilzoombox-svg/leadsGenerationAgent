// Public surface of the admin module (PRD SA-01 to SA-06; ADR-0062, ADR-0071). Owner of
// `kill_switches` and `support_sessions`. Super Admin tools: the workspace directory, support
// access, system health, kill switches (the read side is `platform/kill-switches`), account standing
// changes with their effects, and the daily standing auto-flag.
export * from './application/kill-switch-admin.js';
export * from './application/standing-admin.js';
export * from './application/support-access.js';
export * from './application/system-health.js';
export * from './application/workspace-directory.js';
export * from './application/workspace-standing-flag.reconciler.js';
export * from './domain/index.js';
