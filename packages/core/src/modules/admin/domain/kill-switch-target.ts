import type { KillSwitchScopeValue } from './types.js';

/** What a kill switch of each scope needs (SA-03, ADR-0062). */
export const KILL_SWITCH_SHAPE: Record<
  KillSwitchScopeValue,
  { workspace: boolean; target: 'mailbox' | 'task' | 'provider' | null }
> = {
  SENDING_GLOBAL: { workspace: false, target: null },
  SENDING_WORKSPACE: { workspace: true, target: null },
  SENDING_MAILBOX: { workspace: true, target: 'mailbox' },
  AI_GLOBAL: { workspace: false, target: null },
  AI_WORKSPACE: { workspace: true, target: null },
  AI_TASK: { workspace: false, target: 'task' },
  PROVIDER: { workspace: false, target: 'provider' },
};

const KEY = /^[a-z][a-z0-9._-]{1,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A message for the first problem with the switch's shape, or null when it is valid. */
export function killSwitchShapeError(input: {
  scope: KillSwitchScopeValue;
  workspaceId: string | null;
  target: string | null;
}): string | null {
  const shape = KILL_SWITCH_SHAPE[input.scope];
  if (shape.workspace && !input.workspaceId) return `${input.scope} needs a workspace.`;
  if (!shape.workspace && input.workspaceId) return `${input.scope} does not take a workspace.`;
  if (input.workspaceId && !UUID.test(input.workspaceId)) return 'The workspace id is not valid.';
  if (!shape.target && input.target) return `${input.scope} does not take a target.`;
  if (shape.target && !input.target) return `${input.scope} needs a ${shape.target} target.`;
  if (shape.target === 'mailbox' && !UUID.test(input.target!))
    return 'The mailbox id is not valid.';
  if ((shape.target === 'task' || shape.target === 'provider') && !KEY.test(input.target!)) {
    return `The ${shape.target} key is not valid.`;
  }
  return null;
}
