// ADR-0049: `records-deleted-purge` deletes contacts and companies deleted over 30 days ago, with
// their leads, list memberships and provenance; recent deletions and contacts with outreach history
// stay.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { RecordsDeletedPurgeReconciler } from '../../src/modules/prospecting/index.js';
import {
  asPrismaService,
  createTenantFixture,
  createTestPrisma,
  type TenantFixture,
} from './fixtures.js';

let prisma: PrismaClient;
let A: TenantFixture;
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

beforeAll(async () => {
  prisma = createTestPrisma();
  A = await createTenantFixture(prisma, 'purge');
});

afterAll(async () => {
  await prisma.workspace.delete({ where: { id: A.workspaceId } }).catch(() => undefined);
  await prisma.$disconnect();
});

describe('records-deleted-purge', () => {
  it('purges only records deleted more than 30 days ago, FK-safe', async () => {
    const workspaceId = A.workspaceId;
    const old = await prisma.company.create({
      data: {
        workspaceId,
        name: 'Old Co',
        domain: `old-${workspaceId.slice(-8)}.example`,
        deletedAt: ago(31),
      },
    });
    const empty = await prisma.company.create({
      data: {
        workspaceId,
        name: 'Empty',
        domain: `empty-${workspaceId.slice(-8)}.example`,
        deletedAt: ago(40),
      },
    });
    const recentCo = await prisma.company.create({
      data: {
        workspaceId,
        name: 'Recent',
        domain: `recent-${workspaceId.slice(-8)}.example`,
        deletedAt: ago(5),
      },
    });
    const person = (fullName: string, companyId: string, deletedAt: Date) =>
      prisma.contact.create({
        data: {
          workspaceId,
          companyId,
          fullName,
          lawfulBasis: 'CONSENT',
          source: 'MANUAL',
          deletedAt,
        },
      });
    const gone = await person('Gone', old.id, ago(31));
    const recent = await person('Recent', recentCo.id, ago(5));
    const lead = await prisma.lead.create({
      data: { workspaceId, contactId: gone.id, icpId: A.ids.icp },
    });
    const list = await prisma.leadList.create({
      data: { workspaceId, name: `Purge ${workspaceId.slice(-6)}` },
    });
    await prisma.leadListMember.create({
      data: { workspaceId, leadListId: list.id, leadId: lead.id },
    });
    const source = await prisma.dataSource.create({
      data: {
        workspaceId,
        type: 'MANUAL',
        provider: 'manual',
        lawfulBasis: 'CONSENT',
        retrievedAt: new Date(),
      },
    });
    await prisma.fieldProvenance.create({
      data: {
        workspaceId,
        dataSourceId: source.id,
        contactId: gone.id,
        field: 'fullName',
        observedAt: new Date(),
      },
    });
    // The fixture contact has a campaign recipient, a conversation and a message.
    await prisma.contact.update({ where: { id: A.ids.contact }, data: { deletedAt: ago(60) } });

    const reconciler = new RecordsDeletedPurgeReconciler(asPrismaService(prisma));
    // Other suites may have left old deleted rows: run until nothing is left to do.
    for (let i = 0; i < 20; i++) if ((await reconciler.run()).acted === 0) break;

    expect(await prisma.contact.findUnique({ where: { id: gone.id } })).toBeNull();
    expect(await prisma.lead.findUnique({ where: { id: lead.id } })).toBeNull();
    expect(await prisma.leadListMember.count({ where: { leadListId: list.id } })).toBe(0);
    expect(await prisma.fieldProvenance.count({ where: { contactId: gone.id } })).toBe(0);
    expect(await prisma.company.findUnique({ where: { id: old.id } })).toBeNull();
    expect(await prisma.company.findUnique({ where: { id: empty.id } })).toBeNull();
    // Kept: recent deletions (restorable), and a contact with outreach history.
    expect(await prisma.contact.findUnique({ where: { id: recent.id } })).not.toBeNull();
    expect(await prisma.company.findUnique({ where: { id: recentCo.id } })).not.toBeNull();
    expect(await prisma.contact.findUnique({ where: { id: A.ids.contact } })).not.toBeNull();
    expect(await prisma.leadList.findUnique({ where: { id: list.id } })).not.toBeNull();
  });
});
