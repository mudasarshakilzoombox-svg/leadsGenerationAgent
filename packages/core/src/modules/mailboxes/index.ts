// Public surface of the mailboxes module (PRD MBX-02, MBX-04 to MBX-06, ADR-0053): SMTP/IMAP
// mailboxes, sending-domain DNS checks, limits and ramp-up, health and auto-pause. Owner of
// `inbox_connections` and `sending_domains`; credentials stay in integrations
// (`MailboxCredentials`). Other modules import only from here or from the pure ./domain/index.ts.
export * from './application/domain-dns-checker.js';
export * from './application/mailbox-health.service.js';
export * from './application/mailbox-mapper.js';
export * from './application/mailbox-reconcilers.js';
export * from './application/mailbox-status.js';
export * from './application/mailboxes.service.js';
export * from './application/sending-domains.service.js';
export * from './infrastructure/fake-mailbox.provider.js';
export * from './infrastructure/mail-dns-resolver.js';
export * from './infrastructure/mailbox-jobs.js';
export * from './infrastructure/mailbox-provider.js';
export * from './infrastructure/smtp-imap.provider.js';
export * from './domain/index.js';
