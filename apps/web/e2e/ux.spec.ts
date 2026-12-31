// The quality pass (P6.2, PRD §9 and §10, WCAG 2.2 AA): every screen of `screens.ts`, loaded once
// and then checked in place at three widths and in both themes. Layout and colours come from CSS
// only, so resizing the loaded page shows what a fresh load would.
//   UX_SHOTS=<dir>  also saves a full-page picture per screen, width and theme
//   UX_REPORT=<dir> writes the findings as JSON instead of stopping at the first screen
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { ADMIN_STATE } from './admin-console';
import { expect, OWNER_STATE, test } from './fixtures';
import { type Screen, SCREENS } from './screens';
import { UX_IDS_FILE } from './ux-records';

const WIDTHS = [
  { width: 360, height: 780 },
  { width: 768, height: 1024 },
  { width: 1280, height: 800 },
];
const WCAG = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

/** Nothing is loading any more and entrance animations have ended. */
async function settled(page: Page, screen: Screen): Promise<void> {
  // Buttons fade from disabled to enabled once the page's code runs.
  await page.waitForLoadState('networkidle');
  await page.locator('h1:visible, [role=dialog] h2:visible').first().waitFor();
  if (!screen.busy)
    await expect(page.locator('main [aria-busy="true"]').filter({ visible: true })).toHaveCount(0);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => a.finished.catch(() => undefined)),
    );
  });
}

async function axe(page: Page, only?: string): Promise<string[]> {
  const builder = new AxeBuilder({ page });
  const { violations } = await (
    only ? builder.withRules([only]) : builder.withTags(WCAG)
  ).analyze();
  return violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .flatMap((v) =>
      v.nodes
        .slice(0, 8)
        .map(
          (n) =>
            `${v.id}: ${n.target.join(' ')} | ${n.html.slice(0, 140)} | ${n.failureSummary?.split('\n')[1]?.trim() ?? ''}`,
        ),
    );
}

/**
 * Controls smaller than 44 × 44 px on a phone (PRD §10.3). A control may be drawn smaller when a
 * label or an `::after` area around it takes the tap. Links inside a sentence are exempt
 * (WCAG 2.5.8).
 */
async function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const MIN = 43.5;
    const out: string[] = [];
    const controls = document.querySelectorAll<HTMLElement>(
      'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab], [role=menuitem], [role=combobox], [role=switch]',
    );
    for (const el of controls) {
      if (el.closest('[inert], [aria-hidden=true], [data-sonner-toaster], nextjs-portal')) continue;
      const css = getComputedStyle(el);
      if (css.visibility === 'hidden' || css.pointerEvents === 'none') continue;
      const boxes = [el.getBoundingClientRect()];
      if (boxes[0]!.width <= 1 || boxes[0]!.height <= 1) continue; // hidden, or for screen readers
      if (el instanceof HTMLInputElement && ['checkbox', 'radio', 'file'].includes(el.type))
        for (const l of el.labels ?? []) boxes.push(l.getBoundingClientRect());
      const after = getComputedStyle(el, '::after');
      let width = Math.max(...boxes.map((b) => b.width));
      let height = Math.max(...boxes.map((b) => b.height));
      if (after.position === 'absolute' && after.content !== 'none') {
        width = Math.max(width, parseFloat(after.width) || 0);
        height = Math.max(height, parseFloat(after.height) || 0);
      }
      if (width >= MIN && height >= MIN) continue;
      if (el.tagName === 'A' && css.display === 'inline') {
        const around = el.parentElement?.textContent?.trim() ?? '';
        if (around.length > (el.textContent?.trim().length ?? 0)) continue;
      }
      const name = el.getAttribute('aria-label') ?? el.textContent?.trim().slice(0, 40) ?? '';
      out.push(
        `${el.tagName.toLowerCase()} "${name || el.id}" ${Math.round(width)}x${Math.round(height)} ${el.className.toString().slice(0, 90)}`,
      );
    }
    return out;
  });
}

