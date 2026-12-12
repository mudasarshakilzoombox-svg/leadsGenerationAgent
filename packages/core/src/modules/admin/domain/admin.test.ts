import { describe, expect, it } from 'vitest';
import { killSwitchShapeError, standingFlag, standingFlagText } from './index.js';

const WS = '0190f0f0-0000-7000-8000-000000000001';

describe('standingFlag (SA-02 auto-flag)', () => {
  it('ignores workspaces under 50 sends in the window', () => {
    expect(standingFlag({ sends: 49, hardBounces: 40, unsubscribes: 40, contacted: 49 })).toBe(
      null,
    );
  });
  it('flags hard bounces above 5%', () => {
    expect(standingFlag({ sends: 100, hardBounces: 5, unsubscribes: 0, contacted: 100 })).toBe(
      null,
    );
    expect(standingFlag({ sends: 100, hardBounces: 6, unsubscribes: 0, contacted: 100 })).toBe(
      'HARD_BOUNCE_RATE',
    );
  });
  it('flags unsubscribes above 1% of the people emailed', () => {
    expect(standingFlag({ sends: 200, hardBounces: 0, unsubscribes: 1, contacted: 100 })).toBe(
      null,
    );
    expect(standingFlag({ sends: 200, hardBounces: 0, unsubscribes: 2, contacted: 100 })).toBe(
      'UNSUBSCRIBE_RATE',
    );
  });
  it('explains the flag with rates only', () => {
    const text = standingFlagText('HARD_BOUNCE_RATE', {
      sends: 100,
      hardBounces: 6,
      unsubscribes: 0,
      contacted: 100,
    });
    expect(text).toContain('6.0%');
  });
});

describe('killSwitchShapeError (SA-03)', () => {
  it('accepts the shape each scope needs', () => {
    expect(killSwitchShapeError({ scope: 'SENDING_GLOBAL', workspaceId: null, target: null })).toBe(
      null,
    );
    expect(
      killSwitchShapeError({ scope: 'SENDING_WORKSPACE', workspaceId: WS, target: null }),
    ).toBe(null);
    expect(killSwitchShapeError({ scope: 'SENDING_MAILBOX', workspaceId: WS, target: WS })).toBe(
      null,
    );
    expect(
      killSwitchShapeError({ scope: 'AI_TASK', workspaceId: null, target: 'draft.generate' }),
    ).toBe(null);
    expect(killSwitchShapeError({ scope: 'PROVIDER', workspaceId: null, target: 'hunter' })).toBe(
      null,
    );
  });
  it('rejects a missing or extra workspace or target', () => {
    expect(
      killSwitchShapeError({ scope: 'SENDING_WORKSPACE', workspaceId: null, target: null }),
    ).toMatch(/needs a workspace/);
    expect(
      killSwitchShapeError({ scope: 'SENDING_GLOBAL', workspaceId: WS, target: null }),
    ).toMatch(/does not take a workspace/);
    expect(
      killSwitchShapeError({ scope: 'SENDING_MAILBOX', workspaceId: WS, target: null }),
    ).toMatch(/needs a mailbox/);
    expect(
      killSwitchShapeError({ scope: 'SENDING_MAILBOX', workspaceId: WS, target: 'x' }),
    ).toMatch(/mailbox id/);
    expect(
      killSwitchShapeError({ scope: 'PROVIDER', workspaceId: null, target: 'Bad Key' }),
    ).toMatch(/provider key/);
  });
});
