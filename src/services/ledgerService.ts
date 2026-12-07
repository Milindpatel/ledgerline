import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient, Queryable } from '../db/pool.js';
import { withTransaction } from '../db/pool.js';
import type { Account, AccountType } from '../domain/accounts.js';
import { normalBalance } from '../domain/accounts.js';
import { DomainError } from '../domain/errors.js';
import type { LedgerEvent } from '../domain/events.js';
import type { Posting, PostingInput } from '../domain/journal.js';
import { assertSufficientFunds, buildPostings, reversePostings } from '../domain/journal.js';
import { assertCurrency } from '../domain/money.js';
import { appendEvent } from '../store/eventStore.js';
import { project } from '../store/projector.js';
import type { MutationResult } from './idempotency.js';
import { runIdempotent } from './idempotency.js';
import type { AccountRow, AccountView, PostingView, TransactionView } from './views.js';
import { rowToAccount, rowToAccountView } from './views.js';

export interface OpenAccountInput {
  code: string;
  name: string;
  type: AccountType;
  currency: string;
  allowNegative?: boolean;
}

export interface PostTransactionInput {
  description: string;
  effectiveAt?: string;
  postings: PostingInput[];
  metadata?: Record<string, string>;
}

export interface ListTransactionsQuery {
  accountId?: string;
  limit: number;
  cursor?: string;
}

export interface Page<T> {
  data: T[];
  nextCursor: string | null;
}

export interface StatementLine {
  transactionId: string;
  description: string;
  effectiveAt: string;
  direction: 'debit' | 'credit';
  amount: string;
  runningBalance: string;
}

export interface TrialBalanceRow {
  currency: string;
  totalDebits: string;
  totalCredits: string;
  balanced: boolean;
  byType: Record<AccountType, string>;
}

const ACCOUNT_SELECT = `
  SELECT a.id, a.code, a.name, a.type, a.currency, a.allow_negative, a.status, a.version,
         a.created_at, b.debits, b.credits, b.balance
  FROM accounts a JOIN account_balances b ON b.account_id = a.id`;

export class LedgerService {
  constructor(private readonly pool: Pool) {}

  // ------------------------------------------------------------------ commands

  openAccount(
    input: OpenAccountInput,
    idempotencyKey?: string,
  ): Promise<MutationResult<AccountView>> {
    return this.mutate('POST /accounts', input, idempotencyKey, 201, async (db) => {
      const currency = assertCurrency(input.currency);
      const existing = await db.query('SELECT 1 FROM accounts WHERE code = $1', [input.code]);
      if (existing.rowCount) {
        throw new DomainError('CONFLICT', `account code ${input.code} already exists`);
      }
      const id = randomUUID();
      await this.emit(db, id, 'account', 0, {
        type: 'AccountOpened',
        data: {
          id,
          code: input.code,
          name: input.name,
          accountType: input.type,
          currency,
          allowNegative: input.allowNegative ?? true,
          openedAt: new Date().toISOString(),
        },
      });
      return this.requireAccount(db, id);
    });
  }

  renameAccount(id: string, name: string, expectedVersion: number): Promise<AccountView> {
    return withTransaction(this.pool, async (db) => {
      const account = await this.lockAccount(db, id);
      this.assertVersion(account, expectedVersion);
      await this.emit(db, id, 'account', account.version, {
        type: 'AccountRenamed',
        data: { id, name },
      });
      return this.requireAccount(db, id);
    });
  }

  closeAccount(id: string, expectedVersion: number): Promise<AccountView> {
    return withTransaction(this.pool, async (db) => {
      const account = await this.lockAccount(db, id);
      this.assertVersion(account, expectedVersion);
      if (account.status === 'closed') throw new DomainError('CONFLICT', 'account already closed');
      const view = await this.requireAccount(db, id);
      if (view.balance.normal !== '0') {
        throw new DomainError('CONFLICT', 'only zero-balance accounts can be closed', {
          balance: view.balance.normal,
        });
      }
      await this.emit(db, id, 'account', account.version, {
        type: 'AccountClosed',
        data: { id, closedAt: new Date().toISOString() },
      });
      return this.requireAccount(db, id);
    });
  }

