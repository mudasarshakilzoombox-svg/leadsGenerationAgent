/* eslint-disable no-console -- a command-line tool: printing the result is its job. */
// Operator commands run inside the worker container (`node dist/cli.js <command> ...`), with the
// worker's environment. They start a Nest application context without processors or schedules.
//
//   compliance:reapply-erasures --since <ISO date> [--until <ISO date>] [--workspace <uuid>]
//     After a database restore, erases again every person whose erasure completed since the
//     backup (ADR-0059, infra/runbooks/restore.md). Reads the hash-only erasure journal.
import 'reflect-metadata';
import { pathToFileURL } from 'node:url';
import { type DynamicModule, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  AppConfigModule,
  ComplianceModule,
  DatabaseModule,
  ErasureReapplyService,
  loadWorkerEnv,
  LoggingModule,
  PlatformServicesModule,
  ProspectingModule,
  QueueModule,
  RedisModule,
  type WorkerEnv,
} from '@lga/core';
import { EnvValidationError } from '@lga/shared';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const USAGE = `Usage: node dist/cli.js <command> [options]

Commands:
  compliance:reapply-erasures --since <ISO date> [--until <ISO date>] [--workspace <uuid>]
      Erase again the people whose erasure completed in the window (after a database restore).
      --since is the time the restored backup was taken; --until defaults to now.
`;

@Module({})
class CliModule {
  static forRoot(env: WorkerEnv): DynamicModule {
    return {
      module: CliModule,
      imports: [
        AppConfigModule.forRoot(env),
        LoggingModule.forRoot('worker'),
        DatabaseModule.forRoot(),
        RedisModule.forRoot(),
        QueueModule.forRoot(),
        PlatformServicesModule.forRoot(),
        ProspectingModule.forRoot(),
        ComplianceModule.forRoot(),
      ],
    };
  }
}

export interface ReapplyArgs {
  since: Date;
  until?: Date;
  workspaceId?: string;
}

/** Parses the options of `compliance:reapply-erasures`; throws a readable message on bad input. */
export function parseReapplyArgs(argv: readonly string[]): ReapplyArgs {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag !== '--since' && flag !== '--until' && flag !== '--workspace') {
      throw new Error(`Unknown option ${flag}`);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    values.set(flag, value);
    i += 1;
  }
  const date = (flag: string): Date | undefined => {
    const raw = values.get(flag);
    if (raw === undefined) return undefined;
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) throw new Error(`${flag} is not a date: ${raw}`);
    return parsed;
  };
  const since = date('--since');
  if (!since) throw new Error('--since is required');
  const until = date('--until');
  if (until && until.getTime() < since.getTime()) throw new Error('--until is before --since');
  const workspaceId = values.get('--workspace');
  if (workspaceId !== undefined && !UUID.test(workspaceId)) {
    throw new Error('--workspace must be a workspace id (uuid)');
  }
  return {
    since,
    ...(until ? { until } : {}),
    ...(workspaceId ? { workspaceId } : {}),
  };
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command !== 'compliance:reapply-erasures') {
    process.stderr.write(command ? `Unknown command ${command}\n\n${USAGE}` : USAGE);
    return 2;
  }
  let args: ReapplyArgs;
  try {
    args = parseReapplyArgs(rest);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  const env = loadWorkerEnv(process.env);
  const app = await NestFactory.createApplicationContext(CliModule.forRoot(env), {
    logger: ['error', 'warn'],
  });
  try {
    const report = await app.get(ErasureReapplyService).reapply(args);
    console.log(JSON.stringify(report, null, 2));
    return 0;
  } finally {
    await app.close();
  }
}

// Only when run as a program, so the parser can be unit-tested.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((error: unknown) => {
      const message = error instanceof EnvValidationError ? error.message : String(error);
      process.stderr.write(`Command failed: ${message}\n`);
      if (!(error instanceof EnvValidationError) && error instanceof Error && error.stack) {
        process.stderr.write(`${error.stack}\n`);
      }
      process.exit(1);
    });
}
