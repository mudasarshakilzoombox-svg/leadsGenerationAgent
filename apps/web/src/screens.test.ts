import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SCREENS } from '../e2e/screens';

const app = path.resolve(import.meta.dirname, 'app');
const routes = readdirSync(app, { recursive: true, encoding: 'utf8' })
  .map((f) => f.replaceAll('\\', '/'))
  .filter((f) => f.endsWith('page.tsx'))
  .map((f) => `/${f.replace(/\(\w+\)\//g, '').replace(/\/?page\.tsx$/, '')}`);

describe('the screen list of the quality pass (P6.2)', () => {
  it('covers every page and names no page that is gone', () => {
    expect(routes.length).toBeGreaterThan(50);
    const listed = new Set(SCREENS.map((s) => s.route));
    expect(routes.filter((r) => !listed.has(r))).toEqual([]);
    expect([...listed].filter((r) => !routes.includes(r))).toEqual(['/not-found']);
  });

  it('gives every screen its own id', () => {
    expect(new Set(SCREENS.map((s) => s.id)).size).toBe(SCREENS.length);
  });
});
