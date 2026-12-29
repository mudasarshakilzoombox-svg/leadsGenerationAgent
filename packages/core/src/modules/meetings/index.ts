// Public surface of the meetings module (owner of `meetings`; PRD MTG-02, ADR-0067): meetings
// logged by hand. It uses campaigns (stop the sequences), scoring (lead stage), email-engine (the
// report event) and inbox (the task); none of them import it.
export * from './application/meeting.queries.js';
export * from './application/meetings.service.js';
export * from './domain/index.js';
