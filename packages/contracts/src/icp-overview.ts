// Read-only dashboard contracts (ADR-0035). The API returns these and the web parses them.
import { z } from 'zod';
import { id } from './fields.js';

export const IcpOverviewSchema = z.object({
  profiles: z.array(
    z.object({
      id,
      name: z.string(),
      domain: z.string(),
      status: z.string(),
      summary: z.string().nullable(),
      icps: z.array(
        z.object({
          id,
          name: z.string(),
          status: z.string(),
          version: z.number().int(),
          firmographics: z.record(z.string(), z.unknown()),
          painPoints: z.array(z.string()),
          rationale: z.string().nullable(),
          leadsCount: z.number().int(),
          segments: z.array(
            z.object({
              id,
              name: z.string(),
              titleKeywords: z.array(z.string()),
              seniorities: z.array(z.string()),
            }),
          ),
        }),
      ),
    }),
  ),
});
export type IcpOverview = z.infer<typeof IcpOverviewSchema>;
