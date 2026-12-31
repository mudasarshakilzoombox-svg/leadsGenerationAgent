/* eslint-disable no-console -- a command-line tool: printing the result is its job. */
// Operator commands run inside the worker container (`node dist/cli.js <command> ...`), with the
// worker's environment. They start a Nest application context without processors or schedules.
//
//   compliance:reapply-erasures --since <ISO date> [--until <ISO date>] [--workspace <uuid>]
//     After a database restore, erases again every person whose erasure completed since the
//     backup (ADR-0059, infra/runbooks/restore.md). Reads the hash-only erasure journal.
//
//   admin:kill-switch set|clear|list ...   and   admin:standing ...
//     Super Admin kill switches and account standing (SA-02, SA-03; ADR-0062,
//     infra/runbooks/kill-switches.md). The admin console does the same in the browser.
//
//   admin:mfa-reset --user <email>
//     Lost phone and recovery codes (ADR-0071): removes the authenticator app of a Super Admin and
//     signs them out everywhere. They set up a new one at the next sign-in. They are emailed.
//
//   dev:inbound --message <outbound message uuid> --kind <kind>
//     Fake mode only: delivers a reply, out-of-office, auto-reply, DSN or mailto unsubscribe to
//     the fake SMTP/IMAP mailbox that sent the message (ADR-0063); the next inbox sync reads it.
//
//   dev:billing <renew|fail|pay|cancel|end|refund> --workspace <uuid>
//     Fake mode only: what time or the customer does at the fake Stripe (ADR-0069); its signed
//     webhooks go through the real receiver and the running worker applies them.
import 'reflect-metadata';
import { pathToFileURL } from 'node:url';
import { type DynamicModule, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  KILL_SWITCH_SCOPES,
  type KillSwitchScope,
  SENDING_STANDINGS,
  type SendingStanding,
} from '@lga/contracts';
import {
  AdminModule,
  BillingModule,
  AiModule,
  AppConfigModule,
  BusinessProfileModule,
  ComplianceModule,
  DatabaseModule,
  DomainEventsModule,
  ErasureReapplyService,
  FakeStripeDelivery,
  FAKE_INBOUND_KINDS,
  type FakeInboundKind,
  FakeInboundInjector,
  IcpModule,
  IntegrationsModule,
  KillSwitchAdmin,
  loadWorkerEnv,
  MfaService,
  PasswordHasher,
  SessionService,
  LoggingModule,
  PlatformServicesModule,
  PrismaService,
  ProspectingModule,
  QueueModule,
  RedisModule,
  StandingAdmin,
  type WorkerEnv,
} from '@lga/core';
import { EnvValidationError } from '@lga/shared';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const DEV_BILLING_ACTIONS = ['renew', 'fail', 'pay', 'cancel', 'end', 'refund'] as const;
export type DevBillingAction = (typeof DEV_BILLING_ACTIONS)[number];

const USAGE = `Usage: node dist/cli.js <command> [options]

Commands:
  compliance:reapply-erasures --since <ISO date> [--until <ISO date>] [--workspace <uuid>]
      Erase again the people whose erasure completed in the window (after a database restore).
      --since is the time the restored backup was taken; --until defaults to now.

  admin:kill-switch set --scope <scope> [--workspace <uuid>] [--target <id|key>] --reason <text> --actor <email>
  admin:kill-switch clear --id <uuid> --actor <email>
  admin:kill-switch list [--all]
      Scopes: ${KILL_SWITCH_SCOPES.join(', ')}.
      SENDING_WORKSPACE and AI_WORKSPACE need --workspace; SENDING_MAILBOX needs --workspace and
      --target <mailbox id>; AI_TASK needs --target <task key>; PROVIDER needs --target <provider>.

  admin:standing --workspace <uuid> --standing <${SENDING_STANDINGS.join('|')}> --reason <text> --actor <email>
      Changes the sending standing; SUSPENDED pauses active campaigns. The Owner is emailed.

  admin:mfa-reset --user <email>
      Removes the authenticator app and recovery codes of a Super Admin and signs them out
      everywhere. Check who is asking first: afterwards the password alone allows a new setup.

  --actor is the email of a Super Admin user; the change is audited under that user.

  dev:inbound --message <outbound message uuid> --kind <${FAKE_INBOUND_KINDS.join('|')}>
      INTEGRATIONS_MODE=fake only. Delivers a test answer to that sent message into its fake
      SMTP/IMAP mailbox; the next inbox sync (within about 3 minutes) processes it.

  dev:billing <${DEV_BILLING_ACTIONS.join('|')}> --workspace <uuid>
      INTEGRATIONS_MODE=fake only. renew: the paid period ends now. fail: the same, with a
      declined card. pay: a working card pays what is open. cancel: at period end. end: cancel
      now. refund: the newest credit pack.
`;

