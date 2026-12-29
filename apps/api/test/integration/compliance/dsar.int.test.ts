/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest bodies are untyped JSON; each assertion checks their shape. */
// PRD CMP-04 (ADR-0059): data subject requests. Logging (AC1), the access export, the erasure
// (every table about the person, then a scan of every text column for the address) and the
// objection (AC2), the 30-day due date and status (AC3), the erasure journal, transitions,
// If-Match, re-auth, the export rate limit, roles and cross-tenant 404s on every route.
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DsarDetailSchema, DsarExportSchema, DsarListSchema } from '@lga/contracts';
import { ErasureJournal, suppressionEmailHash } from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Harness, type TestUser } from '../auth/harness.js';

let h: Harness;
let storage: string;
let owner: TestUser;
let admin: TestUser;
let member: TestUser;
let reader: TestUser;
let outsider: TestUser;
let ws: string;
let otherWs: string;
let profileId: string;
let icpId: string;
let companyId: string;
let inboxId: string;

const DAY = 86_400_000;
const at = (p = '', workspace = ws) => `/workspaces/${workspace}${p}`;
const idem = () => ({ 'Idempotency-Key': `dsar-${randomBytes(8).toString('hex')}` });
const ifMatch = (etag: string) => ({ 'If-Match': etag });
const audits = (action: string) =>
  h.prisma.auditLog.findMany({ where: { workspaceId: ws, action }, orderBy: { createdAt: 'asc' } });

async function logRequest(
  type: 'ACCESS' | 'ERASURE' | 'OBJECTION',
  email: string,
  extra: Record<string, unknown> = {},
) {
  const res = await owner.client.post(at('/dsar-requests'), { type, email, ...extra }, idem());
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { detail: DsarDetailSchema.parse(res.body), etag: res.headers.etag as string };
}

/** Logs a request and confirms the requester's identity: ready for its action. */
async function readyRequest(type: 'ACCESS' | 'ERASURE' | 'OBJECTION', email: string) {
  const { detail, etag } = await logRequest(type, email);
  const res = await admin.client.post(
    at(`/dsar-requests/${detail.id}/confirm-identity`),
    { confirmed: true },
    ifMatch(etag),
  );
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(res.body.status).toBe('IN_PROGRESS');
  return { id: detail.id, etag: res.headers.etag as string };
}

async function complete(id: string, etag: string, user = owner) {
  return user.client.post(at(`/dsar-requests/${id}/complete`), {}, { ...ifMatch(etag), ...idem() });
}

