import { describe, expect, it } from 'vitest';
import {
  parseBillingArgs,
  parseInboundArgs,
  parseKillSwitchArgs,
  parseReapplyArgs,
  parseStandingArgs,
} from '../src/cli.js';

describe('compliance:reapply-erasures options', () => {
  it('parses --since, --until and --workspace', () => {
    expect(
      parseReapplyArgs([
        '--since',
        '2026-12-01T00:00:00Z',
        '--until',
        '2026-12-02',
        '--workspace',
        '01a254ab-dcd9-762e-96a1-b312b07f2097',
      ]),
    ).toEqual({
      since: new Date('2026-12-01T00:00:00Z'),
      until: new Date('2026-12-02'),
      workspaceId: '01a254ab-dcd9-762e-96a1-b312b07f2097',
    });
    expect(parseReapplyArgs(['--since', '2026-12-01'])).toEqual({ since: new Date('2026-12-01') });
  });

  it('rejects missing, unknown and malformed options', () => {
    expect(() => parseReapplyArgs([])).toThrow('--since is required');
    expect(() => parseReapplyArgs(['--since'])).toThrow('--since needs a value');
    expect(() => parseReapplyArgs(['--since', 'yesterday'])).toThrow('not a date');
    expect(() => parseReapplyArgs(['--since', '2026-12-01', '--force'])).toThrow('Unknown option');
    expect(() => parseReapplyArgs(['--since', '2026-12-02', '--until', '2026-12-01'])).toThrow(
      'before',
    );
    expect(() => parseReapplyArgs(['--since', '2026-12-01', '--workspace', 'acme'])).toThrow(
      'uuid',
    );
  });
});

const WS = '0190f0f0-0000-7000-8000-000000000001';

describe('admin:kill-switch arguments (SA-03)', () => {
  it('parses set, clear and list', () => {
    expect(
      parseKillSwitchArgs([
        'set',
        '--scope',
        'SENDING_WORKSPACE',
        '--workspace',
        WS,
        '--reason',
        'abuse report',
        '--actor',
        'ops@example.test',
      ]),
    ).toEqual({
      action: 'set',
      scope: 'SENDING_WORKSPACE',
      workspaceId: WS,
      reason: 'abuse report',
      actor: 'ops@example.test',
    });
    expect(parseKillSwitchArgs(['clear', '--id', WS, '--actor', 'ops@example.test'])).toEqual({
      action: 'clear',
      id: WS,
      actor: 'ops@example.test',
    });
    expect(parseKillSwitchArgs(['list', '--all'])).toEqual({ action: 'list', all: true });
  });
  it('rejects bad input with a readable message', () => {
    expect(() =>
      parseKillSwitchArgs(['set', '--scope', 'NOPE', '--reason', 'x', '--actor', 'a']),
    ).toThrow(/--scope/);
    expect(() => parseKillSwitchArgs(['set', '--scope', 'SENDING_GLOBAL', '--actor', 'a'])).toThrow(
      /--reason is required/,
    );
    expect(() => parseKillSwitchArgs(['clear', '--id', 'x', '--actor', 'a'])).toThrow(/uuid/);
    expect(() => parseKillSwitchArgs(['toggle'])).toThrow(/set, clear or list/);
  });
});

describe('admin:standing arguments (SA-02)', () => {
  it('parses a standing change', () => {
    expect(
      parseStandingArgs([
        '--workspace',
        WS,
        '--standing',
        'SUSPENDED',
        '--reason',
        'spam complaints',
        '--actor',
        'ops@example.test',
      ]),
    ).toMatchObject({ workspaceId: WS, standing: 'SUSPENDED' });
    expect(() =>
      parseStandingArgs(['--workspace', WS, '--standing', 'BAD', '--reason', 'x', '--actor', 'a']),
    ).toThrow(/--standing/);
  });
});

describe('dev:billing arguments (ADR-0069)', () => {
  const id = '0193f1c2-7a1b-7c3d-8e4f-123456789abc';
  it('takes an action and a workspace', () => {
    expect(parseBillingArgs(['renew', '--workspace', id])).toEqual({
      action: 'renew',
      workspaceId: id,
    });
  });
  it('rejects an unknown action, a bad uuid and a missing workspace', () => {
    expect(() => parseBillingArgs(['grant', '--workspace', id])).toThrow(/needs one of renew/);
    expect(() => parseBillingArgs([])).toThrow(/needs one of renew/);
    expect(() => parseBillingArgs(['fail', '--workspace', 'acme'])).toThrow(/uuid/);
    expect(() => parseBillingArgs(['fail'])).toThrow(/--workspace is required/);
  });
});

describe('dev:inbound arguments (ADR-0063)', () => {
  const id = '0193f1c2-7a1b-7c3d-8e4f-123456789abc';
  it('takes a message uuid and a kind', () => {
    expect(parseInboundArgs(['--message', id, '--kind', 'ooo'])).toEqual({
      messageId: id,
      kind: 'ooo',
    });
  });
  it('rejects an unknown kind, a bad uuid and missing options', () => {
    expect(() => parseInboundArgs(['--message', id, '--kind', 'spam'])).toThrow(/--kind must be/);
    expect(() => parseInboundArgs(['--message', 'x', '--kind', 'reply'])).toThrow(/uuid/);
    expect(() => parseInboundArgs(['--kind', 'reply'])).toThrow(/--message is required/);
  });
});
