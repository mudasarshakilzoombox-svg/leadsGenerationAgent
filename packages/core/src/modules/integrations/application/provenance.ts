// Provenance port (ADR-0011, ADR-0044). Implemented by the prospecting module, which owns
// `data_sources`; bound in modules.ts so integrations never imports prospecting (no cycle).

export type ProvenanceSourceType = 'PROVIDER_API' | 'ENRICHMENT' | 'WEB_SEARCH';
export type ProvenanceLawfulBasis = 'LEGITIMATE_INTEREST' | 'CONSENT' | 'CUSTOMER_PROVIDED';

/** What a data-returning call asks the wrapper to record. */
export interface ProvenanceRequest {
  type: ProvenanceSourceType;
  lawfulBasis: ProvenanceLawfulBasis;
}

export interface ProvenanceRecord extends ProvenanceRequest {
  workspaceId: string;
  provider: string;
  providerConnectionId: string | null;
  actorUserId: string | null;
  backgroundJobId: string | null;
  costMicros: bigint | null;
  retrievedAt: Date;
}

export interface ProvenanceSink {
  /** Records one acquisition and returns the `data_sources` id for field-level provenance. */
  record(record: ProvenanceRecord): Promise<string>;
}

export const PROVENANCE_SINK = Symbol('PROVENANCE_SINK');
