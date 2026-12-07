import { describe, expect, it } from 'vitest';
import { idempotencyKey, parseIfMatch } from '../../src/http/schemas.js';
import { backoffDelayMs } from '../../src/outbox/backoff.js';
import { signPayload, verifySignature } from '../../src/outbox/signing.js';
import { canonicalJson, requestHash } from '../../src/services/idempotency.js';
import { decodeCursor, encodeCursor } from '../../src/services/ledgerService.js';

describe('canonicalJson / requestHash', () => {
  it('is insensitive to key order and undefined fields', () => {
    expect(canonicalJson({ b: 1, a: [{ y: 2, x: 1 }], c: undefined })).toBe(
      '{"a":[{"x":1,"y":2}],"b":1}',
    );
    expect(requestHash('POST /x', { a: 1, b: 2 })).toBe(requestHash('POST /x', { b: 2, a: 1 }));
    expect(requestHash('POST /x', { a: 1 })).not.toBe(requestHash('POST /y', { a: 1 }));
  });
});

describe('backoffDelayMs', () => {
  it('grows exponentially and is capped', () => {
    const max = { random: () => 0.999999 };
    expect(backoffDelayMs(1, { baseMs: 1000, ...max })).toBeLessThanOrEqual(1000);
    expect(backoffDelayMs(4, { baseMs: 1000, ...max })).toBeGreaterThan(7000);
    expect(backoffDelayMs(50, { baseMs: 1000, capMs: 60_000, ...max })).toBeLessThanOrEqual(60_000);
  });

  it('never goes below the base interval', () => {
    expect(backoffDelayMs(5, { baseMs: 1000, random: () => 0 })).toBe(1000);
  });
});

describe('webhook signatures', () => {
  it('round-trips and rejects tampering or stale timestamps', () => {
    const now = 1_700_000_000;
    const header = signPayload('whsec_test', '{"a":1}', now);
    expect(verifySignature('whsec_test', '{"a":1}', header, now)).toBe(true);
    expect(verifySignature('whsec_test', '{"a":2}', header, now)).toBe(false);
    expect(verifySignature('other', '{"a":1}', header, now)).toBe(false);
    expect(verifySignature('whsec_test', '{"a":1}', header, now + 3600)).toBe(false);
    expect(verifySignature('whsec_test', '{"a":1}', 'garbage', now)).toBe(false);
  });
});

describe('header parsing', () => {
  it('parses If-Match versions', () => {
    expect(parseIfMatch('"3"')).toBe(3);
    expect(parseIfMatch('W/"7"')).toBe(7);
    expect(() => parseIfMatch(undefined)).toThrow(
      expect.objectContaining({ code: 'PRECONDITION_REQUIRED' }),
    );
    expect(() => parseIfMatch('"abc"')).toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
  });

  it('validates idempotency keys', () => {
    expect(idempotencyKey(undefined)).toBeUndefined();
    expect(idempotencyKey('order-12345')).toBe('order-12345');
    expect(() => idempotencyKey('short')).toThrow();
    expect(() => idempotencyKey('has spaces in it')).toThrow();
  });

  it('round-trips pagination cursors and rejects junk', () => {
    const id = '7d3c1a5e-8d2f-4b8e-9c1a-0b9d2f3e4a5b';
    const c = encodeCursor('2026-01-01T00:00:00.000Z', id);
    expect(decodeCursor(c)).toEqual({ effectiveAt: '2026-01-01T00:00:00.000Z', id });
    expect(() => decodeCursor('not-a-cursor')).toThrow(
      expect.objectContaining({ code: 'VALIDATION_ERROR' }),
    );
  });
});
