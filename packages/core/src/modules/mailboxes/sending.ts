// The mailbox send entry (AGENTS.md rule 11, ADR-0060). Not re-exported from the module index:
// dependency-cruiser lets only the email-engine's OutboundSender (and the module wiring) import
// it, so no code path reaches a mailbox send without SendPolicy.
export * from './application/mailbox-sender.js';
