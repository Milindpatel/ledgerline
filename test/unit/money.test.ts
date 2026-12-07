import { describe, expect, it } from 'vitest';
import { DomainError } from '../../src/domain/errors.js';
import { assertCurrency, formatMinor, parsePositiveAmount } from '../../src/domain/money.js';

describe('parsePositiveAmount', () => {
  it('accepts digit strings and safe integers', () => {
    expect(parsePositiveAmount('1250')).toBe(1250n);
    expect(parsePositiveAmount(99)).toBe(99n);
    expect(parsePositiveAmount('9223372036854775807')).toBe(9223372036854775807n);
  });

  it.each([['0'], ['-5'], ['1.5'], ['abc'], [''], ['9223372036854775808'], [1.5], [null], [-1]])(
    'rejects %j',
    (input) => {
      expect(() => parsePositiveAmount(input)).toThrow(DomainError);
    },
  );
});

describe('assertCurrency', () => {
  it('accepts ISO codes and rejects others', () => {
    expect(assertCurrency('USD')).toBe('USD');
    expect(() => assertCurrency('usd')).toThrow(DomainError);
    expect(() => assertCurrency('US')).toThrow(DomainError);
  });
});

describe('formatMinor', () => {
  it('formats with thousands separators and sign', () => {
    expect(formatMinor(123456n, 'USD')).toBe('1,234.56 USD');
    expect(formatMinor(-5n, 'EUR')).toBe('-0.05 EUR');
    expect(formatMinor(100n, 'JPY', 0)).toBe('100 JPY');
  });
});
