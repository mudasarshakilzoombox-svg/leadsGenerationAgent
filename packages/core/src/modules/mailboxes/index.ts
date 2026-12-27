// Public surface of the mailboxes module (PRD MBX-01 to MBX-06, ADR-0053, ADR-0054): SMTP/IMAP,
// Microsoft Graph and Gmail mailboxes, OAuth consent and token refresh, sending-domain DNS
// checks, limits and ramp-up, health and auto-pause. Owner of
// `inbox_connections` and `sending_domains`; credentials stay in integrations
// (`MailboxCredentials`). Other modules import only from here or from the pure ./domain/index.ts.
export * from './application/domain-dns-checker.js';
export * from './application/mailbox-health.service.js';
export * from './application/mailbox-mapper.js';
export * from './application/mailbox-oauth.service.js';
export * from './application/mailbox-ownership.js';
export * from './application/mailbox-reader.js';
export * from './application/mailbox-tokens.js';
export * from './application/mailbox-reconcilers.js';
export * from './application/mailbox-send-slots.js';
export * from './application/mailbox-status.js';
export * from './application/mailboxes.service.js';
export * from './application/sending-domains.service.js';
export * from './infrastructure/fake-inbox-store.js';
export * from './infrastructure/fake-mailbox.provider.js';
export * from './infrastructure/fake-sent-store.js';
export * from './infrastructure/mail-dns-resolver.js';
export * from './infrastructure/mailbox-jobs.js';
export * from './infrastructure/mailbox-oauth-settings.js';
export * from './infrastructure/mailbox-provider.js';
export * from './infrastructure/oauth-mailbox.client.js';
export * from './infrastructure/smtp-imap.provider.js';
export * from './domain/index.js';
