// Gate 3 chaos run (ROADMAP Phase 3 exit, ADR-0023, ADR-0060; runbook infra/runbooks/gate3-chaos.md).
// Fake mode only. Seeds a chaos workspace, starts the built worker, kills it hard at random moments
// mid-send (optionally obliterating the send queues, like a Valkey loss), then lets one worker run
// until the reconcilers have recovered everything, and checks for duplicates in the database and
// in the fake mailboxes' Sent folders. Halfway through, answers land in the fake inboxes (replies,
// out-of-office, auto-replies, DSNs, mailto unsubscribes; ADR-0063), so later kills hit inbox
// syncs too; the check then also requires no send after a reply, unsubscribe or out-of-office,
// every answer stored once, and hard bounces suppressed.
//
//   pnpm --filter @lga/worker... build        # once: the worker and its packages
//   node infra/scripts/gate3-chaos.mjs [--leads 60] [--mailboxes 3] [--rounds 6] [--drop-queues]
//       [--latency 400] [--min-up 20] [--max-up 70] [--settle-minutes 30] [--keep]
//       [--inject-fraction 0.3]   (0 turns the inbound phase off)
//
// Each worker is killed a random 20–70 s after it is ready (its health server answers), long
// enough for the tick (every 60 s; a killed tick's lock expires after 55 s) to schedule sends.
//
// Stop `pnpm dev`'s worker first (it would send for the chaos workspace too and is never killed).
// Exit code 0 = no duplicate and everything recovered; 1 = a duplicate or work left over.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

const root = path.resolve(import.meta.dirname, '../..');
const workerDir = path.join(root, 'apps/worker');
if (existsSync(path.join(root, '.env'))) {
  const before = { ...process.env };
  process.loadEnvFile(path.join(root, '.env'));
  Object.assign(process.env, before);
}

const { values } = parseArgs({
  options: {
    leads: { type: 'string', default: '60' },
    mailboxes: { type: 'string', default: '3' },
    rounds: { type: 'string', default: '6' },
    latency: { type: 'string', default: '400' },
    'min-up': { type: 'string', default: '20' },
    'max-up': { type: 'string', default: '70' },
    'settle-minutes': { type: 'string', default: '30' },
    'inject-fraction': { type: 'string', default: '0.3' },
    'drop-queues': { type: 'boolean', default: false },
    keep: { type: 'boolean', default: false },
    'allow-dev-worker': { type: 'boolean', default: false },
  },
});

// Not 4190: that is ManageSieve, on fetch's blocked-port list.
const CHAOS_HEALTH_PORT = '4180';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (msg) => console.log(`[gate3] ${new Date().toISOString().slice(11, 19)} ${msg}`);

if ((process.env.INTEGRATIONS_MODE ?? 'fake') !== 'fake') {
  console.error('INTEGRATIONS_MODE must be fake for the chaos run.');
  process.exit(2);
}
for (const file of ['dist/main.js', 'dist/scripts/gate3-chaos.js']) {
  if (!existsSync(path.join(workerDir, file))) {
    console.error(`apps/worker/${file} is missing: run pnpm --filter @lga/worker... build`);
    process.exit(2);
  }
}

const devPort = process.env.WORKER_HEALTH_PORT ?? '4100';
const devWorkerUp = await fetch(`http://127.0.0.1:${devPort}/health`, {
  signal: AbortSignal.timeout(2000),
})
  .then(() => true)
  .catch(() => false);
if (devWorkerUp && !values['allow-dev-worker']) {
  console.error(
    `A worker answers on :${devPort}. Stop it (pnpm dev:stop) or pass --allow-dev-worker.`,
  );
  process.exit(2);
}

const childEnv = {
  ...process.env,
  INTEGRATIONS_MODE: 'fake',
  OUTREACH_SENDING: 'on',
  FAKE_MAILBOX_LATENCY_MS: values.latency,
  WORKER_HEALTH_PORT: CHAOS_HEALTH_PORT,
  LOG_LEVEL: process.env.GATE3_LOG_LEVEL ?? 'warn',
};

/** Runs a helper command; returns its stdout (throws on a non-zero exit unless allowed). */
function helper(args, { allowFailure = false } = {}) {
  const res = spawnSync(
    process.execPath,
    ['--enable-source-maps', 'dist/scripts/gate3-chaos.js', ...args],
    { cwd: workerDir, env: childEnv, encoding: 'utf8' },
  );
  if (res.status !== 0 && !(allowFailure && res.status === 1)) {
    process.stderr.write(res.stderr);
    throw new Error(`gate3-chaos.js ${args[0]} exited ${res.status}`);
  }
  return { out: res.stdout, status: res.status };
}

function report(workspaceId) {
  const { out, status } = helper(['check', '--workspace', workspaceId], { allowFailure: true });
  const line = out.split('\n').find((l) => l.startsWith('REPORT '));
  return { ok: status === 0, data: line ? JSON.parse(line.slice(7)) : null };
}

