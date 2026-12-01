import type { ProviderConnection } from '@lga/contracts';
import type { Prisma } from '../../../generated/prisma/client.js';

/** Everything the API may return about a connection. Never `credentialsEncrypted`. */
export const connectionSelect = {
  id: true,
  provider: true,
  category: true,
  status: true,
  secretHint: true,
  lastUsedAt: true,
  lastTestedAt: true,
  lastErrorAt: true,
  lastErrorCode: true,
  lastErrorMessage: true,
  createdAt: true,
} as const satisfies Prisma.ProviderConnectionSelect;

export type ConnectionRow = Prisma.ProviderConnectionGetPayload<{
  select: typeof connectionSelect;
}>;

const iso = (d: Date | null) => d?.toISOString() ?? null;

export function toProviderConnection(row: ConnectionRow): ProviderConnection {
  return {
    id: row.id,
    provider: row.provider,
    category: row.category,
    status: row.status,
    secretHint: row.secretHint,
    lastUsedAt: iso(row.lastUsedAt),
    lastTestedAt: iso(row.lastTestedAt),
    lastErrorAt: iso(row.lastErrorAt),
    lastErrorCode: row.lastErrorCode,
    lastErrorMessage: row.lastErrorMessage,
    createdAt: row.createdAt.toISOString(),
  };
}
