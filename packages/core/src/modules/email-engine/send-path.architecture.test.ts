import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// AGENTS.md rule 11 / ADR-0060: no code path may reach a mailbox send except through the
// OutboundSender, which runs SendPolicy first. dependency-cruiser restricts who imports the
// mailbox sender; this test also catches a direct call on the adapters.

const repo = path.resolve(import.meta.dirname, '../../../../..');
const roots = ['packages/core/src', 'apps/api/src', 'apps/worker/src'].map((r) =>
  path.join(repo, r),
);

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      if (entry !== 'generated' && entry !== 'node_modules') yield* sources(full);
    } else if (/\.ts$/.test(entry) && !/\.test\.ts$/.test(entry)) yield full;
  }
}

const rel = (file: string) => path.relative(repo, file).replaceAll('\\', '/');

function offenders(pattern: RegExp, allowed: readonly string[]): string[] {
  const out: string[] = [];
  for (const root of roots) {
    for (const file of sources(root)) {
      if (allowed.includes(rel(file))) continue;
      if (pattern.test(readFileSync(file, 'utf8'))) out.push(rel(file));
    }
  }
  return out;
}

describe('the send path (AGENTS.md rule 11)', () => {
  it('calls the mailbox adapters’ send methods only inside the mailbox sender', () => {
    expect(
      offenders(/\.(sendRaw|sendMime)\s*\(/, [
        'packages/core/src/modules/mailboxes/application/mailbox-sender.ts',
        // The OAuth client is the sender's transport (ProviderCaller, one attempt).
        'packages/core/src/modules/mailboxes/infrastructure/oauth-mailbox.client.ts',
      ]),
    ).toEqual([]);
  });

  it('uses the MailboxSender only in the OutboundSender (and the Nest wiring)', () => {
    expect(
      offenders(/\bMailboxSender\b/, [
        'packages/core/src/modules/mailboxes/application/mailbox-sender.ts',
        'packages/core/src/modules/mailboxes/sending.ts',
        'packages/core/src/modules/email-engine/application/outbound-sender.ts',
        'packages/core/src/modules/modules.ts',
      ]),
    ).toEqual([]);
  });

  it('never sends outreach through nodemailer outside the SMTP adapter', () => {
    expect(
      offenders(/\.sendMail\s*\(/, [
        'packages/core/src/modules/mailboxes/infrastructure/smtp-imap.provider.ts',
        // System (transactional) email to users, never to contacts (ADR-0008).
        'packages/core/src/modules/notifications/system-mailer.ts',
      ]),
    ).toEqual([]);
  });
});