// The workers' logs (ids only, no PII) go to one file, appended across restarts.
const workerLog = path.join(tmpdir(), `lga-gate3-worker-${Date.now()}.log`);

function startWorker() {
  const out = openSync(workerLog, 'a');
  const child = spawn(process.execPath, ['--enable-source-maps', 'dist/main.js'], {
    cwd: workerDir,
    env: childEnv,
    stdio: ['ignore', out, out],
  });
  return child;
}

/** Resolves once the worker's health server answers (it listens after the app is up). */
async function waitReady(child, timeoutMs = 240_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until && child.exitCode === null) {
    const up = await fetch(`http://127.0.0.1:${CHAOS_HEALTH_PORT}/health/live`, {
      signal: AbortSignal.timeout(1000),
    })
      .then((r) => r.status < 500)
      .catch(() => false);
    if (up) return;
    await sleep(500);
  }
  throw new Error(`the chaos worker did not start; see ${workerLog}`);
}

async function killHard(child) {
  if (child.exitCode !== null) return;
  const exited = new Promise((r) => child.once('exit', r));
  if (process.platform === 'win32') {
    execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill('SIGKILL');
  }
  await exited;
}

const seeded = helper(['seed', '--leads', values.leads, '--mailboxes', values.mailboxes]).out;
const workspaceId = seeded.match(/^WORKSPACE (\S+)$/m)?.[1];
if (!workspaceId) throw new Error('seed printed no workspace id');
log(`seeded workspace ${workspaceId}: ${values.leads} leads × 2 steps; worker log ${workerLog}`);

const injectFraction = Number(values['inject-fraction']);
const injectRound = Math.max(1, Math.ceil(Number(values.rounds) / 2));
let injected = 0;
/** Leads in these states are done for the run (PAUSED: out-of-office until a later day). */
const SETTLED = new Set(['COMPLETED', 'REPLIED', 'BOUNCED', 'UNSUBSCRIBED', 'STOPPED', 'PAUSED']);
const isSettled = (d) =>
  d &&
  d.messages.sending === 0 &&
  Object.keys(d.recipients).every((s) => SETTLED.has(s)) &&
  (d.inbound?.total ?? 0) >= injected &&
  (injected > 0 || d.campaign === 'COMPLETED');

const minUp = Number(values['min-up']) * 1000;
const maxUp = Number(values['max-up']) * 1000;
let ok = false;
try {
  for (let round = 1; round <= Number(values.rounds); round++) {
    const worker = startWorker();
    await waitReady(worker).catch(async (error) => {
      await killHard(worker);
      throw error;
    });
    const up = minUp + Math.floor(Math.random() * (maxUp - minUp));
    await sleep(up);
    await killHard(worker);
    let note = '';
    if (values['drop-queues'] && round % 2 === 1) {
      helper(['drop-queues']);
      note = ', queues obliterated';
    }
    if (injectFraction > 0 && round === injectRound) {
      const out = helper([
        'inject',
        '--workspace',
        workspaceId,
        '--fraction',
        String(injectFraction),
      ]).out;
      const line = out.split('\n').find((l) => l.startsWith('INJECTED '));
      const counts = line ? JSON.parse(line.slice(9)) : { total: 0 };
      injected = counts.total;
      note += `, ${injected} answers injected ${JSON.stringify(counts)}`;
    }
    const r = report(workspaceId);
    log(`round ${round}: killed ${up} ms after ready${note} → ${JSON.stringify(r.data?.messages)}`);
  }

  log(`recovery: one worker until everything settles (≤ ${values['settle-minutes']} min)`);
  const worker = startWorker();
  const deadline = Date.now() + Number(values['settle-minutes']) * 60_000;
  let last;
  try {
    while (Date.now() < deadline) {
      await sleep(30_000);
      last = report(workspaceId);
      const d = last.data;
      log(
        `progress: ${JSON.stringify({ recipients: d?.recipients, messages: d?.messages, inbound: d?.inbound })}`,
      );
      if (isSettled(d) || !last.ok) break;
    }
  } finally {
    await killHard(worker);
  }
  const final = report(workspaceId);
  const d = final.data;
  const settled = isSettled(d);
  ok = final.ok && Boolean(settled);
  console.log(JSON.stringify(d, null, 2));
  log(
    ok
      ? 'PASS: no duplicates, every send recovered, every answer applied'
      : `FAIL: ${final.ok ? 'work left over' : 'a duplicate, a lost send, a send after a stop or an unsuppressed hard bounce'}`,
  );
} finally {
  if (values.keep) log(`kept workspace ${workspaceId}`);
  else helper(['cleanup', '--workspace', workspaceId]);
}
process.exit(ok ? 0 : 1);
