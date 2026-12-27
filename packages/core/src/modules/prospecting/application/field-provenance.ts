import type { TenantClient } from '../../../tenancy/tenant-client.js';
import { valueHash } from './contact-admission.js';

/**
 * Points the field provenance of a record at a new source (ADR-0049, ADR-0050): the unique
 * (record, field) row is replaced, so each field keeps exactly one current source; a cleared
 * field (null or empty) has no provenance. Used by manual edits (MANUAL) and enrichment
 * (ENRICHMENT), inside the caller's transaction.
 */
export async function replaceFieldProvenance(
  tx: TenantClient,
  workspaceId: string,
  dataSourceId: string,
  owner: { contactId: string } | { companyId: string },
  fields: Readonly<Record<string, string | null | undefined>>,
  observedAt = new Date(),
): Promise<void> {
  const names = Object.keys(fields);
  if (names.length === 0) return;
  await tx.fieldProvenance.deleteMany({ where: { workspaceId, ...owner, field: { in: names } } });
  const rows = Object.entries(fields).flatMap(([field, value]) =>
    value
      ? [
          {
            workspaceId,
            dataSourceId,
            ...owner,
            field,
            valueHash: valueHash(value),
            observedAt,
          },
        ]
      : [],
  );
  if (rows.length > 0) await tx.fieldProvenance.createMany({ data: rows });
}
