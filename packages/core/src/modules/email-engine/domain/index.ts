// Pure email-engine logic (07 §4, ADR-0023, ADR-0060): SendPolicy, provider result mapping, the
// stuck-send decision and the deterministic Message-ID. No I/O.
export * from './bounce.js';
export * from './message-id.js';
export * from './send-policy.js';
export * from './send-result.js';
export * from './stuck-send.js';