/** One person across every table that can hold their data (and a few rows that must stay). */
async function seedPerson(local: string, name: string) {
  const p = h.prisma;
  const email = `${local}@acme-dsar.example`;
  const contact = await p.contact.create({
    data: {
      workspaceId: ws,
      companyId,
      firstName: name,
      lastName: 'Quintessa',
      fullName: `${name} Quintessa`,
      title: 'Head of Ops',
      email,
      emailNormalized: email,
      emailStatus: 'VALID',
      country: 'US',
      linkedinUrl: `https://www.linkedin.com/in/${local}-quintessa`,
      lawfulBasis: 'LEGITIMATE_INTEREST',
      source: 'DISCOVERY',
    },
  });
  // An older copy of the person, soft-deleted (records restore window).
  const deleted = await p.contact.create({
    data: {
      workspaceId: ws,
      fullName: `${name} Quintessa`,
      email,
      emailNormalized: email,
      lawfulBasis: 'LEGITIMATE_INTEREST',
      source: 'IMPORT',
      deletedAt: new Date(Date.now() - DAY),
    },
  });
  const source = await p.dataSource.create({
    data: {
      workspaceId: ws,
      type: 'PROVIDER_API',
      provider: 'hunter',
      lawfulBasis: 'LEGITIMATE_INTEREST',
      retrievedAt: new Date(),
    },
  });
  await p.fieldProvenance.create({
    data: {
      workspaceId: ws,
      contactId: contact.id,
      dataSourceId: source.id,
      field: 'email',
      observedAt: new Date(),
    },
  });
  const lead = await p.lead.create({
    data: { workspaceId: ws, contactId: contact.id, icpId, tier: 'A', score: 84 },
  });
  await p.leadScore.create({
    data: {
      workspaceId: ws,
      leadId: lead.id,
      score: 84,
      tier: 'A',
      breakdown: { reasons: [`${name} Quintessa is a Head of Ops`] },
      scoringVersion: 'v1',
      icpVersion: 1,
    },
  });
  const list = await p.leadList.create({ data: { workspaceId: ws, name: `List ${local}` } });
  await p.leadListMember.create({
    data: { workspaceId: ws, leadListId: list.id, leadId: lead.id },
  });
  const verification = (contactId: string | null) => ({
    workspaceId: ws,
    contactId,
    emailNormalized: email,
    provider: 'millionverifier',
    result: 'VALID' as const,
    checkedAt: new Date(),
    expiresAt: new Date(Date.now() + 60 * DAY),
  });
  await p.emailVerification.create({ data: verification(contact.id) });
  await p.emailVerification.create({ data: verification(null) });

  const campaign = await p.campaign.create({
    data: {
      workspaceId: ws,
      businessProfileId: profileId,
      icpId,
      name: `Campaign ${local}`,
      status: 'PENDING_APPROVAL',
    },
  });
  const step = await p.campaignStep.create({
    data: { workspaceId: ws, campaignId: campaign.id, stepOrder: 1, intent: 'INTRO' },
  });
  const conversation = await p.conversation.create({
    data: {
      workspaceId: ws,
      inboxConnectionId: inboxId,
      contactId: contact.id,
      subject: `Hello ${name} Quintessa`,
      lastMessageAt: new Date(),
    },
  });
  const recipient = await p.campaignRecipient.create({
    data: {
      workspaceId: ws,
      campaignId: campaign.id,
      leadId: lead.id,
      contactId: contact.id,
      inboxConnectionId: inboxId,
      conversationId: conversation.id,
      status: 'ACTIVE',
    },
  });
  const run = await p.aiRun.create({
    data: {
      workspaceId: ws,
      taskKey: 'draft.generate',
      promptVersion: 1,
      provider: 'fake',
      model: 'fake-model',
      status: 'SUCCESS',
      requestPayload: { contact: { email, name: `${name} Quintessa` } },
      responsePayload: { body: `Hi ${name}, ...` },
    },
  });
  const draft = await p.messageDraft.create({
    data: {
      workspaceId: ws,
      recipientId: recipient.id,
      stepId: step.id,
      subject: `For ${name} Quintessa`,
      bodyText: `Hi ${name}, write to ${email}`,
      status: 'NEEDS_REVIEW',
      aiRunId: run.id,
    },
  });
  await p.aiRun.update({
    where: { id: run.id },
    data: { entityType: 'message_draft', entityId: draft.id },
  });
  const out = await p.message.create({
    data: {
      workspaceId: ws,
      conversationId: conversation.id,
      inboxConnectionId: inboxId,
      recipientId: recipient.id,
      contactId: contact.id,
      stepId: step.id,
      direction: 'OUTBOUND',
      status: 'SENT',
      rfcMessageId: `<out-${local}-${ws}@t>`,
      fromEmail: 'sender@acme-sender.example',
      toEmails: [email],
      subject: `Hello ${name} Quintessa`,
      bodyText: `Hi ${name}, a note for ${email}`,
      bodyHtmlSanitized: `<p>Hi ${name}</p>`,
      sentAt: new Date(),
    },
  });
  const reply = await p.message.create({
    data: {
      workspaceId: ws,
      conversationId: conversation.id,
      inboxConnectionId: inboxId,
      direction: 'INBOUND',
      status: 'RECEIVED',
      rfcMessageId: `<in-${local}-${ws}@t>`,
      fromEmail: email,
      toEmails: ['sender@acme-sender.example'],
      ccEmails: [email],
      subject: `Re: Hello ${name} Quintessa`,
      bodyText: `Regards, ${name} Quintessa`,
      snippet: `Regards, ${name}`,
      receivedAt: new Date(),
    },
  });
  await p.replyClassification.create({
    data: {
      workspaceId: ws,
      messageId: reply.id,
      category: 'INTERESTED',
      confidence: '0.900',
      sentiment: 'POSITIVE',
      summary: `${name} Quintessa is interested`,
      extracted: { phone: '+1 555 0100', name: `${name} Quintessa` },
      actions: [
        {
          type: 'LEAD_STAGE',
          to: 'INTERESTED',
          leads: [{ id: lead.id, from: 'CONTACTED' }],
          at: new Date().toISOString(),
          by: 'SYSTEM',
          undoneAt: null,
        },
      ],
    },
  });
  // An answer written in the inbox and a suggested one (P4.2, ADR-0066).
  await p.conversationReply.create({
    data: {
      workspaceId: ws,
      conversationId: conversation.id,
      answeredMessageId: reply.id,
      bodyText: `Hi ${name} Quintessa`,
      idempotencyKey: `dsar-${local}-${ws}`,
    },
  });
  await p.replySuggestion.create({
    data: {
      workspaceId: ws,
      messageId: reply.id,
      version: 1,
      status: 'READY',
      bodyText: `Dear ${name} Quintessa`,
      instructions: `Mention ${name}`,
    },
  });
  await p.messageEvent.createMany({
    data: [
      {
        workspaceId: ws,
        campaignId: campaign.id,
        recipientId: recipient.id,
        contactId: contact.id,
        messageId: out.id,
        stepId: step.id,
        inboxConnectionId: inboxId,
        type: 'SENT',
        dedupeKey: `sent-${local}-${ws}`,
        occurredAt: new Date(),
        metadata: { to: email },
      },
    ],
  });
  await p.meeting.create({
    data: {
      workspaceId: ws,
      contactId: contact.id,
      leadId: lead.id,
      campaignId: campaign.id,
      source: 'MANUAL',
      startsAt: new Date(Date.now() + DAY),
      endsAt: new Date(Date.now() + DAY + 1_800_000),
      notes: `Call ${name} Quintessa`,
      meetingUrl: `https://meet.example/${local}`,
    },
  });
  await p.unsubscribe.create({
    data: {
      workspaceId: ws,
      contactId: contact.id,
      messageId: out.id,
      method: 'LINK',
      emailHash: suppressionEmailHash(email, h.env.EMAIL_HASH_PEPPER),
    },
  });
  await p.suppression.create({
    data: {
      workspaceId: ws,
      emailHash: suppressionEmailHash(email, h.env.EMAIL_HASH_PEPPER),
      emailNormalized: email,
      reason: 'INVALID_ADDRESS',
      note: `Bounced for ${name}`,
      sourceType: 'verification',
    },
  });
  return {
    email,
    contactId: contact.id,
    deletedContactId: deleted.id,
    leadId: lead.id,
    campaignId: campaign.id,
    recipientId: recipient.id,
    runId: run.id,
    messageIds: [out.id, reply.id],
  };
}