  postTransaction(
    input: PostTransactionInput,
    idempotencyKey?: string,
  ): Promise<MutationResult<TransactionView>> {
    return this.mutate('POST /transactions', input, idempotencyKey, 201, async (db) => {
      const accountIds = input.postings.map((p) => p.accountId);
      const { accounts, balances } = await this.lockBalances(db, accountIds);
      const postings = buildPostings(input.postings, accounts);
      assertSufficientFunds(postings, accounts, balances);

      const id = randomUUID();
      const now = new Date().toISOString();
      await this.emitPosted(db, id, {
        description: input.description,
        effectiveAt: input.effectiveAt ?? now,
        postedAt: now,
        postings,
        metadata: input.metadata ?? {},
        reversesId: null,
      });
      return this.requireTransaction(db, id);
    });
  }

  reverseTransaction(
    id: string,
    description: string | undefined,
    idempotencyKey?: string,
  ): Promise<MutationResult<TransactionView>> {
    return this.mutate(
      `POST /transactions/${id}/reverse`,
      { description },
      idempotencyKey,
      201,
      async (db) => {
        const locked = await db.query<{ reversed_by: string | null; reverses_id: string | null }>(
          'SELECT reversed_by, reverses_id FROM transactions WHERE id = $1 FOR UPDATE',
          [id],
        );
        const original = locked.rows[0];
        if (!original) throw new DomainError('NOT_FOUND', `transaction ${id} not found`);
        if (original.reversed_by) {
          throw new DomainError('ALREADY_REVERSED', `transaction ${id} was already reversed`, {
            reversedBy: original.reversed_by,
          });
        }
        if (original.reverses_id) {
          throw new DomainError('CONFLICT', 'a reversal cannot itself be reversed');
        }

        const rows = await db.query<{ account_id: string; amount: string; currency: string }>(
          'SELECT account_id, amount, currency FROM postings WHERE transaction_id = $1 ORDER BY id',
          [id],
        );
        const originalPostings: Posting[] = rows.rows.map((r) => ({
          accountId: r.account_id,
          amount: BigInt(r.amount),
          currency: r.currency,
        }));
        const postings = reversePostings(originalPostings);
        const { accounts, balances } = await this.lockBalances(
          db,
          postings.map((p) => p.accountId),
        );
        for (const p of postings) {
          if (accounts.get(p.accountId)?.status === 'closed') {
            throw new DomainError('ACCOUNT_CLOSED', `account ${p.accountId} is closed`);
          }
        }
        assertSufficientFunds(postings, accounts, balances);

        const reversalId = randomUUID();
        const now = new Date().toISOString();
        await this.emitPosted(db, reversalId, {
          description: description ?? `Reversal of ${id}`,
          effectiveAt: now,
          postedAt: now,
          postings,
          metadata: { reversalOf: id },
          reversesId: id,
        });
        const version = await this.streamVersion(db, id);
        await this.emit(db, id, 'transaction', version, {
          type: 'TransactionReversed',
          data: { id, reversalId },
        });
        return this.requireTransaction(db, reversalId);
      },
    );
  }

  // ------------------------------------------------------------------ queries

  async getAccount(id: string): Promise<AccountView> {
    return this.requireAccount(this.pool, id);
  }

  async listAccounts(): Promise<AccountView[]> {
    const res = await this.pool.query<AccountRow>(`${ACCOUNT_SELECT} ORDER BY a.code`);
    return res.rows.map(rowToAccountView);
  }

  async getTransaction(id: string): Promise<TransactionView> {
    return this.requireTransaction(this.pool, id);
  }

