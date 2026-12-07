import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { verifySignature } from '../../src/outbox/signing.js';
import { HttpTransport, MockTransport } from '../../src/outbox/transport.js';
import { OutboxWorker } from '../../src/outbox/worker.js';
import type { TestContext } from './helpers.js';
import { openAccount, setup, teardown, transfer } from './helpers.js';

let ctx: TestContext;
let bank: string;
let rev: string;

beforeAll(async () => {
  ctx = await setup();
  bank = await openAccount(ctx.app, 'w-bank');
  rev = await openAccount(ctx.app, 'w-rev', 'revenue');
});
afterAll(() => teardown(ctx));

beforeEach(async () => {
  // Isolate each test's deliveries.
  await ctx.pool.query('DELETE FROM webhook_deliveries');
  await ctx.pool.query('UPDATE webhook_subscriptions SET active = FALSE');
});

async function subscribe(url: string, eventTypes: string[]) {
  const res = await ctx.app.inject({
    method: 'POST',
    url: '/webhooks',
    payload: { url, eventTypes },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as { id: string; secret: string };
}

const noDelay = () => 0;

describe('transactional outbox', () => {
  it('enqueues deliveries atomically with matching events only', async () => {
    const sub = await subscribe('https://example.test/hook', ['transaction.posted']);
    await transfer(ctx.app, bank, rev, 10);
    await openAccount(ctx.app, 'w-ignored'); // account.opened is not subscribed
    const deliveries = (await ctx.app.inject({ url: `/webhooks/${sub.id}/deliveries` })).json()
      .data;
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ status: 'pending', attempts: 0 });

    // A failed (rolled-back) transaction must not leave an orphan delivery.
    await transfer(ctx.app, bank, '00000000-0000-4000-8000-000000000000', 10);
    expect(
      (await ctx.app.inject({ url: `/webhooks/${sub.id}/deliveries` })).json().data,
    ).toHaveLength(1);
  });

  it('delivers signed payloads and marks them delivered', async () => {
    const sub = await subscribe('https://example.test/hook', ['*']);
    const tx = (await transfer(ctx.app, bank, rev, 25)).json();
    const transport = new MockTransport();
    const stats = await new OutboxWorker(ctx.pool, transport, { backoff: noDelay }).runOnce();
    expect(stats).toEqual({ claimed: 1, delivered: 1, retried: 0, dead: 0 });

    const req = transport.sent[0]!;
    const body = JSON.parse(req.body);
    expect(body).toMatchObject({ type: 'transaction.posted', data: { id: tx.id } });
    expect(req.headers['ledgerline-event-id']).toBe(body.id);
    expect(verifySignature(sub.secret, req.body, req.headers['ledgerline-signature']!)).toBe(true);

    const [d] = (await ctx.app.inject({ url: `/webhooks/${sub.id}/deliveries` })).json().data;
    expect(d).toMatchObject({ status: 'delivered', attempts: 1, lastError: null });
    expect((await new OutboxWorker(ctx.pool, transport).runOnce()).claimed).toBe(0);
  });

  it('retries with backoff, dead-letters after max attempts, and can redeliver', async () => {
    const sub = await subscribe('https://example.test/flaky', ['transaction.posted']);
    await transfer(ctx.app, bank, rev, 5);
    let healthy = false;
    const transport = new MockTransport(() => (healthy ? 204 : 503));
    const worker = new OutboxWorker(ctx.pool, transport, { maxAttempts: 3, backoff: noDelay });

    expect((await worker.runOnce()).retried).toBe(1);
    expect((await worker.runOnce()).retried).toBe(1);
    expect((await worker.runOnce()).dead).toBe(1);
    expect((await worker.runOnce()).claimed).toBe(0);

    let [d] = (await ctx.app.inject({ url: `/webhooks/${sub.id}/deliveries` })).json().data;
    expect(d).toMatchObject({ status: 'dead', attempts: 3, lastError: 'HTTP 503' });

    const redo = await ctx.app.inject({
      method: 'POST',
      url: `/webhooks/deliveries/${d.id}/redeliver`,
    });
    expect(redo.statusCode).toBe(202);
    healthy = true;
    expect((await worker.runOnce()).delivered).toBe(1);
    [d] = (await ctx.app.inject({ url: `/webhooks/${sub.id}/deliveries` })).json().data;
    expect(d.status).toBe('delivered');
  });

  it('schedules retries in the future using the backoff policy', async () => {
    await subscribe('https://example.test/slow', ['transaction.posted']);
    await transfer(ctx.app, bank, rev, 5);
    const worker = new OutboxWorker(ctx.pool, new MockTransport(() => 500), {
      backoff: () => 60_000,
    });
    expect((await worker.runOnce()).retried).toBe(1);
    // Not due yet, so nothing is claimed.
    expect((await worker.runOnce()).claimed).toBe(0);
  });

  it('does not double-deliver when several workers compete', async () => {
    await subscribe('https://example.test/many', ['transaction.posted']);
    for (let i = 0; i < 30; i++) await transfer(ctx.app, bank, rev, 1);
    const transport = new MockTransport();
    const workers = Array.from(
      { length: 4 },
      () => new OutboxWorker(ctx.pool, transport, { batchSize: 5 }),
    );
    for (let round = 0; round < 3; round++) await Promise.all(workers.map((w) => w.runOnce()));
    const ids = transport.sent.map((r) => r.headers['ledgerline-event-id']);
    expect(ids).toHaveLength(30);
    expect(new Set(ids).size).toBe(30);
  });

  it('delivers over real HTTP with the background loop', async () => {
    const received: { headers: IncomingMessage['headers']; body: string }[] = [];
    const server: Server = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        received.push({ headers: req.headers, body });
        res.writeHead(200).end('ok');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    try {
      const sub = await subscribe(`http://127.0.0.1:${port}/hook`, ['account.opened']);
      await openAccount(ctx.app, 'w-http');
      const worker = new OutboxWorker(ctx.pool, new HttpTransport(2000), { pollIntervalMs: 20 });
      worker.start();
      const deadline = Date.now() + 5000;
      while (received.length === 0 && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 25));
      await worker.stop();

      expect(received).toHaveLength(1);
      const { headers, body } = received[0]!;
      expect(JSON.parse(body)).toMatchObject({ type: 'account.opened', data: { code: 'w-http' } });
      expect(verifySignature(sub.secret, body, String(headers['ledgerline-signature']))).toBe(true);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('validates subscriptions and supports deactivation', async () => {
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/webhooks',
      payload: { url: 'ftp://x', eventTypes: ['nope'] },
    });
    expect(bad.statusCode).toBe(400);
    const sub = await subscribe('https://example.test/off', ['*']);
    const off = await ctx.app.inject({ method: 'DELETE', url: `/webhooks/${sub.id}` });
    expect(off.json().active).toBe(false);
    const list = (await ctx.app.inject({ url: '/webhooks' })).json().data;
    expect(list.find((s: { id: string }) => s.id === sub.id)).not.toHaveProperty('secret');
  });
});
