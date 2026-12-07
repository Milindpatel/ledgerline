import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestContext } from './helpers.js';
import { balance, openAccount, setup, teardown, transfer } from './helpers.js';

let ctx: TestContext;
let bank: string;
let wallet: string;
let fees: string;
let eurBank: string;

beforeAll(async () => {
  ctx = await setup();
  bank = await openAccount(ctx.app, 'bank', 'asset');
  wallet = await openAccount(ctx.app, 'wallet-alice', 'liability', 'USD', false);
  fees = await openAccount(ctx.app, 'fees', 'revenue');
  eurBank = await openAccount(ctx.app, 'bank-eur', 'asset', 'EUR');
});
afterAll(() => teardown(ctx));

describe('system', () => {
  it('reports health and serves the dashboard', async () => {
    expect((await ctx.app.inject({ url: '/health' })).json()).toEqual({ status: 'ok', db: 'up' });
    const page = await ctx.app.inject({ url: '/' });
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('ledgerline');
  });

  it('returns JSON 404 for unknown routes', async () => {
    const res = await ctx.app.inject({ url: '/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });
});

describe('accounts', () => {
  it('validates input', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/accounts',
      payload: { code: 'x', name: 'x', type: 'cash', currency: 'usd' },
    });
    expect(res.statusCode).toBe(400);
    const paths = res.json().error.details.issues.map((i: { path: string }) => i.path);
    expect(paths).toEqual(expect.arrayContaining(['type', 'currency']));
  });

  it('rejects duplicate codes', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/accounts',
      payload: { code: 'bank', name: 'dup', type: 'asset', currency: 'USD' },
    });
    expect(res.statusCode).toBe(409);
  });

  it('returns 404 for unknown and malformed ids', async () => {
    expect((await ctx.app.inject({ url: '/accounts/not-a-uuid' })).statusCode).toBe(404);
    expect(
      (await ctx.app.inject({ url: '/accounts/00000000-0000-4000-8000-000000000000' })).statusCode,
    ).toBe(404);
  });

  it('renames with optimistic concurrency via If-Match', async () => {
    const id = await openAccount(ctx.app, 'rename-me');
    const get = await ctx.app.inject({ url: `/accounts/${id}` });
    expect(get.headers.etag).toBe('"1"');

    const missing = await ctx.app.inject({
      method: 'PATCH',
      url: `/accounts/${id}`,
      payload: { name: 'x' },
    });
    expect(missing.statusCode).toBe(428);

    const ok = await ctx.app.inject({
      method: 'PATCH',
      url: `/accounts/${id}`,
      headers: { 'if-match': '"1"' },
      payload: { name: 'Renamed' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ name: 'Renamed', version: 2 });

    const stale = await ctx.app.inject({
      method: 'PATCH',
      url: `/accounts/${id}`,
      headers: { 'if-match': '"1"' },
      payload: { name: 'Lost update' },
    });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error).toMatchObject({
      code: 'VERSION_CONFLICT',
      details: { currentVersion: 2 },
    });
  });

  it('only closes zero-balance accounts, and closed accounts reject postings', async () => {
    const id = await openAccount(ctx.app, 'to-close');
    await transfer(ctx.app, id, bank, 100);
    const blocked = await ctx.app.inject({
      method: 'POST',
      url: `/accounts/${id}/close`,
      headers: { 'if-match': '1' },
    });
    expect(blocked.statusCode).toBe(409);

    await transfer(ctx.app, bank, id, 100);
    const closed = await ctx.app.inject({
      method: 'POST',
      url: `/accounts/${id}/close`,
      headers: { 'if-match': '1' },
    });
    expect(closed.statusCode).toBe(200);
    expect(closed.json().status).toBe('closed');

    const res = await transfer(ctx.app, id, bank, 1);
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('ACCOUNT_CLOSED');
  });
});

