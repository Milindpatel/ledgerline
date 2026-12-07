import { DomainError } from './errors.js';

/** Largest value that fits in a Postgres BIGINT. */
export const MAX_MINOR_UNITS = 9_223_372_036_854_775_807n;

const AMOUNT_RE = /^[0-9]{1,19}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

/**
 * Parse a strictly positive amount expressed in minor units (e.g. cents).
 * Accepts a decimal-digit string or a safe integer. Never floats.
 */
export function parsePositiveAmount(input: unknown, field = 'amount'): bigint {
  let raw: string;
  if (typeof input === 'string') raw = input;
  else if (typeof input === 'number' && Number.isSafeInteger(input)) raw = String(input);
  else
    throw new DomainError('VALIDATION_ERROR', `${field} must be an integer string of minor units`);

  if (!AMOUNT_RE.test(raw)) {
    throw new DomainError('VALIDATION_ERROR', `${field} must be a positive integer of minor units`);
  }
  const value = BigInt(raw);
  if (value <= 0n) throw new DomainError('VALIDATION_ERROR', `${field} must be greater than zero`);
  if (value > MAX_MINOR_UNITS) throw new DomainError('VALIDATION_ERROR', `${field} is too large`);
  return value;
}

export function assertCurrency(code: string): string {
  if (!CURRENCY_RE.test(code)) {
    throw new DomainError('VALIDATION_ERROR', `currency must be a 3-letter ISO 4217 code`);
  }
  return code;
}

/** Format minor units for humans, e.g. formatMinor(123456n, 'USD') -> "1,234.56 USD". */
export function formatMinor(amount: bigint, currency: string, exponent = 2): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const s = abs.toString().padStart(exponent + 1, '0');
  const whole = s.slice(0, s.length - exponent).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const frac = exponent > 0 ? `.${s.slice(-exponent)}` : '';
  return `${negative ? '-' : ''}${whole}${frac} ${currency}`;
}
