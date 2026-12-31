// The development seed's fixed values (`packages/core/src/seed`). No Playwright import here: unit
// tests read this too.
export const SEED = {
  owner: 'olivia.owner@acme-growth.test',
  password: 'lga-local-dev-password',
  workspace: 'acme-growth',
} as const;

/** Records of the Acme Growth workspace. */
export const SEED_ID = {
  profile: '0195f000-0000-7000-8000-000800000001',
  company: '0195f000-0000-7000-8000-000d00000001',
  contact: '0195f000-0000-7000-8000-000e00000001',
  icp: '0195f000-0000-7000-8000-000b00000001',
  list: '0195f000-0000-7000-8000-001200000001',
  campaign: '0195f000-0000-7000-8000-001900000001',
} as const;
