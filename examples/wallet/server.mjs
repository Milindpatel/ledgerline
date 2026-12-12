// Wallet demo: a tiny backend-for-frontend that turns wallet actions into
// double-entry journal entries on a ledgerline service.
//
// Zero dependencies: Node 22 built-ins only (http, fs, fetch, crypto).
//
//   LEDGERLINE_URL  where ledgerline listens        (default http://localhost:3000)
//   PORT            where this app listens           (default 8080)
//   FEE_BPS         send fee in basis points         (default 100 = 1%)
//   FEE_MIN         minimum send fee in cents        (default 25)
//   SEED            "false" to skip the starter balances

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LEDGERLINE_URL = (process.env.LEDGERLINE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const PORT = Number(process.env.PORT ?? 8080);
const FEE_BPS = BigInt(process.env.FEE_BPS ?? 100);
const FEE_MIN = BigInt(process.env.FEE_MIN ?? 25);
const SEED = process.env.SEED !== 'false';
const CURRENCY = 'USD';
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

// ---------------------------------------------------------------- chart of accounts
// Wallets are liabilities: the money belongs to the customer, we owe it to them.
// allowNegative=false makes ledgerline itself refuse any overspend.
const BOOK = {
  funding: {
    code: 'wallet-demo.funding',
    name: 'Card top-ups (clearing)',
    type: 'asset',
    allowNegative: true,
  },
  fees: { code: 'wallet-demo.fees', name: 'Fee revenue', type: 'revenue', allowNegative: true },
};
const USERS = [
  { id: 'alice', name: 'Alice', seed: 10000n },
  { id: 'bob', name: 'Bob', seed: 5000n },
  { id: 'carol', name: 'Carol', seed: 0n },
];
for (const u of USERS) {
  BOOK[u.id] = {
    code: `wallet-demo.wallet.${u.id}`,
    name: `${u.name}'s wallet`,
    type: 'liability',
    allowNegative: false,
  };
}

/** code -> ledgerline account id, filled in by bootstrap() */
const ids = {};

// ---------------------------------------------------------------- ledgerline client
/** The last few calls this app made to ledgerline, shown in the UI's "Under the hood" panel. */
const recentCalls = [];

class LedgerError extends Error {
  constructor(status, body) {
    super(body?.error?.message ?? `ledgerline answered ${status}`);
    this.status = status;
    this.code = body?.error?.code ?? 'LEDGER_ERROR';
    this.details = body?.error?.details;
  }
}

async function ledger(method, urlPath, { body, idempotencyKey, log = true } = {}) {
  const started = performance.now();
  const headers = { accept: 'application/json' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
  const res = await fetch(LEDGERLINE_URL + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : null;
  const replayed = res.headers.get('idempotent-replayed') === 'true';
  if (log) {
    recentCalls.unshift({
      at: new Date().toISOString(),
      method,
      path: urlPath,
      idempotencyKey: idempotencyKey ?? null,
      status: res.status,
      replayed,
      ms: Math.round(performance.now() - started),
      error: res.ok ? null : (json?.error?.code ?? null),
    });
    recentCalls.length = Math.min(recentCalls.length, 12);
  }
  if (!res.ok) throw new LedgerError(res.status, json);
  return { status: res.status, body: json, replayed };
}

// ---------------------------------------------------------------- bootstrap
async function waitForLedger() {
  for (let attempt = 1; ; attempt++) {
    try {
      const res = await fetch(`${LEDGERLINE_URL}/health`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (attempt === 1) console.info(`waiting for ledgerline at ${LEDGERLINE_URL} ...`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function bootstrap() {
  await waitForLedger();
  const { body } = await ledger('GET', '/accounts', { log: false });
  const byCode = new Map(body.data.map((a) => [a.code, a]));
  for (const [key, acct] of Object.entries(BOOK)) {
    let found = byCode.get(acct.code);
    if (!found) {
      const opened = await ledger('POST', '/accounts', {
        body: { ...acct, currency: CURRENCY },
        idempotencyKey: `wallet-demo-open-${acct.code}`,
        log: false,
      });
      found = opened.body;
    }
    ids[key] = found.id;
  }
  if (SEED) {
    for (const u of USERS) {
      if (u.seed === 0n) continue;
      // A fixed key makes the seed run exactly once, however often the app restarts.
      await postTopUp(u.id, u.seed, `wallet-demo-seed-${u.id}-v1`, false);
    }
  }
  console.info(`wallet demo ready on http://localhost:${PORT} (ledgerline: ${LEDGERLINE_URL})`);
}

// ---------------------------------------------------------------- wallet operations
const userById = new Map(USERS.map((u) => [u.id, u]));

function fmt(minor) {
  const v = BigInt(minor);
  const neg = v < 0n;
  const s = (neg ? -v : v).toString().padStart(3, '0');
  return `${neg ? '-' : ''}$${s.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${s.slice(-2)}`;
}

export function feeFor(amount) {
  const pct = (amount * FEE_BPS + 5000n) / 10000n; // rounded half up
  return pct > FEE_MIN ? pct : FEE_MIN;
}

function postTopUp(userId, amount, idempotencyKey, log = true) {
  const user = userById.get(userId);
  return ledger('POST', '/transactions', {
    idempotencyKey,
    log,
    body: {
      description: `${user.name} tops up ${fmt(amount)}`,
      metadata: { app: 'wallet-demo', kind: 'topup', to: userId },
      postings: [
        { accountId: ids.funding, direction: 'debit', amount: amount.toString() },
        { accountId: ids[userId], direction: 'credit', amount: amount.toString() },
      ],
    },
  });
}

function postSend(fromId, toId, amount, note, idempotencyKey) {
  const from = userById.get(fromId);
  const to = userById.get(toId);
  const fee = feeFor(amount);
  // One balanced entry: debits (amount + fee) = credits (amount) + (fee).
  return ledger('POST', '/transactions', {
    idempotencyKey,
    body: {
      description: `${from.name} sends ${fmt(amount)} to ${to.name}${note ? `: ${note}` : ''}`,
      metadata: {
        app: 'wallet-demo',
        kind: 'send',
        from: fromId,
        to: toId,
        fee: fee.toString(),
        ...(note ? { note } : {}),
      },
      postings: [
        { accountId: ids[fromId], direction: 'debit', amount: (amount + fee).toString() },
        { accountId: ids[toId], direction: 'credit', amount: amount.toString() },
        { accountId: ids.fees, direction: 'credit', amount: fee.toString() },
      ],
    },
  });
}

async function state() {
  const [accounts, trial] = await Promise.all([
    ledger('GET', '/accounts', { log: false }),
    ledger('GET', '/reports/trial-balance', { log: false }),
  ]);
  const byId = new Map(accounts.body.data.map((a) => [a.id, a]));
  const bal = (key) => byId.get(ids[key])?.balance.normal ?? '0';
  const tb = trial.body.data.find((r) => r.currency === CURRENCY) ?? {
    totalDebits: '0',
    totalCredits: '0',
    balanced: true,
  };
  const wallets = USERS.reduce((sum, u) => sum + BigInt(bal(u.id)), 0n);
  return {
    currency: CURRENCY,
    fee: { bps: Number(FEE_BPS), minimum: FEE_MIN.toString() },
    ledgerlineUrl: LEDGERLINE_URL,
    users: USERS.map((u) => ({ id: u.id, name: u.name, balance: bal(u.id) })),
    books: {
      balanced: tb.balanced,
      totalDebits: tb.totalDebits,
      totalCredits: tb.totalCredits,
      allBalanced: trial.body.data.every((r) => r.balanced),
      toppedUp: bal('funding'),
      heldForCustomers: wallets.toString(),
      feesEarned: bal('fees'),
    },
  };
}

async function activity(userId) {
  const accountId = ids[userId];
  const [txs, stmt] = await Promise.all([
    ledger('GET', `/transactions?accountId=${accountId}&limit=50`, { log: false }),
    ledger('GET', `/accounts/${accountId}/statement`, { log: false }),
  ]);
  const running = new Map(stmt.body.lines.map((l) => [l.transactionId, l.runningBalance]));
  return txs.body.data.map((t) => {
    const mine = t.postings.find((p) => p.accountId === accountId);
    // A wallet is a liability: a credit adds money, a debit takes it away.
    const change = mine.direction === 'credit' ? BigInt(mine.amount) : -BigInt(mine.amount);
    const meta = t.metadata ?? {};
    let kind = meta.kind ?? 'other';
    if (t.reversesId) kind = 'undo';
    let counterparty = null;
    if (kind === 'send') counterparty = meta.from === userId ? meta.to : meta.from;
    return {
      id: t.id,
      kind,
      direction: change >= 0n ? 'in' : 'out',
      change: change.toString(),
      fee: kind === 'send' && meta.from === userId ? (meta.fee ?? '0') : '0',
      counterparty: counterparty ? (userById.get(counterparty)?.name ?? counterparty) : null,
      note: meta.note ?? null,
      description: t.description,
      postedAt: t.postedAt,
      reversedBy: t.reversedBy,
      reversesId: t.reversesId,
      runningBalance: running.get(t.id) ?? null,
      postings: t.postings.map((p) => ({
        account: p.accountCode,
        direction: p.direction,
        amount: p.amount,
      })),
    };
  });
}

/** Turn a ledgerline error into a sentence a wallet user understands. */
function friendly(err, ctx = {}) {
  if (err.code === 'INSUFFICIENT_FUNDS') {
    const holder = Object.keys(ids).find((k) => ids[k] === err.details?.accountId);
    const name = userById.get(holder)?.name ?? 'This wallet';
    const available = err.details?.available ?? '0';
    if (ctx.kind === 'undo') {
      return `${name} has already spent some of this money (${fmt(available)} left), so the ledger won't let it be taken back.`;
    }
    const needed = ctx.needed ? `, and this payment needs ${fmt(ctx.needed)} with the fee` : '';
    return `${name} has ${fmt(available)}${needed}. The ledger refused it, so nothing moved.`;
  }
  if (err.code === 'ALREADY_REVERSED') return 'That payment was already undone.';
  if (err.code === 'CONFLICT' && ctx.kind === 'undo') return 'An undo itself can’t be undone.';
  if (err.code === 'IDEMPOTENCY_KEY_REUSED')
    return 'That request key was already used for a different request.';
  return err.message;
}

// ---------------------------------------------------------------- HTTP
class BadRequest extends Error {}

function parseAmount(v) {
  const s = String(v ?? '').trim();
  if (!/^\d+$/.test(s)) throw new BadRequest('amount must be a whole number of cents');
  const n = BigInt(s);
  if (n <= 0n) throw new BadRequest('amount must be more than zero');
  if (n > 100_000_000n) throw new BadRequest('demo amounts are capped at $1,000,000');
  return n;
}

function requireUser(id) {
  if (!userById.has(id)) throw new BadRequest(`unknown user ${id}`);
  return id;
}

function keyFrom(req) {
  const k = req.headers['idempotency-key'];
  if (typeof k === 'string' && /^[\w.:-]{8,200}$/.test(k)) return `wallet-${k}`;
  return `wallet-${randomUUID()}`;
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 16_384) throw new BadRequest('body too large');
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new BadRequest('body must be JSON');
  }
}

function send(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(data);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

async function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.slice(1);
  if (!/^[\w.-]+$/.test(rel)) return send(res, 404, { error: { code: 'NOT_FOUND' } });
  try {
    const file = await readFile(path.join(PUBLIC_DIR, rel));
    res.writeHead(200, { 'content-type': TYPES[path.extname(rel)] ?? 'application/octet-stream' });
    res.end(file);
  } catch {
    send(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } });
  }
}

async function route(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  const ctx = {};
  try {
    if (req.method === 'GET' && p === '/api/state') return send(res, 200, await state());
    if (req.method === 'GET' && p === '/api/calls') return send(res, 200, { data: recentCalls });
    let m = /^\/api\/users\/([\w-]+)\/activity$/.exec(p);
    if (req.method === 'GET' && m) {
      return send(res, 200, { data: await activity(requireUser(m[1])) });
    }
    if (req.method === 'POST' && p === '/api/topup') {
      const body = await readJson(req);
      const user = requireUser(body.userId);
      const amount = parseAmount(body.amount);
      const r = await postTopUp(user, amount, keyFrom(req));
      return send(res, 201, { transactionId: r.body.id, replayed: r.replayed });
    }
    if (req.method === 'POST' && p === '/api/send') {
      const body = await readJson(req);
      const from = requireUser(body.fromId);
      const to = requireUser(body.toId);
      if (from === to) throw new BadRequest('pick someone else to send to');
      const amount = parseAmount(body.amount);
      const note = typeof body.note === 'string' ? body.note.trim().slice(0, 140) : '';
      ctx.needed = (amount + feeFor(amount)).toString();
      const r = await postSend(from, to, amount, note, keyFrom(req));
      return send(res, 201, {
        transactionId: r.body.id,
        fee: feeFor(amount).toString(),
        replayed: r.replayed,
      });
    }
    m = /^\/api\/transactions\/([0-9a-f-]{36})\/undo$/.exec(p);
    if (req.method === 'POST' && m) {
      ctx.kind = 'undo';
      const original = await ledger('GET', `/transactions/${m[1]}`, { log: false });
      // Undos of undos go through too, so the ledger itself can refuse them.
      if (original.body.metadata?.app !== 'wallet-demo' && !original.body.reversesId) {
        throw new BadRequest('only wallet-demo payments can be undone here');
      }
      const r = await ledger('POST', `/transactions/${m[1]}/reverse`, {
        idempotencyKey: keyFrom(req),
        body: { description: `Undo: ${original.body.description}` },
      });
      return send(res, 201, { transactionId: r.body.id, replayed: r.replayed });
    }
    if (req.method === 'GET' && !p.startsWith('/api/')) return serveStatic(res, p);
    return send(res, 404, { error: { code: 'NOT_FOUND', message: 'not found' } });
  } catch (err) {
    if (err instanceof BadRequest) {
      return send(res, 400, { error: { code: 'BAD_REQUEST', message: err.message } });
    }
    if (err instanceof LedgerError) {
      return send(res, err.status, {
        error: { code: err.code, message: friendly(err, ctx), ledgerMessage: err.message },
      });
    }
    console.error(err);
    return send(res, 502, {
      error: {
        code: 'LEDGER_UNREACHABLE',
        message: `couldn't reach ledgerline at ${LEDGERLINE_URL}`,
      },
    });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = http.createServer((req, res) => void route(req, res));
  await bootstrap();
  server.listen(PORT, '0.0.0.0');
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
