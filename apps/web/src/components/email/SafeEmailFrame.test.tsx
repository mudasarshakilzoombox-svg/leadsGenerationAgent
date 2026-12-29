// @vitest-environment jsdom
// TM-04: the second wall around sanitised email HTML (01-frontend §10).
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { emailDocument, SafeEmailFrame } from './SafeEmailFrame';

afterEach(cleanup);
const frame = (images: boolean) => {
  render(<SafeEmailFrame html="<p>Hi</p><script>x()</script>" images={images} title="Message" />);
  return screen.getByTitle<HTMLIFrameElement>('Message');
};

describe('SafeEmailFrame', () => {
  it('has a sandbox without a single permission', () => {
    const el = frame(false);
    expect(el.getAttribute('sandbox')).toBe('');
    expect(el.getAttribute('src')).toBeNull();
    expect(el.getAttribute('referrerpolicy')).toBe('no-referrer');
    // The markup lives in the frame only.
    expect(document.querySelector('script')).toBeNull();
  });

  it('blocks everything by policy, and remote images until they were asked for', () => {
    const closed = emailDocument('<p>Hi</p>', false);
    expect(closed).toContain("default-src 'none'; img-src data:; style-src 'unsafe-inline'");
    // The policy comes before anything of the sender.
    expect(closed.indexOf('Content-Security-Policy')).toBeLessThan(closed.indexOf('<p>Hi</p>'));
    const open = emailDocument('<p>Hi</p>', true);
    expect(open).toContain("default-src 'none'; img-src data: https:; style-src 'unsafe-inline'");
    expect(open).not.toContain('script-src');
  });
});
