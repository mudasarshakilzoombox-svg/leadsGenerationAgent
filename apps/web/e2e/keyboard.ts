// Working a page with the keyboard alone (P6.2, WCAG 2.1.1, 2.1.2, 2.4.3, 2.4.7, 2.4.11). Nothing
// here clicks: controls are reached with Tab, and every stop on the way must show where it is.
import { expect, type Locator, type Page } from '@playwright/test';

/** Why the focused element cannot be seen as focused, or null when it can. */
const focusProblem = (page: Page) =>
  page.evaluate(() => {
    const e = document.activeElement as HTMLElement | null;
    if (!e || e === document.body || e.tagName === 'NEXTJS-PORTAL') return null;
    const name = `${e.tagName.toLowerCase()} "${(e.getAttribute('aria-label') ?? e.textContent ?? '').trim().slice(0, 40)}"`;
    const marked = (el: Element | null) => {
      if (!el) return false;
      const css = getComputedStyle(el);
      // A ring is a shadow without offset or blur, at least 1 px wide and not see-through.
      const ring = [
        ...css.boxShadow.matchAll(/(\w+\([^)]*\)) 0px 0px 0px ([\d.]+)px(?: inset)?(?:,|$)/g),
      ].some(([, color, spread]) => Number(spread) >= 1 && !/[,/] 0\)$/.test(color!));
      return ring || (css.outlineStyle !== 'none' && parseFloat(css.outlineWidth) >= 1);
    };
    // A dialog or a page region that only receives the focus is not a control.
    if (e.tabIndex < 0) return null;
    if (!marked(e) && !marked(e.parentElement)) return `${name}: no visible focus`;
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return `${name}: focused but not shown`;
    const inside = (x: number, y: number) => {
      const top = document.elementFromPoint(x, y);
      return Boolean(
        top && (e.contains(top) || top.contains(e) || top.closest('label')?.contains(e)),
      );
    };
    const xs = [0.1, 0.5, 0.9].map((k) => r.left + r.width * k);
    const ys = [0.15, 0.5, 0.85].map((k) => r.top + r.height * k);
    return xs.some((x) => ys.some((y) => inside(x, y))) ? null : `${name}: hidden behind something`;
  });

export class Keyboard {
  /** Stops without a visible focus, each named once. */
  readonly problems = new Set<string>();
  constructor(private readonly page: Page) {}

  async press(key: string): Promise<void> {
    await this.page.keyboard.press(key);
  }

  /** Tab (or Shift+Tab) until the control has the focus. */
  async to(target: Locator, { back = false, max = 90 } = {}): Promise<void> {
    await expect(target).toBeVisible();
    for (let i = 0; i <= max; i++) {
      // The seventh Tab may land while the page is still rendering: ask the element, not a list.
      if (await target.evaluate((e) => e === document.activeElement).catch(() => false)) return;
      await this.page.keyboard.press(back ? 'Shift+Tab' : 'Tab');
      let problem = await focusProblem(this.page);
      // The ring fades in: look again before calling it missing.
      for (let wait = 0; problem && wait < 5; wait++) {
        await this.page.waitForTimeout(80);
        problem = await focusProblem(this.page);
      }
      if (problem) this.problems.add(problem);
    }
    throw new Error(`Tab never reached ${target.toString()}`);
  }

  async type(target: Locator, text: string): Promise<void> {
    await this.to(target);
    await this.page.keyboard.press('Control+a');
    await this.page.keyboard.type(text);
  }

  async enter(target: Locator): Promise<void> {
    await this.to(target);
    await this.page.keyboard.press('Enter');
  }

  /** Tab stays inside an open dialog. */
  async staysIn(dialog: Locator, presses = 25): Promise<void> {
    for (let i = 0; i < presses; i++) {
      await this.page.keyboard.press('Tab');
      expect(
        await dialog.evaluate((d) => d.contains(document.activeElement)),
        'the focus left the dialog',
      ).toBe(true);
    }
  }

  /** At the end of a journey. */
  verify(): void {
    expect([...this.problems]).toEqual([]);
  }
}