  async listTransactions(q: ListTransactionsQuery): Promise<Page<TransactionView>> {
    const params: unknown[] = [];
    const where: string[] = [];
    if (q.accountId) {
      params.push(q.accountId);
      where.push(
        `EXISTS (SELECT 1 FROM postings p WHERE p.transaction_id = t.id AND p.account_id = $${params.length})`,
      );
    }
    if (q.cursor) {
      const { effectiveAt, id } = decodeCursor(q.cursor);
      params.push(effectiveAt, id);
      where.push(
        `(t.effective_at, t.id) < ($${params.length - 1}::timestamptz, $${params.length}::uuid)`,
      );
    }
    params.push(q.limit + 1);
    const res = await this.pool.query<{ id: string; effective_at: Date }>(
      `SELECT t.id, t.effective_at FROM transactions t
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY t.effective_at DESC, t.id DESC
       LIMIT $${params.length}`,
      params,
    );
    const rows = res.rows.slice(0, q.limit);
    const data = await this.loadTransactions(
      this.pool,
      rows.map((r) => r.id),
    );
    const last = rows[rows.length - 1];
    return {
      data,
      nextCursor:
        res.rows.length > q.limit && last
          ? encodeCursor(last.effective_at.toISOString(), last.id)
          : null,
    };
  }

  /** Balance of an account as it stood at `at`, computed from postings (point-in-time). */
  async balanceAsOf(
    accountId: string,
    at: string,
  ): Promise<{ accountId: string; at: string; balance: string; currency: string }> {
    const account = rowToAccount(await this.requireAccountRow(this.pool, accountId));
    const res = await this.pool.query<{ sum: string | null }>(
      `SELECT SUM(p.amount)::text AS sum FROM postings p
       JOIN transactions t ON t.id = p.transaction_id
       WHERE p.account_id = $1 AND t.effective_at <= $2`,
      [accountId, at],
    );
    const signed = BigInt(res.rows[0]?.sum ?? '0');
    return {
      accountId,
      at,
      balance: normalBalance(account.type, signed).toString(),
      currency: account.currency,
    };
  }

  /** Chronological account statement with a running balance (window function). */
  async statement(
    accountId: string,
    from?: string,
    to?: string,
  ): Promise<{
    account: AccountView;
    openingBalance: string;
    closingBalance: string;
    lines: StatementLine[];
  }> {
    const account = await this.requireAccount(this.pool, accountId);
    const sign = account.type === 'asset' || account.type === 'expense' ? 1n : -1n;
    const fromTs = from ?? '-infinity';
    const toTs = to ?? 'infinity';
    const opening = await this.pool.query<{ sum: string | null }>(
      `SELECT SUM(p.amount)::text AS sum FROM postings p JOIN transactions t ON t.id = p.transaction_id
       WHERE p.account_id = $1 AND t.effective_at < $2::timestamptz`,
      [accountId, fromTs],
    );
    const openingSigned = BigInt(opening.rows[0]?.sum ?? '0');
    const res = await this.pool.query<{
      transaction_id: string;
      description: string;
      effective_at: Date;
      amount: string;
      running: string;
    }>(
      `SELECT p.transaction_id, t.description, t.effective_at, p.amount,
              (SUM(p.amount) OVER (ORDER BY t.effective_at, t.posted_at, p.id))::text AS running
       FROM postings p JOIN transactions t ON t.id = p.transaction_id
       WHERE p.account_id = $1 AND t.effective_at >= $2::timestamptz AND t.effective_at <= $3::timestamptz
       ORDER BY t.effective_at, t.posted_at, p.id`,
      [accountId, fromTs, toTs],
    );
    const lines = res.rows.map((r): StatementLine => {
      const amount = BigInt(r.amount);
      return {
        transactionId: r.transaction_id,
        description: r.description,
        effectiveAt: r.effective_at.toISOString(),
        direction: amount > 0n ? 'debit' : 'credit',
        amount: (amount < 0n ? -amount : amount).toString(),
        runningBalance: (sign * (openingSigned + BigInt(r.running))).toString(),
      };
    });
    return {
      account,
      openingBalance: (sign * openingSigned).toString(),
      closingBalance: lines.length
        ? lines[lines.length - 1]!.runningBalance
        : (sign * openingSigned).toString(),
      lines,
    };
  }

