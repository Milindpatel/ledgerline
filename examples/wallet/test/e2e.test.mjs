// End-to-end test: drives the wallet API the way the UI does, against a real
// ledgerline + Postgres, and checks the books after every step.
//
//   WALLET_URL=http://localhost:8080 LEDGERLINE_URL=http://localhost:3000 npm test
//
// Node built-ins only. It creates real entries, so run it on a demo database.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

const WALLET = process.env.WALLET_URL ?? 'http://localhost:8080';
const LEDGER = process.env.LEDGERLINE_URL ?? 'http://localhost:3000';

async function call(path, { method = 'GET', body, key } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (key) headers['idempotency-key'] = key;
  const res = await fetch(WALLET + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

async function balances() {
  const { body } = await call('/api/state');
  return Object.fromEntries(body.users.map((u) => [u.id, BigInt(u.balance)]));
}

async function assertBooksBalance(label) {
  const { body } = await call('/api/state');
  assert.ok(body.books.allBalanced, `${label}: trial balance out of balance`);
  assert.equal(
    BigInt(body.books.heldForCustomers) + BigInt(body.books.feesEarned),
    BigInt(body.books.toppedUp),
    `${label}: topped up != wallets + fees`,
  );
  // Ask ledgerline directly too, not only through the wallet app.
  const tb = await (await fetch(`${LEDGER}/reports/trial-balance`)).json();
  assert.ok(
    tb.data.every((r) => r.balanced && r.totalDebits === r.totalCredits),
    `${label}: ledgerline trial balance`,
  );
  return body;
}

const k = () => randomUUID();

test('wallet demo against ledgerline', async (t) => {
  await t.test('starts with three wallets and balanced books', async () => {
    const s = await assertBooksBalance('start');
    assert.deepEqual(
      s.users.map((u) => u.id),
      ['alice', 'bob', 'carol'],
    );
  });

  await t.test('top up credits the wallet', async () => {
    const before = await balances();
    const r = await call('/api/topup', {
      method: 'POST',
      body: { userId: 'carol', amount: '2000' },
      key: k(),
    });
    assert.equal(r.status, 201);
    const after = await balances();
    assert.equal(after.carol - before.carol, 2000n);
    await assertBooksBalance('after top-up');
  });

  let sendId;
  await t.test('send moves the amount and charges the fee to the sender', async () => {
    const before = await balances();
    const s0 = (await call('/api/state')).body;
    const r = await call('/api/send', {
      method: 'POST',
      body: { fromId: 'carol', toId: 'bob', amount: '1000', note: 'lunch' },
      key: k(),
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.fee, '25'); // 1% of $10 is 10c, so the 25c minimum applies
    sendId = r.body.transactionId;
    const after = await balances();
    assert.equal(before.carol - after.carol, 1025n);
    assert.equal(after.bob - before.bob, 1000n);
    const s1 = await assertBooksBalance('after send');
    assert.equal(BigInt(s1.books.feesEarned) - BigInt(s0.books.feesEarned), 25n);
  });

  await t.test('percentage fee applies above the minimum', async () => {
    const r = await call('/api/send', {
      method: 'POST',
      body: { fromId: 'alice', toId: 'carol', amount: '4000' },
      key: k(),
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.fee, '40');
  });

  await t.test('overspending is refused by the ledger and moves nothing', async () => {
    const before = await balances();
    const r = await call('/api/send', {
      method: 'POST',
      body: { fromId: 'carol', toId: 'alice', amount: String(before.carol) },
      key: k(),
    });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'INSUFFICIENT_FUNDS');
    assert.match(r.body.error.message, /Carol has \$[\d,]+\.\d\d, and this payment needs/);
    assert.deepEqual(await balances(), before);
    await assertBooksBalance('after refused send');
  });

  await t.test('a retried request with the same key moves money once', async () => {
    const before = await balances();
    const key = k();
    const body = { fromId: 'alice', toId: 'bob', amount: '500' };
    const [a, b] = await Promise.all([
      call('/api/send', { method: 'POST', body, key }),
      call('/api/send', { method: 'POST', body, key }),
    ]);
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.equal(a.body.transactionId, b.body.transactionId);
    assert.equal([a, b].filter((r) => r.body.replayed).length, 1);
    const after = await balances();
    assert.equal(before.alice - after.alice, 525n);
    assert.equal(after.bob - before.bob, 500n);
    await assertBooksBalance('after retry');
  });

  await t.test('undo reverses the payment and the fee, exactly once', async () => {
    const before = await balances();
    const r = await call(`/api/transactions/${sendId}/undo`, { method: 'POST', key: k() });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const after = await balances();
    assert.equal(after.carol - before.carol, 1025n);
    assert.equal(before.bob - after.bob, 1000n);
    await assertBooksBalance('after undo');

    const again = await call(`/api/transactions/${sendId}/undo`, { method: 'POST', key: k() });
    assert.equal(again.status, 409);
    assert.equal(again.body.error.code, 'ALREADY_REVERSED');

    const undoOfUndo = await call(`/api/transactions/${r.body.transactionId}/undo`, {
      method: 'POST',
      key: k(),
    });
    assert.equal(undoOfUndo.status, 409);
    assert.deepEqual(await balances(), after);
  });

  await t.test('undo is refused once the money has been spent', async () => {
    const top = await call('/api/topup', {
      method: 'POST',
      body: { userId: 'carol', amount: '3000' },
      key: k(),
    });
    const give = await call('/api/send', {
      method: 'POST',
      body: { fromId: 'carol', toId: 'bob', amount: '2000' },
      key: k(),
    });
    assert.equal(give.status, 201);
    const bob = (await balances()).bob;
    // Bob spends as much as he can, so the $20.00 can't be pulled back out of his wallet.
    const fee = (n) => ((n + 50n) / 100n > 25n ? (n + 50n) / 100n : 25n); // 1%, min 25c
    let spend = bob - 25n;
    while (spend + fee(spend) > bob) spend -= 1n;
    const s = await call('/api/send', {
      method: 'POST',
      body: { fromId: 'bob', toId: 'alice', amount: String(spend) },
      key: k(),
    });
    assert.equal(s.status, 201, JSON.stringify(s.body));
    const before = await balances();
    const r = await call(`/api/transactions/${give.body.transactionId}/undo`, {
      method: 'POST',
      key: k(),
    });
    assert.equal(r.status, 422);
    assert.equal(r.body.error.code, 'INSUFFICIENT_FUNDS');
    assert.match(r.body.error.message, /Bob has already spent/);
    assert.deepEqual(await balances(), before);
    assert.equal(top.status, 201);
    await assertBooksBalance('after refused undo');
  });

  await t.test('activity shows running balances and the undo link', async () => {
    const { body } = await call('/api/users/carol/activity');
    const undone = body.data.find((t) => t.id === sendId);
    assert.ok(undone.reversedBy, 'original send is marked undone');
    assert.ok(body.data.some((t) => t.kind === 'undo' && t.reversesId === sendId));
    const newest = body.data[0];
    assert.equal(newest.runningBalance, String((await balances()).carol));
  });

  await t.test('bad input is rejected before it reaches the ledger', async () => {
    const cases = [
      { fromId: 'alice', toId: 'alice', amount: '100' },
      { fromId: 'alice', toId: 'bob', amount: '-5' },
      { fromId: 'alice', toId: 'bob', amount: '1.5' },
      { fromId: 'mallory', toId: 'bob', amount: '100' },
    ];
    for (const body of cases) {
      const r = await call('/api/send', { method: 'POST', body, key: k() });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
  });
});
