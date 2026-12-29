import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { proxy } from './proxy';

const images = (path: string) =>
  proxy(new NextRequest(`https://app.example${path}`))
    .headers.get('content-security-policy')!
    .split('; ')
    .find((d) => d.startsWith('img-src'));

describe('the image policy of a page (01-frontend §10, §11)', () => {
  it('allows remote images only on the inbox page that asked for them', () => {
    expect(images('/acme/inbox?c=1&images=2')).toBe("img-src 'self' data: blob: https:");
    for (const path of [
      '/acme/inbox?c=1',
      '/acme/contacts?images=2',
      '/acme/inbox/x?images=2',
      '/',
    ])
      expect(images(path), path).toBe("img-src 'self' data: blob:");
  });
});
