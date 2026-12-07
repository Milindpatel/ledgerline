import { createHash } from 'node:crypto';
import type { Queryable } from '../db/pool.js';
import { DomainError } from '../domain/errors.js';

export interface MutationResult<T> {
  status: number;
  body: T;
  /** True when the response was replayed from a previous request with the same key. */
  replayed: boolean;
}

export interface IdempotencyRequest {
  key: string | undefined;
  route: string;
  body: unknown;
}

/** Stable JSON: object keys sorted so semantically equal bodies hash equally. */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export function requestHash(route: string, body: unknown): string {
  return createHash('sha256').update(route).update('\n').update(canonicalJson(body)).digest('hex');
}

/**
 * Execute `fn` at most once per idempotency key. Must run inside the same DB
 * transaction as the mutation, so the key and its effects commit atomically:
 *
 *  - first request: the key row is inserted (taking a unique-index lock), the
 *    mutation runs, and the response is stored.
 *  - concurrent duplicate: its INSERT blocks on that lock until the first
 *    commits, then sees the conflict and replays the stored response.
 *  - if the first request fails, its transaction (and key) roll back, so the
 *    client may safely retry with the same key.
 */
export async function runIdempotent<T>(
  db: Queryable,
  req: IdempotencyRequest,
  fn: () => Promise<{ status: number; body: T }>,
): Promise<MutationResult<T>> {
  if (!req.key) return { ...(await fn()), replayed: false };

  const hash = requestHash(req.route, req.body);
  const inserted = await db.query(
    `INSERT INTO idempotency_keys (key, request_hash) VALUES ($1, $2)
     ON CONFLICT (key) DO NOTHING RETURNING key`,
    [req.key, hash],
  );

  if (inserted.rowCount === 0) {
    const existing = await db.query<{
      request_hash: string;
      status_code: number | null;
      response: T | null;
    }>('SELECT request_hash, status_code, response FROM idempotency_keys WHERE key = $1', [
      req.key,
    ]);
    const row = existing.rows[0];
    if (!row || row.status_code === null) {
      throw new DomainError('CONFLICT', 'a request with this idempotency key is still in flight');
    }
    if (row.request_hash !== hash) {
      throw new DomainError(
        'IDEMPOTENCY_KEY_REUSED',
        'this idempotency key was already used with a different request',
      );
    }
    return { status: row.status_code, body: row.response as T, replayed: true };
  }

  const result = await fn();
  await db.query('UPDATE idempotency_keys SET status_code = $2, response = $3 WHERE key = $1', [
    req.key,
    result.status,
    JSON.stringify(result.body),
  ]);
  return { ...result, replayed: false };
}