describe('transactions', () => {
  it('posts a balanced multi-leg entry and updates balances', async () => {
    const dep = await transfer(ctx.app, bank, wallet, '10000');
    expect(dep.statusCode).toBe(201);
    expect(dep.headers.location).toBe(`/transactions/${dep.json().id}`);

    const pay = await ctx.app.inject({
      method: 'POST',
      url: '/transactions',
      payload: {
        description: 'withdrawal with fee',
        metadata: { orderId: 'A-1' },
        postings: [
          { accountId: wallet, direction: 'debit', amount: '2050' },
          { accountId: bank, direction: 'credit', amount: '2000' },
          { accountId: fees, direction: 'credit', amount: '50' },
        ],
      },
    });
    expect(pay.statusCode).toBe(201);
    expect(pay.json()).toMatchObject({
      metadata: { orderId: 'A-1' },
      postings: [
        { accountCode: 'wallet-alice', direction: 'debit', amount: '2050' },
        { accountCode: 'bank', direction: 'credit', amount: '2000' },
        { accountCode: 'fees', direction: 'credit', amount: '50' },
      ],
    });
    expect(await balance(ctx.app, wallet)).toBe('7950');
    expect(await balance(ctx.app, fees)).toBe('50');
  });

  it('rejects unbalanced and cross-currency entries', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/transactions',
      payload: {
        description: 'bad',
        postings: [
          { accountId: bank, direction: 'debit', amount: '100' },
          { accountId: eurBank, direction: 'credit', amount: '100' },
        ],
      },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({
      code: 'UNBALANCED_ENTRY',
      details: { imbalance: { USD: '100', EUR: '-100' } },
    });
  });

  it('rejects non-integer and non-positive amounts', async () => {
    for (const amount of ['10.5', '0', '-1', 1.5]) {
      const res = await transfer(ctx.app, bank, fees, amount);
      expect(res.statusCode, String(amount)).toBe(400);
    }
  });

  it('prevents overdrafts on accounts that disallow negative balances', async () => {
    const before = await balance(ctx.app, wallet);
    const res = await transfer(ctx.app, wallet, bank, BigInt(before) + 1n + '');
    expect(res.statusCode).toBe(422);
    expect(res.json().error).toMatchObject({
      code: 'INSUFFICIENT_FUNDS',
      details: { available: before },
    });
    expect(await balance(ctx.app, wallet)).toBe(before);
  });

  it('reverses a transaction exactly once', async () => {
    const before = await balance(ctx.app, wallet);
    const tx = (await transfer(ctx.app, bank, wallet, 500)).json();
    expect(await balance(ctx.app, wallet)).toBe(String(BigInt(before) + 500n));

    const rev = await ctx.app.inject({
      method: 'POST',
      url: `/transactions/${tx.id}/reverse`,
      payload: { description: 'oops' },
    });
    expect(rev.statusCode).toBe(201);
    expect(rev.json()).toMatchObject({ reversesId: tx.id, description: 'oops' });
    expect(await balance(ctx.app, wallet)).toBe(before);

    const original = (await ctx.app.inject({ url: `/transactions/${tx.id}` })).json();
    expect(original.reversedBy).toBe(rev.json().id);

    const again = await ctx.app.inject({ method: 'POST', url: `/transactions/${tx.id}/reverse` });
    expect(again.statusCode).toBe(409);
    expect(again.json().error.code).toBe('ALREADY_REVERSED');

    const revOfRev = await ctx.app.inject({
      method: 'POST',
      url: `/transactions/${rev.json().id}/reverse`,
    });
    expect(revOfRev.statusCode).toBe(409);
  });

  it('is idempotent per Idempotency-Key', async () => {
    const key = 'deposit-key-0001';
    const first = await transfer(ctx.app, bank, wallet, 123, { key });
    const second = await transfer(ctx.app, bank, wallet, 123, { key });
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(second.json().id).toBe(first.json().id);

    const list = (
      await ctx.app.inject({ url: `/transactions?accountId=${wallet}&limit=200` })
    ).json();
    expect(list.data.filter((t: { id: string }) => t.id === first.json().id)).toHaveLength(1);

    const misuse = await transfer(ctx.app, bank, wallet, 999, { key });
    expect(misuse.statusCode).toBe(422);
    expect(misuse.json().error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('does not burn an idempotency key on a failed request', async () => {
    const key = 'retry-after-fail-1';
    const fail = await transfer(ctx.app, wallet, bank, '999999999', { key });
    expect(fail.statusCode).toBe(422);
    const ok = await transfer(ctx.app, wallet, bank, 1, { key });
    expect(ok.statusCode).toBe(201);
  });

  it('paginates newest-first with an opaque cursor', async () => {
    const a = await openAccount(ctx.app, 'page-a');
    const b = await openAccount(ctx.app, 'page-b');
    for (let i = 1; i <= 5; i++) {
      await transfer(ctx.app, a, b, i, { effectiveAt: `2025-01-0${i}T00:00:00Z` });
    }
    const p1 = (await ctx.app.inject({ url: `/transactions?accountId=${a}&limit=2` })).json();
    expect(p1.data.map((t: { postings: { amount: string }[] }) => t.postings[0]!.amount)).toEqual([
      '5',
      '4',
    ]);
    const p2 = (
      await ctx.app.inject({ url: `/transactions?accountId=${a}&limit=2&cursor=${p1.nextCursor}` })
    ).json();
    const p3 = (
      await ctx.app.inject({ url: `/transactions?accountId=${a}&limit=2&cursor=${p2.nextCursor}` })
    ).json();
    expect(p2.data).toHaveLength(2);
    expect(p3.data).toHaveLength(1);
    expect(p3.nextCursor).toBeNull();

    const bad = await ctx.app.inject({ url: '/transactions?cursor=zzz' });
    expect(bad.statusCode).toBe(400);
  });
});

describe('reports', () => {
  it('computes point-in-time balances and statements with running balances', async () => {
    const cash = await openAccount(ctx.app, 'stmt-cash');
    const income = await openAccount(ctx.app, 'stmt-income', 'revenue');
    await transfer(ctx.app, cash, income, 1000, { effectiveAt: '2025-03-01T00:00:00Z' });
    await transfer(ctx.app, cash, income, 250, { effectiveAt: '2025-03-05T00:00:00Z' });
    await transfer(ctx.app, income, cash, 100, { effectiveAt: '2025-03-10T00:00:00Z' });

    const asOf = (
      await ctx.app.inject({ url: `/accounts/${cash}/balance?at=2025-03-06T00:00:00Z` })
    ).json();
    expect(asOf).toMatchObject({ balance: '1250', currency: 'USD' });

    const stmt = (
      await ctx.app.inject({ url: `/accounts/${income}/statement?from=2025-03-02T00:00:00Z` })
    ).json();
    expect(stmt.openingBalance).toBe('1000');
    expect(stmt.lines.map((l: { runningBalance: string }) => l.runningBalance)).toEqual([
      '1250',
      '1150',
    ]);
    expect(stmt.closingBalance).toBe('1150');

    const bad = await ctx.app.inject({ url: `/accounts/${cash}/balance?at=yesterday` });
    expect(bad.statusCode).toBe(400);
  });

  it('keeps the trial balance balanced in every currency', async () => {
    await ctx.app.inject({
      method: 'POST',
      url: '/transactions',
      payload: {
        description: 'eur',
        postings: [
          { accountId: eurBank, direction: 'debit', amount: '700' },
          {
            accountId: await openAccount(ctx.app, 'eur-equity', 'equity', 'EUR'),
            direction: 'credit',
            amount: '700',
          },
        ],
      },
    });
    const tb = (await ctx.app.inject({ url: '/reports/trial-balance' })).json().data;
    expect(tb.map((r: { currency: string }) => r.currency).sort()).toEqual(['EUR', 'USD']);
    for (const row of tb) {
      expect(row.balanced).toBe(true);
      expect(row.totalDebits).toBe(row.totalCredits);
    }
  });

  it('exposes the raw event feed', async () => {
    const res = (await ctx.app.inject({ url: '/events?limit=3' })).json();
    expect(res.data).toHaveLength(3);
    expect(res.data[0]).toMatchObject({ seq: '1', type: 'AccountOpened', version: 1 });
    const next = (await ctx.app.inject({ url: `/events?after=${res.nextAfter}&limit=1` })).json();
    expect(next.data[0].seq).toBe('4');
  });
});
