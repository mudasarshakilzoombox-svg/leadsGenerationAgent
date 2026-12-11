// The plan catalog lives in `@lga/contracts` (plans.ts) so the public pricing page and billing
// read one source (ADR-0061). Re-exported here for the existing backend imports.
export {
  AUTONOMY_LEVELS,
  type AutonomyLevelKey,
  CREDIT_COSTS_MILLI,
  CREDIT_PACK_VALIDITY_MONTHS,
  CREDIT_PACKS,
  type CreditAction,
  getPlan,
  isPlanKey,
  MAILBOX_DAILY_LIMIT,
  MILLICREDITS_PER_CREDIT,
  PLAN_CATALOG_VERSION,
  PLAN_KEYS,
  type PlanDefinition,
  type PlanKey,
  type PlanLimits,
  PlanLimitsSchema,
  PLANS,
} from '@lga/contracts';