/** Every text, jsonb and text[] column of every tenant table in the workspace, searched. */
async function findInWorkspace(needle: string): Promise<string[]> {
  const columns = await h.prisma.$queryRaw<{ table_name: string; column_name: string }[]>`
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    WHERE c.table_schema = current_schema()
      AND (c.data_type IN ('text', 'character varying', 'json', 'jsonb')
           OR (c.data_type = 'ARRAY' AND c.udt_name IN ('_text', '_varchar')))
      AND EXISTS (
        SELECT 1 FROM information_schema.columns w
        WHERE w.table_schema = c.table_schema AND w.table_name = c.table_name
          AND w.column_name = 'workspace_id')
    ORDER BY 1, 2`;
  expect(columns.length).toBeGreaterThan(50);
  const hits: string[] = [];
  for (const { table_name: table, column_name: column } of columns) {
    const [row] = await h.prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT count(*)::int AS n FROM "${table}" WHERE workspace_id = $1::uuid AND lower("${column}"::text) LIKE $2`,
      ws,
      `%${needle.toLowerCase()}%`,
    );
    if (row && row.n > 0) hits.push(`${table}.${column}`);
  }
  return hits;
}

beforeAll(async () => {
  storage = await mkdtemp(path.join(tmpdir(), 'lga-api-dsar-'));
  h = await Harness.create({ FILE_STORAGE_DIR: storage });
  owner = await h.verifiedUser('dsar-owner');
  ws = await h.createWorkspace(owner.client, 'Data Requests Co');
  await h.allowSeats(ws, 10);
  admin = await h.addMember(owner.client, ws, 'ADMIN', 'dsar-admin');
  member = await h.addMember(owner.client, ws, 'MEMBER', 'dsar-member');
  reader = await h.addMember(owner.client, ws, 'READ_ONLY', 'dsar-reader');
  outsider = await h.verifiedUser('dsar-outsider');
  otherWs = await h.createWorkspace(outsider.client, 'Other Co');

  const p = h.prisma;
  profileId = (
    await p.businessProfile.create({
      data: {
        workspaceId: ws,
        name: 'DSAR Profile',
        websiteUrl: 'https://dsar.example',
        domain: `dsar-${ws.slice(-6)}.example`,
        status: 'READY',
      },
    })
  ).id;
  icpId = (
    await p.icp.create({
      data: { workspaceId: ws, businessProfileId: profileId, name: 'DSAR ICP', status: 'ACTIVE' },
    })
  ).id;
  companyId = (
    await p.company.create({ data: { workspaceId: ws, name: 'Acme', domain: 'acme-dsar.example' } })
  ).id;
  inboxId = (
    await p.inboxConnection.create({
      data: {
        workspaceId: ws,
        ownerUserId: owner.id,
        provider: 'SMTP_IMAP',
        status: 'CONNECTED',
        emailAddress: 'sender@acme-sender.example',
        emailNormalized: 'sender@acme-sender.example',
        dailyLimit: 30,
      },
    })
  ).id;
});

afterAll(async () => {
  await h?.close();
  if (storage) await rm(storage, { recursive: true, force: true });
});

describe('logging a request (CMP-04 AC1, AC3)', () => {
  it('creates a request with a 30-day due date, encrypted address and an audit row without it', async () => {
    const receivedAt = new Date(Date.now() - 3 * DAY).toISOString();
    const res = await admin.client.post(
      at('/dsar-requests'),
      { type: 'ACCESS', email: '  Log.Me@Example.COM ', receivedAt, notes: 'By email' },
      idem(),
    );
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.headers.location).toContain(`/dsar-requests/${res.body.id}`);
    expect(res.headers.etag).toBeTruthy();
    const detail = DsarDetailSchema.parse(res.body);
    expect(detail).toMatchObject({
      type: 'ACCESS',
      status: 'RECEIVED',
      email: 'log.me@example.com',
      notes: 'By email',
      createdBy: { id: admin.id },
      receivedAt,
    });
    expect(new Date(detail.dueAt).getTime() - new Date(receivedAt).getTime()).toBe(30 * DAY);
    expect(detail.preview).toMatchObject({ contacts: 0, suppressed: null });

    const row = await h.prisma.dsarRequest.findUniqueOrThrow({ where: { id: detail.id } });
    expect(Buffer.from(row.requesterEmailHash)).toEqual(
      Buffer.from(suppressionEmailHash('log.me@example.com', h.env.EMAIL_HASH_PEPPER)),
    );
    expect(Buffer.from(row.requesterEmailEncrypted!).toString('utf8')).not.toContain('log.me');
    const received = await audits('dsar.received');
    expect(received.at(-1)?.metadata).toEqual({ type: 'ACCESS', backdated: true });
    expect(JSON.stringify(received)).not.toContain('log.me');
  });

  it('refuses a second open request of the same type for the address (409)', async () => {
    const again = await owner.client.post(
      at('/dsar-requests'),
      { type: 'ACCESS', email: 'log.me@example.com' },
      idem(),
    );
    expect(again.status).toBe(409);
    expect(again.body.reason).toBe('DSAR_ALREADY_OPEN');
    // Another type for the same address is fine.
    await logRequest('OBJECTION', 'log.me@example.com');
  });

  it('validates the type, the address and the received date', async () => {
    for (const body of [
      { type: 'RECTIFICATION', email: 'a@b.example' },
      { type: 'ACCESS', email: 'not-an-email' },
      { type: 'ACCESS', email: 'a@b.example', extra: true },
      { type: 'ACCESS', email: 'a@b.example', notes: 'x'.repeat(2001) },
    ]) {
      const res = await owner.client.post(at('/dsar-requests'), body, idem());
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    for (const receivedAt of [
      new Date(Date.now() - 31 * DAY).toISOString(),
      new Date(Date.now() + DAY).toISOString(),
    ]) {
      const res = await owner.client.post(
        at('/dsar-requests'),
        { type: 'ACCESS', email: 'range@b.example', receivedAt },
        idem(),
      );
      expect(res.status).toBe(400);
      expect(res.body.reason).toBe('DSAR_RECEIVED_AT_RANGE');
    }
    expect(
      (await owner.client.post(at('/dsar-requests'), { type: 'ACCESS', email: 'a@b.example' }))
        .status,
    ).toBe(400);
  });

  it('lists open requests by due date, and closed ones by view', async () => {
    const res = await reader.client.get(at('/dsar-requests'));
    expect(res.status).toBe(403);
    const open = DsarListSchema.parse((await admin.client.get(at('/dsar-requests'))).body);
    expect(open.data.length).toBeGreaterThanOrEqual(2);
    const due = open.data.map((r) => r.dueAt);
    expect([...due].sort()).toEqual(due);
    expect(
      open.data.every((r) => ['RECEIVED', 'VERIFYING', 'IN_PROGRESS'].includes(r.status)),
    ).toBe(true);
    const objections = DsarListSchema.parse(
      (await admin.client.get(at('/dsar-requests?type=OBJECTION'))).body,
    );
    expect(objections.data.every((r) => r.type === 'OBJECTION')).toBe(true);
    const completed = DsarListSchema.parse(
      (await admin.client.get(at('/dsar-requests?view=completed'))).body,
    );
    expect(completed.data).toEqual([]);
  });
});

describe('workflow (transitions, If-Match, notes, reject)', () => {
  it('moves RECEIVED → VERIFYING → IN_PROGRESS with If-Match, and refuses skipping or stale versions', async () => {
    const { detail, etag } = await logRequest('OBJECTION', 'flow@example.com');
    const early = await complete(detail.id, etag);
    expect(early.status).toBe(409);
    expect(early.body.reason).toBe('DSAR_INVALID_TRANSITION');

    expect(
      (await owner.client.post(at(`/dsar-requests/${detail.id}/wait-for-identity`))).status,
    ).toBe(428);
    const waiting = await owner.client.post(
      at(`/dsar-requests/${detail.id}/wait-for-identity`),
      {},
      ifMatch(etag),
    );
    expect(waiting.status, JSON.stringify(waiting.body)).toBe(200);
    expect(waiting.body.status).toBe('VERIFYING');
    const stale = await owner.client.post(
      at(`/dsar-requests/${detail.id}/confirm-identity`),
      { confirmed: true },
      ifMatch(etag),
    );
    expect(stale.status).toBe(412);
    const noConfirm = await owner.client.post(
      at(`/dsar-requests/${detail.id}/confirm-identity`),
      { confirmed: false },
      ifMatch(waiting.headers.etag as string),
    );
    expect(noConfirm.status).toBe(400);
    const confirmed = await owner.client.post(
      at(`/dsar-requests/${detail.id}/confirm-identity`),
      { confirmed: true },
      ifMatch(waiting.headers.etag as string),
    );
    expect(confirmed.body).toMatchObject({
      status: 'IN_PROGRESS',
      identityConfirmedBy: { id: owner.id },
    });
    expect(confirmed.body.identityConfirmedAt).toBeTruthy();

    const notes = await owner.client.patch(
      at(`/dsar-requests/${detail.id}`),
      { notes: 'Checked by reply from the same address' },
      ifMatch(confirmed.headers.etag as string),
    );
    expect(notes.status, JSON.stringify(notes.body)).toBe(200);
    expect(notes.body.notes).toBe('Checked by reply from the same address');

    const rejected = await owner.client.post(
      at(`/dsar-requests/${detail.id}/reject`),
      { reason: 'Could not verify identity' },
      ifMatch(notes.headers.etag as string),
    );
    expect(rejected.body).toMatchObject({
      status: 'REJECTED',
      rejectionReason: 'Could not verify identity',
      handledBy: { id: owner.id },
      preview: null,
    });
    const again = await owner.client.post(
      at(`/dsar-requests/${detail.id}/reject`),
      { reason: 'Again' },
      ifMatch(rejected.headers.etag as string),
    );
    expect(again.body.reason).toBe('DSAR_INVALID_TRANSITION');
    expect((await audits('dsar.status_changed')).map((a) => a.metadata).slice(-2)).toEqual([
      { type: 'OBJECTION', from: 'RECEIVED', to: 'VERIFYING' },
      { type: 'OBJECTION', from: 'VERIFYING', to: 'IN_PROGRESS' },
    ]);
    expect((await audits('dsar.rejected')).at(-1)?.metadata).toEqual({
      type: 'OBJECTION',
      from: 'IN_PROGRESS',
      to: 'REJECTED',
    });
    // A closed request frees the address for a new one.
    await logRequest('OBJECTION', 'flow@example.com');
  });
});

describe('access request (CMP-04 AC2 access)', () => {
  it('exports everything held about the address as JSON after identity, with re-auth, then completes', async () => {
    const person = await seedPerson('ada', 'Adaline');
    const { detail, etag } = await logRequest('ACCESS', person.email);
    const notYet = await owner.client.post(at(`/dsar-requests/${detail.id}/export`));
    expect(notYet.status).toBe(409);
    const confirmed = await owner.client.post(
      at(`/dsar-requests/${detail.id}/confirm-identity`),
      { confirmed: true },
      ifMatch(etag),
    );
    expect(confirmed.body.preview).toMatchObject({
      contacts: 2,
      deletedContacts: 1,
      leads: 1,
      listMemberships: 1,
      enrollments: 1,
      liveEnrollments: 1,
      drafts: 1,
      messages: 2,
      meetings: 1,
      verifications: 2,
      suppressed: 'INVALID_ADDRESS',
    });

    const early = await complete(detail.id, confirmed.headers.etag as string);
    expect(early.status).toBe(409);
    expect(early.body.reason).toBe('DSAR_EXPORT_REQUIRED');

    await h.prisma.session.updateMany({
      where: { userId: owner.id },
      data: { reauthenticatedAt: null },
    });
    await h.flushSessionCache();
    const stale = await owner.client.post(at(`/dsar-requests/${detail.id}/export`));
    expect(stale.status).toBe(403);
    expect(stale.body.code).toBe('REAUTH_REQUIRED');
    await owner.client.post('/auth/reauthenticate', { password: owner.password });

    const res = await owner.client.post(at(`/dsar-requests/${detail.id}/export`));
    expect(res.status, res.text).toBe(200);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['content-disposition']).toBe(
      `attachment; filename="data-request-${detail.id}.json"`,
    );
    expect(res.headers['cache-control']).toBe('no-store');
    const doc = DsarExportSchema.parse(JSON.parse(res.text));
    expect(doc.subject.email).toBe(person.email);
    expect(doc.contacts).toHaveLength(2);
    expect(doc.messages).toHaveLength(2);
    expect(doc.emailVerifications).toHaveLength(2);
    expect(doc.suppression).toMatchObject({ reason: 'INVALID_ADDRESS' });
    expect(res.text).toContain('Adaline Quintessa');
    expect(res.text).toContain('Head of Ops');
    expect(res.text).toContain('hunter');
    expect(res.text).toContain(`List ada`);
    expect(res.text).toContain('Call Adaline Quintessa');
    expect(res.text).toContain('Adaline Quintessa is interested');
    expect((await audits('dsar.exported')).at(-1)?.metadata).toEqual({ contacts: 2, messages: 2 });

    const etagNow = (await owner.client.get(at(`/dsar-requests/${detail.id}`))).headers
      .etag as string;
    const done = await complete(detail.id, etagNow);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body).toMatchObject({
      status: 'COMPLETED',
      email: person.email,
      result: { exported: 1 },
      handledBy: { id: owner.id },
      preview: null,
    });
    expect(done.body.exportedAt).toBeTruthy();
    // Access changes nothing.
    expect(
      await h.prisma.contact.count({ where: { workspaceId: ws, emailNormalized: person.email } }),
    ).toBe(2);
  });

  it('only access requests have an export', async () => {
    const { id } = await readyRequest('OBJECTION', 'no-export@example.com');
    const res = await owner.client.post(at(`/dsar-requests/${id}/export`));
    expect(res.status).toBe(409);
    expect(res.body.reason).toBe('DSAR_WRONG_TYPE');
  });
});

describe('erasure (CMP-04 AC2 deletion, Gate 2 R2/R3)', () => {
  it('removes the person from every table, keeps a hash-only suppression and journals it', async () => {
    const person = await seedPerson('bea', 'Beatrix');
    const other = await seedPerson('cy', 'Cyrus');
    const before = {
      messages: await h.prisma.message.count({ where: { workspaceId: ws } }),
      events: await h.prisma.messageEvent.count({
        where: { workspaceId: ws, campaignId: person.campaignId },
      }),
    };
    expect(await findInWorkspace(person.email)).not.toEqual([]);

    const { id, etag } = await readyRequest('ERASURE', person.email);
    const res = await complete(id, etag, admin);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const detail = DsarDetailSchema.parse(res.body);
    expect(detail).toMatchObject({
      status: 'COMPLETED',
      email: null,
      handledBy: { id: admin.id },
      preview: null,
    });
    expect(detail.result).toMatchObject({
      contactsDeleted: 2,
      leadsDeleted: 1,
      enrollmentsDeleted: 1,
      draftsDeleted: 1,
      aiRunsCleared: 1,
      campaignsReturnedToDraft: 1,
      emailVerificationsDeleted: 2,
    });

    // Nothing with the address or the name is left anywhere in the workspace.
    expect(await findInWorkspace(person.email)).toEqual([]);
    expect(await findInWorkspace('Beatrix')).toEqual([]);
    expect(await findInWorkspace('bea-quintessa')).toEqual([]);
    // The other person is untouched.
    expect(await findInWorkspace(other.email)).not.toEqual([]);
    expect(await h.prisma.contact.count({ where: { id: other.contactId } })).toBe(1);

    // Hash-only suppression, upgraded from INVALID_ADDRESS (R3).
    const suppression = await h.prisma.suppression.findFirstOrThrow({
      where: {
        workspaceId: ws,
        emailHash: suppressionEmailHash(person.email, h.env.EMAIL_HASH_PEPPER),
      },
    });
    expect(suppression).toMatchObject({
      reason: 'ERASURE_REQUEST',
      emailNormalized: null,
      note: null,
    });

    // Outreach history is kept, detached and redacted: campaign counts stay right.
    expect(await h.prisma.message.count({ where: { workspaceId: ws } })).toBe(before.messages);
    expect(
      await h.prisma.messageEvent.count({
        where: { workspaceId: ws, campaignId: person.campaignId },
      }),
    ).toBe(before.events);
    const messages = await h.prisma.message.findMany({ where: { id: { in: person.messageIds } } });
    for (const m of messages) {
      expect(m).toMatchObject({
        contactId: null,
        recipientId: null,
        fromEmail: null,
        toEmails: [],
        ccEmails: [],
        subject: null,
        bodyText: null,
        bodyHtmlSanitized: null,
        snippet: null,
      });
    }
    // What the reply meant is gone too; only the category stays for the counts (ADR-0065).
    const classification = await h.prisma.replyClassification.findFirstOrThrow({
      where: { messageId: { in: person.messageIds } },
    });
    expect(classification).toMatchObject({ summary: null, actions: [] });
    expect(JSON.stringify(classification.extracted ?? null)).not.toContain('Quintessa');
    // An answer that was still waiting does not go out any more, and no text is left.
    expect(
      await h.prisma.conversationReply.findFirstOrThrow({
        where: { answeredMessageId: { in: person.messageIds } },
      }),
    ).toMatchObject({ status: 'FAILED', bodyText: null });
    expect(
      await h.prisma.replySuggestion.findFirstOrThrow({
        where: { messageId: { in: person.messageIds } },
      }),
    ).toMatchObject({ bodyText: null, instructions: null });
    const run = await h.prisma.aiRun.findUniqueOrThrow({ where: { id: person.runId } });
    expect(run.requestPayload).toBeNull();
    expect(run.responsePayload).toBeNull();
    expect(run.inputTokens).toBe(0);

    // The submitted campaign lost a lead: back to Draft, audited as a user change.
    const campaign = await h.prisma.campaign.findUniqueOrThrow({
      where: { id: person.campaignId },
    });
    expect(campaign.status).toBe('DRAFT');

    // The request keeps only the hash; the audit row has counts, never the address.
    const row = await h.prisma.dsarRequest.findUniqueOrThrow({ where: { id } });
    expect(row.requesterEmailEncrypted).toBeNull();
    expect(row.keyVersion).toBeNull();
    expect(row.addressClearedAt).toBeTruthy();
    expect(row.journaledAt).toBeTruthy();
    const completed = (await audits('dsar.completed')).at(-1)!;
    expect(completed.metadata).toMatchObject({ type: 'ERASURE', contactsDeleted: 2 });
    expect(
      JSON.stringify(await h.prisma.auditLog.findMany({ where: { workspaceId: ws } })),
    ).not.toContain(person.email);

    // One hash-only journal line, outside the database.
    const lines = [];
    for await (const entry of h.app.get(ErasureJournal).read(new Date(Date.now() - DAY))) {
      if (entry.requestId === id) lines.push(entry);
    }
    expect(lines).toEqual([
      {
        v: 1,
        workspaceId: ws,
        emailHash: Buffer.from(row.requesterEmailHash).toString('hex'),
        requestId: id,
        completedAt: row.completedAt!.toISOString(),
      },
    ]);

    // Shown as erased; search by the exact address still finds the hash-only suppression.
    const search = await owner.client.get(
      at(`/suppressions?q=${encodeURIComponent(person.email)}`),
    );
    expect(search.body.data).toHaveLength(1);
    expect(search.body.data[0]).toMatchObject({ email: null, reason: 'ERASURE_REQUEST' });
  });

  it('erasing an address with nothing held still records the suppression', async () => {
    const { id, etag } = await readyRequest('ERASURE', 'nobody-here@example.com');
    const res = await complete(id, etag);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('COMPLETED');
    const suppression = await h.prisma.suppression.findFirstOrThrow({
      where: {
        workspaceId: ws,
        emailHash: suppressionEmailHash('nobody-here@example.com', h.env.EMAIL_HASH_PEPPER),
      },
    });
    expect(suppression).toMatchObject({ reason: 'ERASURE_REQUEST', emailNormalized: null });
  });

  it('needs a recent re-auth', async () => {
    const { id, etag } = await readyRequest('ERASURE', 'reauth@example.com');
    await h.prisma.session.updateMany({
      where: { userId: owner.id },
      data: { reauthenticatedAt: null },
    });
    await h.flushSessionCache();
    const stale = await complete(id, etag);
    expect(stale.status).toBe(403);
    expect(stale.body.code).toBe('REAUTH_REQUIRED');
    await owner.client.post('/auth/reauthenticate', { password: owner.password });
    expect((await complete(id, etag)).status).toBe(200);
  });
});

describe('objection (CMP-04 AC2 objection)', () => {
  it('suppresses, stops live outreach and keeps the data; a weaker reason never downgrades', async () => {
    const person = await seedPerson('dee', 'Delphine');
    const { id, etag } = await readyRequest('OBJECTION', person.email);
    const res = await complete(id, etag);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body).toMatchObject({ status: 'COMPLETED', email: person.email });
    expect(res.body.result).toMatchObject({
      enrollmentsStopped: 1,
      draftsSuperseded: 1,
      campaignsReturnedToDraft: 1,
    });
    const recipient = await h.prisma.campaignRecipient.findUniqueOrThrow({
      where: { id: person.recipientId },
    });
    expect(recipient).toMatchObject({ status: 'STOPPED', stopReason: 'objection' });
    expect(await h.prisma.contact.count({ where: { id: person.contactId } })).toBe(1);
    const hash = suppressionEmailHash(person.email, h.env.EMAIL_HASH_PEPPER);
    const suppression = await h.prisma.suppression.findFirstOrThrow({
      where: { workspaceId: ws, emailHash: hash },
    });
    expect(suppression).toMatchObject({ reason: 'OBJECTION', emailNormalized: person.email });

    // Erasure upgrades the objection; a later objection does not downgrade it.
    const erase = await readyRequest('ERASURE', person.email);
    expect((await complete(erase.id, erase.etag)).status).toBe(200);
    const again = await readyRequest('OBJECTION', person.email);
    expect((await complete(again.id, again.etag)).status).toBe(200);
    const after = await h.prisma.suppression.findFirstOrThrow({
      where: { workspaceId: ws, emailHash: hash },
    });
    expect(after).toMatchObject({ reason: 'ERASURE_REQUEST', emailNormalized: null });
  });
});

describe('roles and tenancy', () => {
  it('is Owner/Admin only', async () => {
    const { detail, etag } = await logRequest('ACCESS', 'roles@example.com');
    for (const user of [member, reader]) {
      const calls = [
        user.client.get(at('/dsar-requests')),
        user.client.post(at('/dsar-requests'), { type: 'ERASURE', email: 'x@y.example' }, idem()),
        user.client.get(at(`/dsar-requests/${detail.id}`)),
        user.client.patch(at(`/dsar-requests/${detail.id}`), { notes: 'x' }, ifMatch(etag)),
        user.client.post(at(`/dsar-requests/${detail.id}/wait-for-identity`), {}, ifMatch(etag)),
        user.client.post(
          at(`/dsar-requests/${detail.id}/confirm-identity`),
          { confirmed: true },
          ifMatch(etag),
        ),
        user.client.post(at(`/dsar-requests/${detail.id}/export`)),
        user.client.post(
          at(`/dsar-requests/${detail.id}/complete`),
          {},
          { ...ifMatch(etag), ...idem() },
        ),
        user.client.post(at(`/dsar-requests/${detail.id}/reject`), { reason: 'x' }, ifMatch(etag)),
      ];
      for (const res of await Promise.all(calls)) expect(res.status).toBe(403);
    }
  });

  it('another workspace gets 404 on every route', async () => {
    const { detail, etag } = await logRequest('ACCESS', 'tenant@example.com');
    const own = (p: string) => at(p, otherWs);
    const calls = [
      outsider.client.get(own(`/dsar-requests/${detail.id}`)),
      outsider.client.patch(own(`/dsar-requests/${detail.id}`), { notes: 'x' }, ifMatch(etag)),
      outsider.client.post(own(`/dsar-requests/${detail.id}/wait-for-identity`), {}, ifMatch(etag)),
      outsider.client.post(
        own(`/dsar-requests/${detail.id}/confirm-identity`),
        { confirmed: true },
        ifMatch(etag),
      ),
      outsider.client.post(own(`/dsar-requests/${detail.id}/export`)),
      outsider.client.post(
        own(`/dsar-requests/${detail.id}/complete`),
        {},
        { ...ifMatch(etag), ...idem() },
      ),
      outsider.client.post(
        own(`/dsar-requests/${detail.id}/reject`),
        { reason: 'x' },
        ifMatch(etag),
      ),
      // And straight at workspace A: not a member.
      outsider.client.get(at('/dsar-requests')),
      outsider.client.get(at(`/dsar-requests/${detail.id}`)),
    ];
    for (const res of await Promise.all(calls)) expect(res.status).toBe(404);
    const list = DsarListSchema.parse(
      (await outsider.client.get(own('/dsar-requests?view=all'))).body,
    );
    expect(list.data).toEqual([]);
    const unchanged = await h.prisma.dsarRequest.findUniqueOrThrow({ where: { id: detail.id } });
    expect(unchanged).toMatchObject({ status: 'RECEIVED', notes: null });
  });
});

describe('export rate limit', () => {
  it('allows 10 exports per workspace per hour', async () => {
    const { id } = await readyRequest('ACCESS', 'limit@example.com');
    const used = await audits('dsar.exported');
    let last = 200;
    for (let i = used.length; i < 11; i++) {
      last = (await owner.client.post(at(`/dsar-requests/${id}/export`))).status;
    }
    expect(last).toBe(429);
  });
});
