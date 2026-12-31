#!/usr/bin/env node
// LCP and interaction time of the dashboard and the inbox on a simulated mid-range phone (P6.2,
// 01-frontend §12): slow 4G (1.6 Mbps, 150 ms) and a CPU slowed down to the speed of such a phone.
// A fixed slowdown would measure this computer: a laptop that is busy or saving power is already
// as slow as a phone. So the CPU is measured first, with Lighthouse's BenchmarkIndex (a mid-range
// phone scores 125 to 800). Needs the built stack and a session from `pnpm e2e --project=setup`.
// Takes about a minute. Not a CI gate: shared runners vary too much.
//   node e2e/speed.mjs [runs]        (from apps/web)
import { chromium, devices } from '@playwright/test';

const base = process.env.E2E_BASE_URL ?? 'http://localhost:3300';
const runs = Number(process.argv[2] ?? 5);
const PAGES = [
  { name: 'Dashboard', path: '/acme-growth', tap: /^Notifications/ },
  { name: 'Inbox', path: '/acme-growth/inbox', tap: /^All$/ },
];
const median = (list) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

/** Lighthouse's BenchmarkIndex: string building (garbage collection) and array copying. */
const benchmark = () => {
  const strings = () => {
    const start = performance.now();
    let n = 0;
    while (performance.now() - start < 500) {
      let s = '';
      for (let j = 0; j < 10_000; j++) s += 'a';
      if (s.length === 1) throw new Error('never');
      n++;
    }
    return n / 10 / ((performance.now() - start) / 1000);
  };
  const arrays = () => {
    const a = Array.from({ length: 100_000 }, (_, i) => i);
    const b = [...a];
    const start = performance.now();
    let n = 0;
    while (n % 10 !== 0 || performance.now() - start < 500) {
      const [from, to] = n % 2 ? [b, a] : [a, b];
      for (let j = 0; j < from.length; j++) to[j] = from[j];
      n++;
    }
    return n / 10 / ((performance.now() - start) / 1000);
  };
  return Math.round((strings() + arrays()) / 2);
};
const PHONE = 460;

const browser = await chromium.launch();
/** How much to slow this computer down right now; it changes with load and temperature. */
async function slowdown() {
  const page = await browser.newPage();
  const index = await page.evaluate(benchmark);
  await page.close();
  return { index, rate: Math.max(1, Math.round((index / PHONE) * 10) / 10) };
}
let slow = false;
for (const target of PAGES) {
  const lcp = [];
  const inp = [];
  const cpu = [];
  for (let i = 0; i < runs; i++) {
    const { index, rate } = await slowdown();
    cpu.push(`${index}/${rate}`);
    const context = await browser.newContext({
      ...devices['Pixel 7'],
      storageState: 'e2e/.auth/owner.json',
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 150,
      downloadThroughput: (1.6 * 1024 * 1024) / 8,
      uploadThroughput: (750 * 1024) / 8,
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    await page.addInitScript(() => {
      window.__lcp = 0;
      window.__events = [];
      new PerformanceObserver((l) => {
        for (const e of l.getEntries()) window.__lcp = e.startTime;
      }).observe({ type: 'largest-contentful-paint', buffered: true });
      new PerformanceObserver((l) => {
        for (const e of l.getEntries()) if (e.interactionId) window.__events.push(e.duration);
      }).observe({ type: 'event', buffered: true, durationThreshold: 16 });
    });
    await page.goto(base + target.path, { waitUntil: 'networkidle' });
    lcp.push(await page.evaluate(() => window.__lcp));
    // Once the page is idle, as for a person who has read the screen.
    await page.waitForTimeout(1500);
    await page.getByRole('button', { name: target.tap }).filter({ visible: true }).first().tap();
    await page.waitForTimeout(700);
    inp.push(await page.evaluate(() => Math.max(0, ...window.__events)));
    await context.close();
  }
  const row = { lcp: median(lcp), inp: median(inp) };
  if (row.lcp >= 2500 || row.inp >= 200) slow = true;
  process.stdout.write(
    `${target.name.padEnd(10)} LCP ${(row.lcp / 1000).toFixed(2)} s (limit 2.5)   interaction ${Math.round(row.inp)} ms (limit 200)   runs ${lcp.map((v) => (v / 1000).toFixed(1)).join(' ')}   cpu index/slowdown ${cpu.join(' ')}\n`,
  );
}
await browser.close();
process.exitCode = slow ? 1 : 0;
