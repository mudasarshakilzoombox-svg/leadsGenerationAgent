// Public surface of the email-engine module (owner of `messages`, `conversations` and
// `message_events`; ADR-0060): SendPolicy, the MIME builder and the OutboundSender, the only path
// to a mailbox send (AGENTS.md rule 11), with the OutboundSource port its sources implement; and
// inbox sync (ADR-0063): reading, typing, thread matching and the InboundEffects port.
export * from './application/bounce-processor.js';
export * from './application/email-events.opt-out.js';
export * from './application/inbound/fake-inbound.injector.js';
export * from './application/inbound/inbound-effects.js';
export * from './application/inbound/inbound-processor.js';
export * from './application/inbound/inbox-reconcilers.js';
export * from './application/inbound/inbox-sync.service.js';
export * from './application/mime-builder.js';
export * from './application/outbound-source.js';
export * from './application/outbound-sender.js';
export * from './application/reply-events.js';
export * from './application/send-reconcilers.js';
export * from './infrastructure/fake-inbound.js';
export * from './infrastructure/inbox-jobs.js';
export * from './infrastructure/inbound-parser.js';
export * from './domain/index.js';