async function overflow(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const extra = document.documentElement.scrollWidth - window.innerWidth;
    if (extra <= 1) return [];
    const wide = [...document.querySelectorAll<HTMLElement>('body *')]
      .filter((e) => e.getBoundingClientRect().right > window.innerWidth + 1)
      .slice(-3)
      .map((e) => `${e.tagName.toLowerCase()}.${e.className.toString().slice(0, 80)}`);
    return [`page is ${extra}px too wide: ${wide.join(' || ')}`];
  });
}

/** With text at 200%, buttons, tabs and headings still show all their words (WCAG 1.4.4). */
async function clippedText(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('button, [role=tab], h1, h2, h3, label')]
      .filter((e) => {
        const css = getComputedStyle(e);
        return (
          e.offsetWidth > 1 &&
          css.textOverflow !== 'ellipsis' &&
          css.overflowX !== 'visible' &&
          (e.scrollWidth > e.clientWidth + 2 || e.scrollHeight > e.clientHeight + 4)
        );
      })
      .map((e) => `clipped at 200%: ${e.tagName.toLowerCase()} "${e.textContent?.slice(0, 40)}"`),
  );
}

async function check(page: Page, screen: Screen): Promise<Record<string, string[]>> {
  const found: Record<string, string[]> = {};
  const add = (where: string, list: string[]) => {
    if (list.length) found[where] = [...(found[where] ?? []), ...list];
  };
  const shots = process.env.UX_SHOTS;
  const picture = async (name: string) => {
    if (!shots) return;
    mkdirSync(shots, { recursive: true });
    await page.screenshot({
      path: `${shots}/${screen.id}-${name}.jpg`,
      type: 'jpeg',
      quality: 70,
      fullPage: true,
    });
  };
  const sizes = WIDTHS.filter((w) => w.width >= (screen.minWidth ?? 0));
  if (screen.minWidth === 1024) sizes.unshift({ width: 1024, height: 768 });
  for (const size of sizes) {
    await page.setViewportSize(size);
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
    await settled(page, screen);
    add(`${size.width}`, await overflow(page));
    if (size.width === 360) add('360', await smallTargets(page));
    add(`${size.width}`, await axe(page));
    await picture(`${size.width}`);
    // Only colours differ in the dark theme.
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('html')).toHaveClass(/dark/);
    add(`${size.width} dark`, await axe(page, 'color-contrast'));
    await picture(`${size.width}-dark`);
  }
  // Text at 200%: the browser's own font size setting, so breakpoints move with the text.
  const cdp = await page.context().newCDPSession(page);
  await page.emulateMedia({ colorScheme: 'light' });
  await cdp.send('Page.setFontSizes', { fontSizes: { standard: 32, fixed: 26 } });
  add('200% text', [...(await overflow(page)), ...(await clippedText(page))]);
  await picture('text-200');
  return found;
}

test.describe.configure({ mode: 'parallel' });

for (const viewer of ['anyone', 'owner', 'admin'] as const) {
  test.describe(viewer, () => {
    if (viewer !== 'anyone')
      test.use({ storageState: viewer === 'owner' ? OWNER_STATE : ADMIN_STATE });
    for (const screen of SCREENS.filter((s) => s.viewer === viewer)) {
      test(screen.id, async ({ page, allowedConsole }) => {
        // axe alone needs half a minute per width for the longest form on a slow computer.
        test.setTimeout(240_000);
        allowedConsole.push(...(screen.allow ?? []));
        const ids = JSON.parse(readFileSync(UX_IDS_FILE, 'utf8')) as Record<string, string>;
        await page.setViewportSize(
          screen.minWidth ? { width: 1280, height: 800 } : { width: 360, height: 780 },
        );
        await page.goto(screen.path.replace(/\{(\w+)\}/g, (_, k: string) => ids[k]!));
        if (screen.redirectsTo) return expect(page).toHaveURL(screen.redirectsTo);
        await settled(page, screen);
        await screen.open?.(page);
        const found = await check(page, screen);
        if (process.env.UX_REPORT) {
          mkdirSync(process.env.UX_REPORT, { recursive: true });
          writeFileSync(
            `${process.env.UX_REPORT}/${screen.id}.json`,
            JSON.stringify(found, null, 1),
          );
        } else expect(found).toEqual({});
      });
    }
  });
}
