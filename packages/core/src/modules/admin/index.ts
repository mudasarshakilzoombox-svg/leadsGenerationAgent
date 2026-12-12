// Public surface of the admin module (PRD SA-02, SA-03; ADR-0062). Owner of `kill_switches`.
// Super Admin tools: kill switches (the read side is `platform/kill-switches`), account standing
// changes with their effects, and the daily standing auto-flag.
export * from './application/kill-switch-admin.js';
export * from './application/standing-admin.js';
export * from './application/workspace-standing-flag.reconciler.js';
export * from './domain/index.js';
