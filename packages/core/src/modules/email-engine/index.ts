// Public surface of the email-engine module (owner of outbound `messages`, `conversations` and
// `message_events`; ADR-0060): SendPolicy, the MIME builder and the OutboundSender, the only path
// to a mailbox send (AGENTS.md rule 11), with the OutboundSource port its sources implement.
export * from './application/bounce-processor.js';
export * from './application/email-events.opt-out.js';
export * from './application/mime-builder.js';
export * from './application/outbound-source.js';
export * from './application/outbound-sender.js';
export * from './application/send-reconcilers.js';
export * from './domain/index.js';
