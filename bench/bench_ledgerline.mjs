#!/usr/bin/env node
// Throughput / latency benchmark for ledgerline's POST /transactions.
// No dependencies: Node 22 built-ins only. Run against a ledgerline server you started yourself:
//
//   LOG_LEVEL=warn npm start                     # in the ledgerline repo (after npm run build)
//   node bench/bench_ledgerline.mjs --url http://127.0.0.1:3000 \
//        --scenario independent --concurrency 1,8,16,32 --warmup 5 --duration 20 --runs 3
//
// Scenarios
//   independent : each client owns its own pair of wallets and moves 1 cent back and forth,
//                 so transactions never wait on each other's row locks (best case).
//   hot         : every request is a deposit that debits ONE shared cash account, so all
//                 writes serialize on that balance row (worst case, e.g. a single bank account).
// Every request carries a unique Idempotency-Key, like a real client would send.
// Only 201 responses count toward throughput; anything else is reported as an error.

import http from 'node:http';
import os from 'node:os';
import { randomUUID } from 'node:crypto';

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1]]);
    return acc;
  }, []),
);
const URL_ = new URL(args.url ?? 'http://127.0.0.1:3000');
const SCENARIOS = (args.scenario ?? 'independent,hot').split(',');
const CONCURRENCY = (args.concurrency ?? '1,8,16,32').split(',').map(Number);
const WARMUP_S = Number(args.warmup ?? 5);
const DURATION_S = Number(args.duration ?? 20);
const RUNS = Number(args.runs ?? 3);
const JSON_OUT = args.json;

const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });

function request(method, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: URL_.hostname,
        port: URL_.port,
        method,
        path,
        agent,
        headers: {
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const tag = `b${Date.now().toString(36)}`;
async function openAccount(code, type, allowNegative) {
  const r = await request('POST', '/accounts', {
    code: `${tag}-${code}`,
    name: `bench ${code}`,
    type,
    currency: 'USD',
    allowNegative,
  });
  if (r.status !== 201)
    throw new Error(`open account ${code}: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id;
}
const post = (description, postings) =>
  request('POST', '/transactions', { description, postings }, { 'idempotency-key': randomUUID() });

function pct(sorted, p) {
  if (!sorted.length) return NaN;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)];
}
const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

async function setup(scenario, clients) {
  const cash = await openAccount(
    `cash-${scenario}-${clients}-${randomUUID().slice(0, 6)}`,
    'asset',
    true,
  );
  const work = [];
  for (let c = 0; c < clients; c++) {
    const a = await openAccount(
      `${scenario}-${clients}-${c}-a-${randomUUID().slice(0, 6)}`,
      'liability',
      false,
    );
    const b = await openAccount(
      `${scenario}-${clients}-${c}-b-${randomUUID().slice(0, 6)}`,
      'liability',
      false,
    );
    for (const w of [a, b]) {
      const r = await post('bench funding', [
        { accountId: cash, direction: 'debit', amount: '100000000' },
        { accountId: w, direction: 'credit', amount: '100000000' },
      ]);
      if (r.status !== 201) throw new Error(`funding failed: ${r.status}`);
    }
    work.push({ a, b, flip: false });
  }
  return { cash, work };
}

function makeRequest(scenario, cash, w) {
  if (scenario === 'hot') {
    return post('bench deposit', [
      { accountId: cash, direction: 'debit', amount: '1' },
      { accountId: w.a, direction: 'credit', amount: '1' },
    ]);
  }
  w.flip = !w.flip;
  const [from, to] = w.flip ? [w.a, w.b] : [w.b, w.a];
  return post('bench transfer', [
    { accountId: from, direction: 'debit', amount: '1' },
    { accountId: to, direction: 'credit', amount: '1' },
  ]);
}

async function runOnce(scenario, clients) {
  const { cash, work } = await setup(scenario, clients);
  let measuring = false;
  let stop = false;
  const lat = [];
  let ok = 0;
  let errors = 0;
  const statuses = {};
  const loop = async (w) => {
    while (!stop) {
      const t0 = process.hrtime.bigint();
      let status;
      try {
        status = (await makeRequest(scenario, cash, w)).status;
      } catch {
        status = 'neterr';
      }
      const ms = Number(process.hrtime.bigint() - t0) / 1e6;
      if (!measuring) continue;
      if (status === 201) {
        ok++;
        lat.push(ms);
      } else {
        errors++;
        statuses[status] = (statuses[status] ?? 0) + 1;
      }
    }
  };
  const loops = work.map(loop);
  await new Promise((r) => setTimeout(r, WARMUP_S * 1000));
  measuring = true;
  const t0 = process.hrtime.bigint();
  await new Promise((r) => setTimeout(r, DURATION_S * 1000));
  measuring = false;
  const elapsed = Number(process.hrtime.bigint() - t0) / 1e9;
  stop = true;
  await Promise.all(loops);
  lat.sort((a, b) => a - b);
  return {
    tps: ok / elapsed,
    ok,
    errors,
    statuses,
    p50: pct(lat, 50),
    p95: pct(lat, 95),
    p99: pct(lat, 99),
  };
}

const health = await request('GET', '/health').catch(() => null);
if (!health || health.status !== 200) {
  console.error(`ledgerline is not answering at ${URL_.href} (GET /health)`);
  process.exit(1);
}

const results = [];
console.info(
  `ledgerline benchmark | ${os.cpus()[0].model} x${os.cpus().length} | Node ${process.version} | ` +
    `warmup ${WARMUP_S}s, measure ${DURATION_S}s, ${RUNS} runs per cell (median shown)`,
);
console.info('scenario      clients     tx/s   p50 ms   p95 ms   p99 ms   errors');
for (const scenario of SCENARIOS) {
  for (const clients of CONCURRENCY) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) runs.push(await runOnce(scenario, clients));
    const row = {
      scenario,
      clients,
      runs,
      tps: median(runs.map((r) => r.tps)),
      p50: median(runs.map((r) => r.p50)),
      p95: median(runs.map((r) => r.p95)),
      p99: median(runs.map((r) => r.p99)),
      errors: runs.reduce((s, r) => s + r.errors, 0),
    };
    results.push(row);
    console.info(
      `${scenario.padEnd(12)} ${String(clients).padStart(8)} ${row.tps.toFixed(0).padStart(8)} ` +
        `${row.p50.toFixed(2).padStart(8)} ${row.p95.toFixed(2).padStart(8)} ${row.p99.toFixed(2).padStart(8)} ` +
        `${String(row.errors).padStart(8)}`,
    );
  }
}
if (JSON_OUT) {
  const fs = await import('node:fs');
  fs.writeFileSync(
    JSON_OUT,
    JSON.stringify(
      {
        machine: {
          cpu: os.cpus()[0].model,
          cores: os.cpus().length,
          memGB: os.totalmem() / 2 ** 30,
          node: process.version,
        },
        settings: { WARMUP_S, DURATION_S, RUNS, url: URL_.href },
        results,
      },
      null,
      2,
    ),
  );
}
agent.destroy();
