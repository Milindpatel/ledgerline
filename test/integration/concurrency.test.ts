import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TestContext } from './helpers.js';
import { balance, openAccount, setup, teardown, transfer } from './helpers.js';

let ctx: TestContext;
beforeAll(async () => {
  ctx = await setup();
});
afterAll(() => teardown(ctx));

describe('concurrency', () => {
  it('never overdraws under 50 concurrent withdrawals (row locks serialize them)', async () => {
    const bank = await openAccount(ctx.app, 'cc-bank');
    const wallet = await openAccount(ctx.app, 'cc-wallet', 'liability', 'USD', false);
    await transfer(ctx.app, bank, wallet, 200);

    const results = await Promise.all(
      Array.from({ length: 50 }, () => transfer(ctx.app, wallet, bank, 10)),
    );
    const codes = results.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 201)).toHaveLength(20);
    expect(codes.filter((c) => c === 422)).toHaveLength(30);
    expect(await balance(ctx.app, wallet)).toBe('0');
  });

  it('executes a mutation exactly once when the same key races', async () => {
    const a = await openAccount(ctx.app, 'idem-a');
    const b = await openAccount(ctx.app, 'idem-b');
    const results = await Promise.all(
      Array.from({ length: 10 }, () => transfer(ctx.app, a, b, 7, { key: 'race-key-0001' })),
    );
    expect(new Set(results.map((r) => r.statusCode))).toEqual(new Set([201]));
    expect(new Set(results.map((r) => r.json().id)).size).toBe(1);
    expect(results.filter((r) => r.headers['idempotent-replayed'] === 'true')).toHaveLength(9);
    expect(await balance(ctx.app, a)).toBe('7');
  });

  it('does not deadlock on opposing transfers between the same accounts', async () => {
    const a = await openAccount(ctx.app, 'dl-a');
    const b = await openAccount(ctx.app, 'dl-b');
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        i % 2 === 0 ? transfer(ctx.app, a, b, 3) : transfer(ctx.app, b, a, 3),
      ),
    );
    expect(results.every((r) => r.statusCode === 201)).toBe(true);
    expect(await balance(ctx.app, a)).toBe('0');
    expect(await balance(ctx.app, b)).toBe('0');
  });

  it('lets exactly one of two concurrent reversals win', async () => {
    const a = await openAccount(ctx.app, 'rv-a');
    const b = await openAccount(ctx.app, 'rv-b');
    const tx = (await transfer(ctx.app, a, b, 50)).json();
    const [r1, r2] = await Promise.all([
      ctx.app.inject({ method: 'POST', url: `/transactions/${tx.id}/reverse` }),
      ctx.app.inject({ method: 'POST', url: `/transactions/${tx.id}/reverse` }),
    ]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([201, 409]);
    expect(await balance(ctx.app, a)).toBe('0');
  });
});
