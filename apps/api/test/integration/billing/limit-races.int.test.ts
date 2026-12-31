// PRD §8.3 (P5.3, ADR-0070): several requests for the last place at the same moment. Exactly one
// wins and the others are told which limit it was. Another workspace is never affected.
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let owner: TestUser;
let ws: string;
const tag = randomBytes(3).toString('hex');
const key = () => ({ 'Idempotency-Key': `race-${randomBytes(8).toString('hex')}` });
const path = (p: string, id = ws) => `/workspaces/${id}${p}`;

beforeAll(async () => {
  h = await Harness.create({ INTEGRATIONS_MODE: 'fake' });
  owner = await h.verifiedUser('race-owner');
  // Trial: 2 seats (the Owner has one), 1 business, 1 mailbox.
  ws = await h.createWorkspace(owner.client, 'Race Co');
});

afterAll(async () => {
  await h?.close();
});

const requests = {
  seats: (i: number, id: string, user: TestUser) =>
    user.client.post(
      path('/invitations', id),
      { email: h.email(`race-${id.slice(-4)}-${i}`), roleKey: 'MEMBER' },
      key(),
    ),
  businessProfiles: (i: number, id: string, user: TestUser) =>
    user.client.post(
      path('/business-profiles', id),
      {
        name: `B${i}`,
        websiteUrl: `https://race-${tag}-${id.slice(-4)}-${i}.example.com`,
        analyze: false,
      },
      key(),
    ),
  mailboxes: (i: number, id: string, user: TestUser) => {
    const address = `race${i}-${id.slice(-4)}@healthy-${tag}.example.com`;
    return user.client.post(path('/mailboxes', id), {
      preset: 'generic',
      emailAddress: address,
      displayName: 'Race',
      smtp: { host: 'smtp.mailhost-test.com', port: 587, security: 'STARTTLS' },
      imap: { host: 'imap.mailhost-test.com', port: 993, security: 'TLS' },
      username: address,
      password: `fake_ok_${randomBytes(8).toString('hex')}`,
    });
  },
};
const LIMIT = { seats: 2, businessProfiles: 1, mailboxes: 1 };

describe('the last place', () => {
  it.each(['seats', 'businessProfiles', 'mailboxes'] as const)(
    '%s: one of four requests gets it',
    async (kind) => {
      const results = await Promise.all([0, 1, 2, 3].map((i) => requests[kind](i, ws, owner)));
      const refused = results.filter((r) => r.status === 402);
      expect(
        results.map((r) => r.status).sort(),
        JSON.stringify(results.map((r) => r.body as unknown)),
      ).toEqual([201, 402, 402, 402]);
      for (const r of refused) {
        expect(r.body).toMatchObject({
          code: 'QUOTA_EXCEEDED',
          limit: { key: kind, used: LIMIT[kind], limit: LIMIT[kind] },
        });
      }
    },
  );

  it('a full workspace does not use up the places of another', async () => {
    const other = await h.verifiedUser('race-other');
    const otherWs = await h.createWorkspace(other.client, 'Other Race Co');
    for (const kind of ['seats', 'businessProfiles', 'mailboxes'] as const) {
      expect((await requests[kind](9, otherWs, other)).status, kind).toBe(201);
      expect((await requests[kind](8, otherWs, owner)).status, kind).toBe(404);
    }
  });
});
