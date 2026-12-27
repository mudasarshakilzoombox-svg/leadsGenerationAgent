// Pure mailbox logic (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054): limits and ramp-up, the status
// machine, error mapping, DNS record evaluation and consumer domains. No I/O.
export * from './addresses.js';
export * from './dns.js';
export * from './limits.js';
export * from './mail-errors.js';
export * from './oauth.js';
export * from './send-failure.js';
