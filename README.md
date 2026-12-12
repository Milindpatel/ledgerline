# ledgerline

[![CI](https://github.com/Milindpatel/ledgerline/actions/workflows/ci.yml/badge.svg)](https://github.com/Milindpatel/ledgerline/actions/workflows/ci.yml)
![TypeScript](https://img.shields.io/badge/TypeScript-6.0-3178c6)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-336791)
![License: MIT](https://img.shields.io/badge/license-MIT-green)

**ledgerline** is the money-movement core a wallet, marketplace or billing product needs. It's an **event-sourced, double-entry ledger service** written in TypeScript on Fastify and PostgreSQL. Every balance change is an immutable, balanced journal entry recorded in an append-only event log. Read models (balances, statements, trial balance) are projections that can be dropped and rebuilt from that log at any time. The API is safe to retry because it uses `Idempotency-Key`. It stays correct under concurrent load through deterministic row locking and optimistic versioning. Downstream systems get signed webhooks through a **transactional outbox**, and a pool of competing workers delivers them with retries, backoff and dead-lettering.

## Features

- **Double-entry accounting**: every transaction must balance _per currency_. Postings use integer minor units (no floats, ever), and five account types follow normal-balance semantics.
- **Event sourcing**: an append-only `events` table, enforced by a Postgres trigger, is the source of truth. A single projector function drives both live writes and full rebuilds (`npm run rebuild-projections`).
- **Idempotent writes**: Stripe-style `Idempotency-Key`. The key and its effects commit atomically. Concurrent duplicates replay the first response (`Idempotent-Replayed: true`). Reusing a key with a different body is rejected.
- **Concurrency safety**:
  - Balance rows are locked in a deterministic order, so concurrent transfers can't deadlock.
  - Non-overdraftable accounts (e.g. customer wallets) never go negative, even under 50 parallel withdrawals.
  - Account updates use `ETag` / `If-Match` optimistic concurrency.
- **Reversals instead of edits**: you correct mistakes with a mirror-image entry linked both ways. A transaction can be reversed exactly once, even when two reversal requests race.
- **Reporting**:
  - point-in-time balances (`?at=`)
  - account statements with running balances (SQL window functions)
  - a per-currency trial balance
  - keyset-paginated transaction history
  - a raw `/events` feed for pull-based consumers
- **Webhooks via transactional outbox**:
  - Deliveries are written in the same DB transaction as the event, so nothing is ever lost or phantom.
  - Workers claim deliveries with `FOR UPDATE SKIP LOCKED` and send outside the transaction under a lease.
  - Retries use exponential backoff with full jitter, then dead-letter, with manual redelivery.
  - Payloads are HMAC-SHA256 signed (`t=…,v1=…`) with replay protection.
- **Live dashboard** at `/`, with no build step: trial balance, accounts, recent transactions, and buttons to post and reverse.
- **Offline mode**: `WEBHOOK_TRANSPORT=mock` logs webhooks instead of sending them, so the whole stack runs with no external services.

## Architecture

```mermaid
flowchart LR
    client[API client / dashboard] -->|HTTP + Idempotency-Key| api

    subgraph api[Fastify API]
      routes[Routes + zod validation] --> svc[LedgerService]
      svc --> domain[Domain rules<br/>balance · funds · currency]
    end

    subgraph pg[(PostgreSQL)]
      events[[events<br/>append-only]]
      proj[projections<br/>accounts · balances<br/>transactions · postings]
      idem[idempotency_keys]
      outbox[webhook_deliveries<br/>outbox]
    end

    svc -- "one DB transaction:<br/>lock → validate → append → project → enqueue" --> events
    svc --> proj
    svc --> idem
    svc --> outbox

    outbox -->|SKIP LOCKED + lease| w1[Outbox worker 1]
    outbox -->|SKIP LOCKED + lease| w2[Outbox worker N]
    w1 -->|signed POST, retry w/ backoff| hooks[Subscriber endpoints]
    w2 --> hooks

    events -. replay .-> rebuild[rebuild-projections CLI] -.-> proj
```

**Write path** (`POST /transactions`), all inside one Postgres transaction:

1. Insert the idempotency key. A concurrent duplicate blocks on the unique index here and later replays the stored response.
2. `SELECT … FOR UPDATE` the balance rows of every touched account, **ordered by id**, to prevent deadlocks.
3. Validate the entry in pure domain code: balanced per currency, accounts open, currencies match, no overdraft.
4. Append `TransactionPosted` to the event log, with stream version checked by a unique constraint.
5. Project the event into `transactions`, `postings` and `account_balances`.
6. Enqueue one `webhook_deliveries` row per matching subscription.
7. Store the response on the idempotency key, then `COMMIT`.

### Project layout

```
src/
  domain/      pure business rules: money, journal validation, account semantics, event types
  store/       event store (append w/ optimistic concurrency, read) + projector (live + rebuild)
  services/    LedgerService (commands & queries), idempotency, webhook subscriptions
  outbox/      worker (claim/lease/retry/dead-letter), HMAC signing, backoff, HTTP/mock transports
  http/        Fastify app, error mapping, zod schemas, routes
  cli/         migrate, seed, rebuild-projections
migrations/    plain SQL, applied in order under an advisory lock
public/        zero-build dashboard
test/unit/     domain + helpers
test/integration/  API, concurrency, event-sourcing rebuild, outbox — against real Postgres
```

## Tech stack

| Concern    | Choice                                                        |
| ---------- | ------------------------------------------------------------- |
| Runtime    | Node.js 22, TypeScript 6 (strict, `noUncheckedIndexedAccess`) |
| HTTP       | Fastify 5                                                     |
| Validation | zod 4                                                         |
| Database   | PostgreSQL 16 via `pg` (no ORM: the SQL is the point)         |
| Tests      | Vitest 5, real Postgres for integration tests                 |
| Quality    | ESLint 10 + typescript-eslint, Prettier                       |
| Ops        | Docker multi-stage image, docker-compose, GitHub Actions      |

## Quick start

### With Docker (everything)

```bash
docker compose up --build          # postgres + api + 2 outbox workers
docker compose exec api node dist/cli/seed.js   # optional demo data
open http://localhost:3000         # dashboard
```

### Local development

You need Node 22+ and a Postgres 16 instance. `docker compose up -d postgres` is the easiest way to get one.

```bash
cp .env.example .env               # then export the vars, or set them in your shell
npm install
npm run migrate
npm run seed                       # demo: wallets, fees, EUR + USD, a reversal
npm run dev                        # API + dashboard on http://localhost:3000
WEBHOOK_TRANSPORT=mock npm run worker   # after `npm run build`; delivers webhooks
```

### Try the API

```bash
# open two accounts
curl -s localhost:3000/accounts -H 'content-type: application/json' \
  -d '{"code":"cash","name":"Cash","type":"asset","currency":"USD"}'
curl -s localhost:3000/accounts -H 'content-type: application/json' \
  -d '{"code":"wallet-sam","name":"Sam wallet","type":"liability","currency":"USD","allowNegative":false}'

# post a deposit: safe to retry with the same Idempotency-Key
curl -s localhost:3000/transactions -H 'content-type: application/json' \
  -H 'Idempotency-Key: deposit-sam-0001' \
  -d '{"description":"Sam deposits $25","postings":[
        {"accountId":"<cash-id>","direction":"debit","amount":"2500"},
        {"accountId":"<wallet-id>","direction":"credit","amount":"2500"}]}'

curl -s localhost:3000/reports/trial-balance
```

### API overview

| Method & path                                 | Purpose                                                    |
| --------------------------------------------- | ---------------------------------------------------------- |
| `POST /accounts`                              | Open an account (supports `Idempotency-Key`)               |
| `GET /accounts`, `GET /accounts/:id`          | Accounts with balances (`ETag` = version)                  |
| `PATCH /accounts/:id`                         | Rename (requires `If-Match`)                               |
| `POST /accounts/:id/close`                    | Close a zero-balance account (requires `If-Match`)         |
| `GET /accounts/:id/balance?at=`               | Point-in-time balance                                      |
| `GET /accounts/:id/statement?from=&to=`       | Statement with opening/closing and running balances        |
| `POST /transactions`                          | Post a balanced journal entry (supports `Idempotency-Key`) |
| `GET /transactions?accountId=&limit=&cursor=` | Keyset-paginated history, newest first                     |
| `POST /transactions/:id/reverse`              | Reverse an entry exactly once                              |
| `GET /reports/trial-balance`                  | Per-currency debits = credits check                        |
| `GET /events?after=&limit=`                   | Raw event feed                                             |
| `POST/GET /webhooks`, `DELETE /webhooks/:id`  | Manage subscriptions (`*` or specific topics)              |
| `GET /webhooks/:id/deliveries`                | Delivery log                                               |
| `POST /webhooks/deliveries/:id/redeliver`     | Re-queue a dead-lettered delivery                          |

Errors share one shape, `{ "error": { "code", "message", "details" } }`, with codes such as `UNBALANCED_ENTRY`, `INSUFFICIENT_FUNDS`, `VERSION_CONFLICT` and `IDEMPOTENCY_KEY_REUSED`.

## Testing

```bash
docker compose up -d postgres      # creates both `ledger` and `ledger_test`
npm run lint && npm run format:check && npm run typecheck
npm run build
npm test                           # 59 tests: unit + integration
```

The integration suites reset the schema in `TEST_DATABASE_URL` (default `postgres://ledger:ledger@localhost:5432/ledger_test`) and run against real Postgres, because the interesting bugs in a ledger live in locking and transaction boundaries, not in mocks. Notable tests:

- **50 concurrent withdrawals** from a 200-cent wallet: exactly 20 succeed, and the balance ends at 0, never below.
- **10 racing requests with one idempotency key**: one transaction executes and 9 replays come back.
- **40 opposing A↔B transfers**: no deadlocks.
- **Two concurrent reversals**: one `201`, one `409`.
- **Projection rebuild**: the test corrupts balances, replays the log, and gets byte-identical read models.
- **Outbox**:
  - No orphan deliveries after a rollback.
  - Signed payloads verify.
  - Retries lead to dead-lettering, and redelivery works.
  - 4 competing workers deliver 30 events exactly once.
  - Real HTTP delivery runs through the background loop.

CI (`.github/workflows/ci.yml`) runs lint, format check, typecheck, build and the full suite against a Postgres service container, and builds the Docker image.

## Performance

`POST /transactions` on a 4 vCPU Intel Xeon (2.10 GHz) cloud VM with 15 GB RAM, PostgreSQL 16 with default settings (`synchronous_commit=on`), Node 22, a single API process with `LOG_LEVEL=warn`, and the load generator on the same machine. Each request carries a unique `Idempotency-Key`. Each row is the median of 3 runs of 20 s after a 5 s warm-up (measured December 2026).

| Scenario             | Clients |  tx/s | p50 ms | p95 ms | p99 ms |
| -------------------- | ------: | ----: | -----: | -----: | -----: |
| Independent accounts |       1 |   254 |    3.8 |    5.6 |    6.8 |
| Independent accounts |       8 | 1,096 |    6.8 |   11.5 |   14.8 |
| Independent accounts |      32 | 1,106 |   28.4 |   39.4 |   45.6 |
| One shared account   |       1 |   282 |    3.3 |    5.0 |    6.3 |
| One shared account   |       8 |   366 |   21.9 |   30.3 |   34.7 |
| One shared account   |      32 |   336 |   93.3 |  115.7 |  129.0 |

- **Independent accounts:** each client moves money between its own wallets, so no transaction waits on another's row lock. Throughput levels off at about 1,100 tx/s from 8 clients on; the pool holds 10 connections (`src/db/pool.ts`) and the API is one process, so more clients add queueing, not throughput.
- **One shared account:** every transaction debits the same cash account, so those writes take turns on one locked balance row by design.
- **Correctness under load:** 0 errors across about 470,000 committed transactions, and the trial balance was still balanced afterwards. No webhook subscriptions were registered during the run.

Reproduce (the script uses only Node built-ins and creates its own test accounts in whatever database the server uses):

```bash
docker compose up -d postgres && npm run build
LOG_LEVEL=warn npm start &
node bench/bench_ledgerline.mjs --url http://127.0.0.1:3000 \
  --scenario independent,hot --concurrency 1,4,8,16,32 --warmup 5 --duration 20 --runs 3
```

## Design decisions & trade-offs

- **Event log + synchronous projections in the same transaction.** Read models are always consistent with the log: no eventual-consistency lag on balances, which a ledger can't tolerate. The cost is that writes pay for projection updates. Asynchronous projections, rebuilt from `/events`, remain possible for heavier read models such as analytics.
- **Pessimistic locks for money, optimistic versions for metadata.** Hot balance rows get `FOR UPDATE` in sorted order, which serializes conflicting transfers and avoids deadlocks. Rarely contended edits (renames, closures) use `If-Match`, so clients find out about lost updates instead of silently overwriting.
- **Signed balances stored as debits minus credits.** "Normal" balances are derived per account type at read time. This keeps the arithmetic uniform, so one invariant (`Σ amount = 0` per currency) covers every entry.
- **Integer minor units as strings in JSON.** This avoids float rounding and JavaScript's 2⁵³ limit. The trade-off is that clients must know each currency's exponent; the dashboard assumes 2.
- **Idempotency key stored in the mutation's own transaction.** If the mutation fails, the key rolls back too, so clients can retry with the same key. The trade-off: failed responses aren't cached, unlike Stripe, which replays errors as well.
- **Transactional outbox, not dual writes.** Writing to a queue after commit can lose messages on a crash. The outbox can't. Delivery is at-least-once; receivers dedupe on `Ledgerline-Event-Id`.
- **Lease-based claiming.** Workers don't hold DB transactions open during HTTP calls. If a worker dies, its claims simply reappear when the lease expires.
- **No ORM.** The value of this project lives in its SQL (locking, window functions, `SKIP LOCKED`), so the queries are written by hand and visible.

## Roadmap

See the repository's [issues labelled "Feature idea"](https://github.com/Milindpatel/ledgerline/issues). Highlights:

- Multi-tenant ledgers with API-key auth and per-tenant isolation
- Currency exponents plus FX conversion entries with rate snapshots
- `LISTEN/NOTIFY` wake-ups for the outbox worker, plus Prometheus metrics
- Snapshotting and partitioning for very large event logs
- Pending (two-phase) transactions: authorize → capture / void

## License

[MIT](LICENSE)