  /** Per-currency trial balance. `balanced` must always be true — it is the core invariant. */
  async trialBalance(): Promise<TrialBalanceRow[]> {
    const res = await this.pool.query<{
      currency: string;
      type: AccountType;
      debits: string;
      credits: string;
    }>(
      `SELECT a.currency, a.type, SUM(b.debits)::text AS debits, SUM(b.credits)::text AS credits
       FROM accounts a JOIN account_balances b ON b.account_id = a.id
       GROUP BY a.currency, a.type ORDER BY a.currency, a.type`,
    );
    const byCurrency = new Map<string, TrialBalanceRow>();
    for (const r of res.rows) {
      const row =
        byCurrency.get(r.currency) ??
        ({
          currency: r.currency,
          totalDebits: '0',
          totalCredits: '0',
          balanced: true,
          byType: { asset: '0', liability: '0', equity: '0', revenue: '0', expense: '0' },
        } satisfies TrialBalanceRow);
      row.totalDebits = (BigInt(row.totalDebits) + BigInt(r.debits)).toString();
      row.totalCredits = (BigInt(row.totalCredits) + BigInt(r.credits)).toString();
      row.byType[r.type] = normalBalance(r.type, BigInt(r.debits) - BigInt(r.credits)).toString();
      byCurrency.set(r.currency, row);
    }
    return [...byCurrency.values()].map((r) => ({
      ...r,
      balanced: r.totalDebits === r.totalCredits,
    }));
  }

  // ------------------------------------------------------------------ internals

  private mutate<T>(
    route: string,
    body: unknown,
    idempotencyKey: string | undefined,
    status: number,
    fn: (db: PoolClient) => Promise<T>,
  ): Promise<MutationResult<T>> {
    return withTransaction(this.pool, (db) =>
      runIdempotent(db, { key: idempotencyKey, route, body }, async () => ({
        status,
        body: await fn(db),
      })),
    );
  }

  private async emit(
    db: Queryable,
    streamId: string,
    streamType: 'account' | 'transaction',
    expectedVersion: number,
    event: LedgerEvent,
  ): Promise<void> {
    const recorded = await appendEvent(db, { streamId, streamType, expectedVersion, event });
    await project(db, recorded);
  }

  private emitPosted(
    db: Queryable,
    id: string,
    tx: {
      description: string;
      effectiveAt: string;
      postedAt: string;
      postings: Posting[];
      metadata: Record<string, string>;
      reversesId: string | null;
    },
  ): Promise<void> {
    return this.emit(db, id, 'transaction', 0, {
      type: 'TransactionPosted',
      data: {
        id,
        description: tx.description,
        effectiveAt: new Date(tx.effectiveAt).toISOString(),
        postedAt: tx.postedAt,
        postings: tx.postings.map((p) => ({
          accountId: p.accountId,
          amount: p.amount.toString(),
          currency: p.currency,
        })),
        metadata: tx.metadata,
        reversesId: tx.reversesId,
      },
    });
  }

  private async streamVersion(db: Queryable, streamId: string): Promise<number> {
    const res = await db.query<{ v: number | null }>(
      'SELECT MAX(version) AS v FROM events WHERE stream_id = $1',
      [streamId],
    );
    return res.rows[0]?.v ?? 0;
  }

  /**
   * Lock the balance rows of every touched account, in a deterministic order
   * (by id) so concurrent transfers between the same accounts cannot deadlock.
   */
  private async lockBalances(
    db: Queryable,
    accountIds: string[],
  ): Promise<{ accounts: Map<string, Account>; balances: Map<string, bigint> }> {
    const unique = [...new Set(accountIds)].filter(isUuid).sort();
    const res = unique.length
      ? await db.query<AccountRow>(
          `${ACCOUNT_SELECT} WHERE a.id = ANY($1::uuid[]) ORDER BY a.id FOR UPDATE OF b`,
          [unique],
        )
      : { rows: [] as AccountRow[] };
    const accounts = new Map<string, Account>();
    const balances = new Map<string, bigint>();
    for (const r of res.rows) {
      accounts.set(r.id, rowToAccount(r));
      balances.set(r.id, BigInt(r.balance));
    }
    return { accounts, balances };
  }

