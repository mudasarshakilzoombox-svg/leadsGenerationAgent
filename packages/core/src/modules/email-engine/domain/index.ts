// Pure email-engine logic (07 §4, ADR-0023, ADR-0060): SendPolicy, provider result mapping, the
// stuck-send decision and the deterministic Message-ID; inbound typing, out-of-office dates, DSN
// fields and thread matching (07 §7, ADR-0063). No I/O.
export * from './bounce.js';
export * from './inbound.js';
export * from './message-id.js';
export * from './send-policy.js';
export * from './send-result.js';
export * from './stuck-send.js';
