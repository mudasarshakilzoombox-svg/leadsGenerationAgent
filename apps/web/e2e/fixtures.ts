// Shared e2e fixtures: the seeded accounts (dev seed / CI seed) and helpers that keep every spec
// honest about console errors and horizontal overflow (PRD §10).
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test as base } from '@playwright/test';

export const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3300';

/** Saved session of the seeded Owner, written by auth.setup.ts (git-ignored). */
export const OWNER_STATE = 'e2e/.auth/owner.json';

export const SEED = {
  owner: 'olivia.owner@acme-growth.test',
  password: 'lga-local-dev-password',
  workspace: 'acme-growth',
} as const;

/** Signs in through the API (same cookies as the UI flow, much faster). */
export async function signIn(page: Page, email: string = SEED.owner): Promise<void> {
  const res = await page.request.post('/api/v1/auth/login', {
    data: { email, password: SEED.password },
    headers: { origin: new URL(BASE_URL).origin, 'x-requested-with': 'lga-web' },
  });
  expect(res.status(), `login for ${email}`).toBe(200);
}

export async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow, 'page scrolls sideways').toBeLessThanOrEqual(1);
}

/** Axe against WCAG 2.1 A/AA, failing on serious or critical violations (01-frontend §13). */
export async function expectAccessible(page: Page): Promise<void> {
  // A toast that is still fading in is paler than it will be: wait for it.
  await page
    .waitForFunction(
      () =>
        [...document.querySelectorAll('[data-sonner-toast][data-visible="true"]')].every(
          (t) => getComputedStyle(t).opacity === '1',
        ),
      undefined,
      { timeout: 5_000 },
    )
    .catch(() => undefined);
  const { violations } = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const blocking = violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => ({
      rule: v.id,
      impact: v.impact,
      help: v.help,
      nodes: v.nodes.slice(0, 5).map((n) => ({
        target: n.target.join(' '),
        html: n.html.slice(0, 160),
        why: n.failureSummary?.split('\n').slice(-1)[0],
      })),
    }));
  expect(blocking, 'serious or critical accessibility violations').toEqual([]);
}

/**
 * Fails the test when the page logs a console error or throws (checked after each test).
 * A test that provokes an error on purpose (e.g. a 401 for a wrong password) lists it in
 * `allowedConsole` first.
 */
export const test = base.extend<{ allowedConsole: RegExp[]; consoleErrors: string[] }>({
  allowedConsole: async ({}, use) => {
    await use([]);
  },
  consoleErrors: [
    async ({ page, allowedConsole }, use) => {
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
      page.on('console', (m) => {
        if (m.type() === 'error') errors.push(`console: ${m.text()}`);
      });
      await use(errors);
      const unexpected = errors.filter((e) => !allowedConsole.some((re) => re.test(e)));
      expect(unexpected, 'console errors').toEqual([]);
    },
    { auto: true },
  ],
});

export { expect };
