import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../database/prisma.service.js';
import type { ProviderCallOutcome } from '../domain/index.js';

/** One metering row per provider call (ADR-0044). Ids and counters only. */
export interface ProviderCallRecord {
  workspaceId: string | null;
  providerConnectionId: string | null;
  provider: string;
  operation: string;
  status: ProviderCallOutcome;
  httpStatus: number | null;
  attempts: number;
  latencyMs: number;
  units: number;
  costMicros: bigint | null;
  actorUserId: string | null;
  entityType: string | null;
  entityId: string | null;
  backgroundJobId: string | null;
  dataSourceId: string | null;
  errorCode: string | null;
}

/**
 * Writes `provider_calls` (owned by integrations). Like AiRunRecorder, a platform write with an
 * explicit workspace id taken from the call context, never from a request body.
 */
@Injectable()
export class ProviderCallRecorder {
  constructor(private readonly prisma: PrismaService) {}

  async record(call: ProviderCallRecord): Promise<string> {
    const row = await this.prisma.providerCall.create({
      data: {
        ...call,
        attempts: Math.max(0, call.attempts),
        latencyMs: Math.max(0, Math.round(call.latencyMs)),
        units: Math.max(0, call.units),
      },
      select: { id: true },
    });
    return row.id;
  }
}
