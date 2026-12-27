import { PLANS } from '@lga/contracts';
import { describe, expect, it } from 'vitest';
import {
  annualSavingPercent,
  buildMailto,
  creditPacks,
  credits,
  formatUsd,
  monthlyPrice,
} from './site-lib';

describe('pricing helpers', () => {
  it('formats cents as dollars without trailing zeros on whole amounts', () => {
    expect(formatUsd(4_900)).toBe('$49');
    expect(formatUsd(23_900)).toBe('$239');
    expect(formatUsd(150)).toBe('$1.50');
  });

  it('reads plan prices from the catalog', () => {
    expect(monthlyPrice('trial', 'monthly')).toBeNull();
    expect(monthlyPrice('starter', 'monthly')).toBe(PLANS.starter.prices.monthly);
    expect(monthlyPrice('growth', 'annual')).toBe(PLANS.growth.prices.annualPerMonth);
  });

  it('never overstates the annual saving', () => {
    const saving = annualSavingPercent();
    for (const plan of [PLANS.starter, PLANS.growth, PLANS.agency]) {
      expect(1 - plan.prices.annualPerMonth / plan.prices.monthly).toBeGreaterThanOrEqual(
        saving / 100,
      );
    }
    expect(saving).toBeGreaterThan(0);
  });

  it('shows credit costs and pack prices per credit', () => {
    expect(credits(1_000)).toBe('1');
    expect(credits(200)).toBe('0.2');
    expect(creditPacks()[0]).toMatchObject({ credits: 1_000, perCredit: '$0.015' });
  });
});

describe('buildMailto', () => {
  it('fills subject and body and keeps the signature', () => {
    const href = buildMailto({
      to: 'hello@example.com',
      subject: 'Plans and pricing',
      name: 'Sam Lee',
      email: 'sam@routewise.example',
      company: 'Routewise',
      message: 'Do you offer annual billing?',
    });
    expect(href.startsWith('mailto:hello@example.com?subject=Plans%20and%20pricing&body=')).toBe(
      true,
    );
    const body = decodeURIComponent(href.split('body=')[1]!);
    expect(body).toBe(
      'Do you offer annual billing?\r\n\r\n--\r\nSam Lee\r\nsam@routewise.example\r\nRoutewise',
    );
  });

  it('cannot add recipients or headers through the visitor text', () => {
    const href = buildMailto({
      to: 'hello@example.com',
      subject: 'Hi\r\nBcc: other@example.com',
      name: 'A&cc=x@example.com',
      email: 'a@example.com',
      message: 'x?bcc=y@example.com&subject=z',
    });
    const [, query] = href.split('?');
    const params = new URLSearchParams(query);
    expect([...params.keys()]).toEqual(['subject', 'body']);
    expect(params.get('subject')).toBe('Hi Bcc: other@example.com');
    expect(href).not.toMatch(/[\r\n]/);
  });
});