/** Exported for the test that starts it: a missing import would disable every operator command. */
@Module({})
export class CliModule {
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
        DomainEventsModule.forRoot(),
        AiModule.forRoot(),
        BusinessProfileModule.forRoot(),
        IntegrationsModule.forRoot(),
        IcpModule.forRoot(),
        ProspectingModule.forRoot(),
        ComplianceModule.forRoot(),
        AdminModule.forRoot(),
        BillingModule.forRoot(),
      ],
      providers: [FakeInboundInjector, MfaService, SessionService, PasswordHasher],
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

/** `--flag value` pairs (and bare `--all`); throws a readable message on bad input. */
function parseOptions(
  argv: readonly string[],
  allowed: readonly string[],
  booleans: readonly string[] = [],
): Map<string, string> {
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]!;
    if (booleans.includes(flag)) {
      values.set(flag, 'true');
      continue;
    }
    if (!allowed.includes(flag)) throw new Error(`Unknown option ${flag}`);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value`);
    values.set(flag, value);
    i += 1;
  }
  return values;
}

const required = (values: Map<string, string>, flag: string): string => {
  const v = values.get(flag);
  if (v === undefined || v.trim() === '') throw new Error(`${flag} is required`);
  return v;
};
const uuid = (flag: string, value: string | undefined): string | undefined => {
  if (value !== undefined && !UUID.test(value)) throw new Error(`${flag} must be a uuid`);
  return value;
};

export type KillSwitchCommand =
  | {
      action: 'set';
      scope: KillSwitchScope;
      workspaceId?: string;
      target?: string;
      reason: string;
      actor: string;
    }
  | { action: 'clear'; id: string; actor: string }
  | { action: 'list'; all: boolean };

/** Parses `admin:kill-switch <set|clear|list> ...`. */
export function parseKillSwitchArgs(argv: readonly string[]): KillSwitchCommand {
  const [action, ...rest] = argv;
  if (action === 'list') {
    return { action, all: parseOptions(rest, [], ['--all']).has('--all') };
  }
  if (action === 'clear') {
    const v = parseOptions(rest, ['--id', '--actor']);
    return { action, id: uuid('--id', required(v, '--id'))!, actor: required(v, '--actor') };
  }
  if (action === 'set') {
    const v = parseOptions(rest, ['--scope', '--workspace', '--target', '--reason', '--actor']);
    const scope = required(v, '--scope');
    if (!(KILL_SWITCH_SCOPES as readonly string[]).includes(scope)) {
      throw new Error(`--scope must be one of ${KILL_SWITCH_SCOPES.join(', ')}`);
    }
    const workspaceId = uuid('--workspace', v.get('--workspace'));
    const target = v.get('--target');
    return {
      action,
      scope: scope as KillSwitchScope,
      ...(workspaceId ? { workspaceId } : {}),
      ...(target ? { target } : {}),
      reason: required(v, '--reason'),
      actor: required(v, '--actor'),
    };
  }
  throw new Error('admin:kill-switch needs set, clear or list');
}

export interface StandingCommand {
  workspaceId: string;
  standing: SendingStanding;
  reason: string;
  actor: string;
}

/** Parses `admin:standing ...`. */
export function parseStandingArgs(argv: readonly string[]): StandingCommand {
  const v = parseOptions(argv, ['--workspace', '--standing', '--reason', '--actor']);
  const standing = required(v, '--standing');
  if (!(SENDING_STANDINGS as readonly string[]).includes(standing)) {
    throw new Error(`--standing must be one of ${SENDING_STANDINGS.join(', ')}`);
  }
  return {
    workspaceId: uuid('--workspace', required(v, '--workspace'))!,
    standing: standing as SendingStanding,
    reason: required(v, '--reason'),
    actor: required(v, '--actor'),
  };
}

export interface InboundCommand {
  messageId: string;
  kind: FakeInboundKind;
}

/** Parses `dev:inbound --message <uuid> --kind <kind>`. */
export function parseInboundArgs(argv: readonly string[]): InboundCommand {
  const v = parseOptions(argv, ['--message', '--kind']);
  const kind = required(v, '--kind');
  if (!(FAKE_INBOUND_KINDS as readonly string[]).includes(kind)) {
    throw new Error(`--kind must be one of ${FAKE_INBOUND_KINDS.join(', ')}`);
  }
  return {
    messageId: uuid('--message', required(v, '--message'))!,
    kind: kind as FakeInboundKind,
  };
}

/** Parses `dev:billing <action> --workspace <uuid>`. */
export function parseBillingArgs(argv: readonly string[]): {
  action: DevBillingAction;
  workspaceId: string;
} {
  const [action, ...rest] = argv;
  if (!(DEV_BILLING_ACTIONS as readonly string[]).includes(action ?? '')) {
    throw new Error(`dev:billing needs one of ${DEV_BILLING_ACTIONS.join(', ')}`);
  }
  const v = parseOptions(rest, ['--workspace']);
  return {
    action: action as DevBillingAction,
    workspaceId: uuid('--workspace', required(v, '--workspace'))!,
  };
}

type Parsed =
  | { command: 'compliance:reapply-erasures'; args: ReapplyArgs }
  | { command: 'admin:kill-switch'; args: KillSwitchCommand }
  | { command: 'admin:standing'; args: StandingCommand }
  | { command: 'admin:mfa-reset'; args: { user: string } }
  | { command: 'dev:inbound'; args: InboundCommand }
  | { command: 'dev:billing'; args: ReturnType<typeof parseBillingArgs> };

function parse(command: string | undefined, rest: readonly string[]): Parsed | null {
  switch (command) {
    case 'compliance:reapply-erasures':
      return { command, args: parseReapplyArgs(rest) };
    case 'admin:kill-switch':
      return { command, args: parseKillSwitchArgs(rest) };
    case 'admin:standing':
      return { command, args: parseStandingArgs(rest) };
    case 'admin:mfa-reset':
      return { command, args: { user: required(parseOptions(rest, ['--user']), '--user') } };
    case 'dev:inbound':
      return { command, args: parseInboundArgs(rest) };
    case 'dev:billing':
      return { command, args: parseBillingArgs(rest) };
    default:
      return null;
  }
}

/** The Super Admin named by --actor; the CLI refuses anyone else. */
async function superAdmin(prisma: PrismaService, email: string, flag = '--actor'): Promise<string> {
  const user = await prisma.user.findFirst({
    where: {
      emailNormalized: email.trim().toLowerCase(),
      deletedAt: null,
      platformRole: 'SUPER_ADMIN',
    },
    select: { id: true },
  });
  if (!user) throw new Error(`${flag} must be the email of a Super Admin user`);
  return user.id;
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  let parsed: Parsed | null;
  try {
    parsed = parse(command, rest);
  } catch (error) {
    process.stderr.write(`${(error as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (!parsed) {
    process.stderr.write(command ? `Unknown command ${command}\n\n${USAGE}` : USAGE);
    return 2;
  }
  const env = loadWorkerEnv(process.env);
  const app = await NestFactory.createApplicationContext(CliModule.forRoot(env), {
    logger: ['error', 'warn'],
  });
  const meta = { requestId: `cli_${Date.now()}` };
  try {
    let report: unknown;
    if (parsed.command === 'compliance:reapply-erasures') {
      report = await app.get(ErasureReapplyService).reapply(parsed.args);
    } else if (parsed.command === 'admin:kill-switch') {
      const switches = app.get(KillSwitchAdmin);
      const a = parsed.args;
      if (a.action === 'list') {
        report = await switches.list({ includeCleared: a.all });
      } else {
        const actor = await superAdmin(app.get(PrismaService), a.actor);
        report =
          a.action === 'set'
            ? await switches.set(
                {
                  scope: a.scope,
                  workspaceId: a.workspaceId ?? null,
                  target: a.target ?? null,
                  reason: a.reason,
                },
                actor,
                meta,
              )
            : await switches.clear(a.id, actor, meta);
      }
    } else if (parsed.command === 'dev:inbound') {
      const injected = await app
        .get(FakeInboundInjector)
        .inject(parsed.args.messageId, parsed.args.kind);
      if (!injected.mailboxSynced) {
        process.stderr.write(
          'Note: this mailbox has not synced yet; its first sync starts after this message, so it will not be read.\n',
        );
      }
      report = injected;
    } else if (parsed.command === 'dev:billing') {
      report = await app.get(FakeStripeDelivery).act(parsed.args.workspaceId, parsed.args.action);
    } else if (parsed.command === 'admin:mfa-reset') {
      const userId = await superAdmin(app.get(PrismaService), parsed.args.user, '--user');
      report = await app.get(MfaService).reset(userId, meta);
    } else {
      const a = parsed.args;
      const actor = await superAdmin(app.get(PrismaService), a.actor);
      report = await app.get(StandingAdmin).set(
        {
          workspaceId: a.workspaceId,
          standing: a.standing,
          reason: a.reason,
          actorUserId: actor,
        },
        meta,
      );
    }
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
