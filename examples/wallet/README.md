# Wallet demo on ledgerline

A small wallet app where every cent moves through [ledgerline](../../README.md), the event-sourced double-entry ledger service in this repo. Three people (Alice, Bob and Carol) can top up from a card, send each other money with a fee, and undo a payment. The header shows whether the books balance, straight from ledgerline's trial balance.

The app has **no npm dependencies**: a 400-line Node 22 server and a no-build page. All the hard parts (balances, overdraft protection, retries, undo) are ledgerline's job, and the demo shows them working.

## What to try

| Do this                                  | What you see                                                                                            | What ledgerline does                                                                                                                                                                                                 |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Top up Carol with $20                    | Her balance goes up                                                                                     | Posts `Dr card top-ups / Cr Carol's wallet`                                                                                                                                                                          |
| Send $10 from Carol to Bob               | Carol pays $10.25, Bob gets $10.00                                                                      | One balanced 3-line entry: `Dr Carol 10.25 / Cr Bob 10.00 / Cr fee revenue 0.25`                                                                                                                                     |
| Send more than Carol has                 | "Carol has $9.75, and this payment needs $50.50 with the fee. The ledger refused it, so nothing moved." | Wallets are opened with `allowNegative: false`, so `POST /transactions` answers `422 INSUFFICIENT_FUNDS` inside its locked transaction. The app never checks balances itself, so two tabs can't race past the limit. |
| Tick "Simulate a network retry" and send | The money moves once; the toast says the ledger replayed one request                                    | Both requests carry the same `Idempotency-Key`. ledgerline executes one and answers the other with `Idempotent-Replayed: true`.                                                                                      |
| Click Undo on a payment                  | The payment is struck through and an "Undone" line appears, fee included                                | `POST /transactions/:id/reverse` posts a mirror-image entry. The original stays in the history.                                                                                                                      |
| Click Undo after the money was spent     | "Bob has already spent some of this money…"                                                             | The reversal would overdraw Bob's wallet, so the ledger refuses it.                                                                                                                                                  |
| Open a "Journal entry" under any line    | The debits and credits behind it                                                                        | Straight from `GET /transactions?accountId=`                                                                                                                                                                         |
| Watch "Where the money is"               | Topped up = held in wallets + fees earned, always                                                       | Balances are projections of the event log, updated in the same DB transaction as each entry                                                                                                                          |
| Open http://localhost:3000               | ledgerline's own dashboard with the same entries                                                        | Same database, seen from the ledger's side                                                                                                                                                                           |

## Run it

### One command (Docker)

From this folder:

```bash
docker compose up --build
```

Then open the wallet at http://localhost:8080. This starts Postgres 16, builds ledgerline from this repo and starts the wallet. ledgerline's own dashboard is on http://localhost:3000. Start over with fresh balances: `docker compose down -v`.

### Without Docker

Run ledgerline as the [main README](../../README.md#local-development) describes, then in this folder:

```bash
LEDGERLINE_URL=http://localhost:3000 PORT=8080 node server.mjs
```

| Variable         | Default                 | Meaning                                                                    |
| ---------------- | ----------------------- | -------------------------------------------------------------------------- |
| `LEDGERLINE_URL` | `http://localhost:3000` | Where ledgerline listens                                                   |
| `PORT`           | `8080`                  | Where the wallet listens                                                   |
| `FEE_BPS`        | `100`                   | Send fee in basis points (100 = 1%)                                        |
| `FEE_MIN`        | `25`                    | Minimum send fee, in cents                                                 |
| `SEED`           | `true`                  | Give Alice $100 and Bob $50 on first start (runs once, by idempotency key) |

## How it fits together

```mermaid
flowchart LR
  browser[Wallet page<br/>public/] -->|/api + Idempotency-Key| bff[Wallet server<br/>server.mjs]
  bff -->|POST /transactions<br/>POST /transactions/:id/reverse| ll[ledgerline]
  bff -->|GET /accounts, /transactions,<br/>/statement, /reports/trial-balance| ll
  ll --> pg[(PostgreSQL 16)]
```

- **Chart of accounts.** On start the wallet server opens five ledgerline accounts if they're missing: one wallet per person (`liability`, no overdraft), `wallet-demo.funding` (`asset`, money in from cards) and `wallet-demo.fees` (`revenue`).
- **The wallet server owns product rules, ledgerline owns money rules.** The fee and the friendly wording live in `server.mjs`. Whether there's enough money, whether an entry balances and whether a payment was already undone are decided by ledgerline in one Postgres transaction.
- **Retries are safe end to end.** The page makes one key per click and the server passes it through, so a retried request can't charge twice.
- **Why a small server in front of ledgerline?** The browser never builds journal entries or sees account ids, and ledgerline doesn't need CORS. In a real product this layer would also do auth.

## Test

`test/e2e.test.mjs` drives the wallet API the way the page does, against a real ledgerline and Postgres, and checks the trial balance after every step (through the wallet and directly against ledgerline):

```bash
WALLET_URL=http://localhost:8080 LEDGERLINE_URL=http://localhost:3000 npm test
```

It covers top-up, send with the minimum and the percentage fee, a refused overspend that moves nothing, two concurrent requests with one idempotency key, undo exactly once, refusing to undo an undo, refusing an undo after the money was spent, running balances, and input validation. It writes real entries, so run it on a demo database.

## Files

```
server.mjs            wallet server: bootstrap, fee, ledgerline client, /api routes, static files
public/index.html     the page
public/app.js         UI logic (no build step)
public/styles.css
test/e2e.test.mjs     end-to-end test (node:test, no dependencies)
Dockerfile            node:22-alpine, no npm install
docker-compose.yml    postgres + ledgerline + wallet
```

## License

MIT
