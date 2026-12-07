import type { FastifyInstance } from 'fastify';
import { resetSchema } from '../../src/db/migrate.js';
import { createPool, type Pool } from '../../src/db/pool.js';
import { buildApp } from '../../src/http/app.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://ledger:ledger@localhost:5432/ledger_test';

export interface TestContext {
  app: FastifyInstance;
  pool: Pool;
}

/** Fresh schema + app per suite. Suites run sequentially (see vitest.config.ts). */
export async function setup(): Promise<TestContext> {
  const pool = createPool(TEST_DATABASE_URL);
  await resetSchema(pool);
  const app = await buildApp({ pool, logLevel: 'silent' });
  await app.ready();
  return { app, pool };
}

export async function teardown(ctx: TestContext | undefined): Promise<void> {
  await ctx?.app.close();
  await ctx?.pool.end();
}

type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense';

export async function openAccount(
  app: FastifyInstance,
  code: string,
  type: AccountType = 'asset',
  currency = 'USD',
  allowNegative = true,
): Promise<string> {
  const res = await app.inject({
    method: 'POST',
    url: '/accounts',
    payload: { code, name: code, type, currency, allowNegative },
  });
  if (res.statusCode !== 201) throw new Error(`openAccount failed: ${res.body}`);
  return res.json().id as string;
}

export function transfer(
  app: FastifyInstance,
  debitId: string,
  creditId: string,
  amount: number | string,
  opts: { key?: string; description?: string; effectiveAt?: string } = {},
) {
  return app.inject({
    method: 'POST',
    url: '/transactions',
    headers: opts.key ? { 'idempotency-key': opts.key } : {},
    payload: {
      description: opts.description ?? `transfer ${amount}`,
      effectiveAt: opts.effectiveAt,
      postings: [
        { accountId: debitId, direction: 'debit', amount },
        { accountId: creditId, direction: 'credit', amount },
      ],
    },
  });
}

export async function balance(app: FastifyInstance, id: string): Promise<string> {
  return (await app.inject({ url: `/accounts/${id}` })).json().balance.normal as string;
}
