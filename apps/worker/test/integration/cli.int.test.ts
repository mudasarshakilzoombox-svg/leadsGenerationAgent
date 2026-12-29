import type { INestApplicationContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  ErasureReapplyService,
  FakeInboundInjector,
  KillSwitchAdmin,
  loadWorkerEnv,
  StandingAdmin,
} from '@lga/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CliModule } from '../../src/cli.js';

/**
 * The operator commands (kill switches, standing, erasures after a restore) run in their own small
 * module. It must start: these are the commands somebody needs in an emergency.
 */
describe('worker CLI against real infrastructure', () => {
  let app: INestApplicationContext;

  beforeAll(async () => {
    const env = loadWorkerEnv({ ...process.env, APP_ENV: 'test', INTEGRATIONS_MODE: 'fake' });
    app = await Test.createTestingModule({ imports: [CliModule.forRoot(env)] }).compile();
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
  });

  it('starts, with the service behind every command', async () => {
    for (const service of [
      ErasureReapplyService,
      KillSwitchAdmin,
      StandingAdmin,
      FakeInboundInjector,
    ])
      expect(app.get(service)).toBeInstanceOf(service);
    expect(Array.isArray(await app.get(KillSwitchAdmin).list({ includeCleared: false }))).toBe(
      true,
    );
  });
});
