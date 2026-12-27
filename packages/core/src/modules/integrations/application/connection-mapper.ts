import { BYOK_PROVIDER_KEYS, type ProviderConnection } from '@lga/contracts';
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
  isDefault: true,
  revokedAt: true,
  createdAt: true,
} as const satisfies Prisma.ProviderConnectionSelect;

export type ConnectionRow = Prisma.ProviderConnectionGetPayload<{
  select: typeof connectionSelect;
}>;

const iso = (d: Date | null) => d?.toISOString() ?? null;

/**
 * The workspace's effective default data-provider key among `rows` (ADR-0056): the live data key
 * marked default, else the oldest live one. Keyless rows (no hint) never count. Mirrors
 * `DataProviderAccess`, which decides which key the calls use.
 */
export function effectiveDefaultId(
  rows: ReadonlyArray<
    Pick<
      ConnectionRow,
      'id' | 'provider' | 'category' | 'isDefault' | 'revokedAt' | 'secretHint' | 'createdAt'
    >
  >,
): string | null {
  const live = rows
    .filter(
      (r) =>
        r.category === 'DATA' &&
        r.revokedAt === null &&
        r.secretHint !== null &&
        (BYOK_PROVIDER_KEYS as readonly string[]).includes(r.provider),
    )
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  return (live.find((r) => r.isDefault) ?? live[0])?.id ?? null;
}

/** `defaultId`: the effective default data key (`effectiveDefaultId`), when known. */
export function toProviderConnection(
  row: ConnectionRow,
  defaultId: string | null = null,
): ProviderConnection {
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
    isDefault: row.id === defaultId,
    createdAt: row.createdAt.toISOString(),
  };
}