  private async lockAccount(db: Queryable, id: string): Promise<Account> {
    if (!isUuid(id)) throw new DomainError('NOT_FOUND', `account ${id} not found`);
    const res = await db.query<AccountRow>(`${ACCOUNT_SELECT} WHERE a.id = $1 FOR UPDATE OF a`, [
      id,
    ]);
    if (!res.rows[0]) throw new DomainError('NOT_FOUND', `account ${id} not found`);
    return rowToAccount(res.rows[0]);
  }

  private assertVersion(account: Account, expected: number): void {
    if (account.version !== expected) {
      throw new DomainError('VERSION_CONFLICT', `account is at version ${account.version}`, {
        currentVersion: account.version,
      });
    }
  }

  private async requireAccountRow(db: Queryable, id: string): Promise<AccountRow> {
    if (!isUuid(id)) throw new DomainError('NOT_FOUND', `account ${id} not found`);
    const res = await db.query<AccountRow>(`${ACCOUNT_SELECT} WHERE a.id = $1`, [id]);
    if (!res.rows[0]) throw new DomainError('NOT_FOUND', `account ${id} not found`);
    return res.rows[0];
  }

  private async requireAccount(db: Queryable, id: string): Promise<AccountView> {
    return rowToAccountView(await this.requireAccountRow(db, id));
  }

  private async requireTransaction(db: Queryable, id: string): Promise<TransactionView> {
    const [tx] = isUuid(id) ? await this.loadTransactions(db, [id]) : [];
    if (!tx) throw new DomainError('NOT_FOUND', `transaction ${id} not found`);
    return tx;
  }

  private async loadTransactions(db: Queryable, ids: string[]): Promise<TransactionView[]> {
    if (ids.length === 0) return [];
    const txs = await db.query<{
      id: string;
      description: string;
      effective_at: Date;
      posted_at: Date;
      reverses_id: string | null;
      reversed_by: string | null;
      metadata: Record<string, string>;
    }>('SELECT * FROM transactions WHERE id = ANY($1::uuid[])', [ids]);
    const postings = await db.query<{
      transaction_id: string;
      account_id: string;
      code: string;
      amount: string;
      currency: string;
    }>(
      `SELECT p.transaction_id, p.account_id, a.code, p.amount, p.currency
       FROM postings p JOIN accounts a ON a.id = p.account_id
       WHERE p.transaction_id = ANY($1::uuid[]) ORDER BY p.id`,
      [ids],
    );
    const byTx = new Map<string, PostingView[]>();
    for (const p of postings.rows) {
      const amount = BigInt(p.amount);
      const list = byTx.get(p.transaction_id) ?? [];
      list.push({
        accountId: p.account_id,
        accountCode: p.code,
        direction: amount > 0n ? 'debit' : 'credit',
        amount: (amount < 0n ? -amount : amount).toString(),
        currency: p.currency,
      });
      byTx.set(p.transaction_id, list);
    }
    const byId = new Map(
      txs.rows.map((t) => [
        t.id,
        {
          id: t.id,
          description: t.description,
          effectiveAt: t.effective_at.toISOString(),
          postedAt: t.posted_at.toISOString(),
          reversesId: t.reverses_id,
          reversedBy: t.reversed_by,
          metadata: t.metadata,
          postings: byTx.get(t.id) ?? [],
        } satisfies TransactionView,
      ]),
    );
    // Preserve the caller's ordering.
    return ids.map((id) => byId.get(id)).filter((t): t is TransactionView => Boolean(t));
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function isUuid(s: string): boolean {
  return UUID_RE.test(s);
}

export function encodeCursor(effectiveAt: string, id: string): string {
  return Buffer.from(JSON.stringify([effectiveAt, id])).toString('base64url');
}

export function decodeCursor(cursor: string): { effectiveAt: string; id: string } {
  try {
    const [effectiveAt, id] = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as [
      string,
      string,
    ];
    if (typeof effectiveAt !== 'string' || !isUuid(id) || Number.isNaN(Date.parse(effectiveAt))) {
      throw new Error('bad cursor');
    }
    return { effectiveAt, id };
  } catch {
    throw new DomainError('VALIDATION_ERROR', 'invalid cursor');
  }
}
