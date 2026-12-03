// Public surface of the compliance module (owner of suppressions and unsubscribes). P2.3 adds
// the read-only suppression check used at admission; the suppression list UI, CSV upload and the
// country policy arrive with CMP-01 and CMP-02.
export * from './application/suppression-checker.js';
export * from './domain/index.js';
