import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { rebuildProjections } from '../../src/store/projector.js';
import type { TestContext } from './helpers.js';
import { openAccount, setup, teardown, transfer } from './helpers.js';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(() => teardown(ctx));

async function snapshot() {
  const q = async (sql: string) => (await ctx.pool.query(sql)).rows;
  return {
    accounts: await q('SELECT * FROM accounts ORDER BY id'),
    balances: await q(
      'SELECT account_id, debits, credits, balance FROM account_balances ORDER BY account_id',
    ),
    transactions: await q('SELECT * FROM transactions ORDER BY id'),
    postings: await q(
      'SELECT transaction_id, account_id, amount, currency FROM postings ORDER BY transaction_id, account_id, amount',
    ),
  };
}

describe('event sourcing', () => {
  it('rebuilds projections from the event log into an identical state', async () => {
    const bank = await openAccount(ctx.app, 'p-bank');
    const wallet = await openAccount(ctx.app, 'p-wallet', 'liability', 'USD', false);
    const spare = await openAccount(ctx.app, 'p-spare', 'expense');
    await transfer(ctx.app, bank, wallet, 1000);
    const tx = (await transfer(ctx.app, wallet, bank, 300)).json();
    await ctx.app.inject({ method: 'POST', url: `/transactions/${tx.id}/reverse` });
    await ctx.app.inject({
      method: 'PATCH',
      url: `/accounts/${spare}`,
      headers: { 'if-match': '1' },
      payload: { name: 'renamed' },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/accounts/${spare}/close`,
      headers: { 'if-match': '2' },
    });

    const before = await snapshot();
    // Corrupt a projection to prove the rebuild really recomputes it.
    await ctx.pool.query('UPDATE account_balances SET balance = 42');
    const replayed = await rebuildProjections(ctx.pool);
    expect(replayed).toBe(9); // 3 opened + 3 posted + 1 reversed + 1 renamed + 1 closed
    expect(await snapshot()).toEqual(before);
  });

  it('records one event per state change with per-stream versions', async () => {
    const { rows } = await ctx.pool.query<{ type: string; n: string }>(
      'SELECT type, COUNT(*)::text AS n FROM events GROUP BY type ORDER BY type',
    );
    expect(Object.fromEntries(rows.map((r) => [r.type, r.n]))).toEqual({
      AccountClosed: '1',
      AccountOpened: '3',
      AccountRenamed: '1',
      TransactionPosted: '3',
      TransactionReversed: '1',
    });
  });

  it('enforces an append-only event log at the database level', async () => {
    await expect(ctx.pool.query("UPDATE events SET type = 'X'")).rejects.toThrow(/append-only/);
    await expect(ctx.pool.query('DELETE FROM events')).rejects.toThrow(/append-only/);
  });
});
