// Public surface of the verification module (PRD ENR-02, ADR-0050): owner of
// `email_verifications` and of contacts' verification state. Other modules import only from here
// or from the pure ./domain/index.ts.
export * from './application/verification.service.js';
export * from './application/email-status.writer.js';
export * from './application/verification.erasure.js';
export * from './application/verification.runner.js';
export * from './application/verification.reconcilers.js';
export * from './infrastructure/verification-jobs.js';
export * from './domain/index.js';
