// WCAG AA contrast of the design tokens in both themes (PRD §10.4, ADR-0072): 4.5:1 for text,
// 3:1 for the outline of a control and for the focus ring. axe cannot see the last two.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(
  path.resolve(import.meta.dirname, '../../../packages/ui/src/styles/globals.css'),
  'utf8',
);

type Rgb = [number, number, number];

/** OKLCH to linear sRGB (Björn Ottosson's matrices), clipped to the gamut. */
function oklch(L: number, C: number, H: number): Rgb {
  const a = C * Math.cos((H * Math.PI) / 180);
  const b = C * Math.sin((H * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((x) => Math.min(1, Math.max(0, x))) as Rgb;
}

function tokens(selector: string): Record<string, Rgb> {
  const start = css.indexOf(`\n${selector} {`);
  const block = css.slice(start, css.indexOf('\n}', start));
  return Object.fromEntries(
    [...block.matchAll(/--([\w-]+): oklch\(([\d.]+) ([\d.]+) ([\d.]+)\);/g)].map((m) => [
      m[1]!,
      oklch(Number(m[2]), Number(m[3]), Number(m[4])),
    ]),
  );
}

const luminance = ([r, g, b]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
function contrast(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

const SURFACES = ['background', 'card', 'popover'];
const TEXT: Array<[string, string[]]> = [
  ['foreground', [...SURFACES, 'muted', 'accent']],
  ['muted-foreground', [...SURFACES, 'muted', 'accent']],
  ['primary-foreground', ['primary']],
  ['brand-text', [...SURFACES, 'brand-soft', 'muted']],
  ['success-text', [...SURFACES, 'muted']],
  ['warning-text', [...SURFACES, 'muted']],
  ['destructive-text', [...SURFACES, 'muted']],
  ['sidebar-foreground', ['sidebar', 'sidebar-accent']],
];
const PARTS: Array<[string, string[]]> = [
  ['control', SURFACES],
  ['ring', SURFACES],
  ['brand', SURFACES],
  ['warning', SURFACES],
];

describe.each([
  ['light', ':root'],
  ['dark', '.dark'],
])('%s theme', (_, selector) => {
  const t = tokens(selector);
  it.each(TEXT)('%s is readable text', (name, on) => {
    for (const surface of on)
      expect(contrast(t[name]!, t[surface]!), `${name} on ${surface}`).toBeGreaterThanOrEqual(4.5);
  });
  it.each(PARTS)('%s stands out as a line or a mark', (name, on) => {
    for (const surface of on)
      expect(contrast(t[name]!, t[surface]!), `${name} on ${surface}`).toBeGreaterThanOrEqual(3);
  });
});
