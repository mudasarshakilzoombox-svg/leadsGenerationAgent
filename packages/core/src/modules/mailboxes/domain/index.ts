// Pure mailbox logic (PRD MBX-02, MBX-04 to MBX-06, ADR-0053): limits and ramp-up, the status
// machine, error mapping, DNS record evaluation and consumer domains. No I/O.
export * from './addresses.js';
export * from './dns.js';
export * from './limits.js';
export * from './mail-errors.js';
