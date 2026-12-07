import type { Pool, Queryable } from '../db/pool.js';
import { withTransaction } from '../db/pool.js';
import type { RecordedEvent } from '../domain/events.js';
import { readAll } from './eventStore.js';

/**
 * Apply one event to the read-model tables. This is the ONLY code that writes
 * projections, so live writes and full rebuilds are guaranteed to agree.
 */
export async function project(db: Queryable, e: RecordedEvent): Promise<void> {
  switch (e.type) {
    case 'AccountOpened': {
      const d = e.data as Extract<RecordedEvent['data'], { accountType: string }>;
      await db.query(
        `INSERT INTO accounts (id, code, name, type, currency, allow_negative, status, version, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8)`,
        [d.id, d.code, d.name, d.accountType, d.currency, d.allowNegative, e.version, d.openedAt],
      );
      await db.query(`INSERT INTO account_balances (account_id, updated_at) VALUES ($1, $2)`, [
        d.id,
        d.openedAt,
      ]);
      return;
    }
    case 'AccountRenamed': {
      const d = e.data as { id: string; name: string };
      await db.query(`UPDATE accounts SET name = $2, version = $3 WHERE id = $1`, [
        d.id,
        d.name,
        e.version,
      ]);
      return;
    }
    case 'AccountClosed': {
      const d = e.data as { id: string };
      await db.query(`UPDATE accounts SET status = 'closed', version = $2 WHERE id = $1`, [
        d.id,
        e.version,
      ]);
      return;
    }
    case 'TransactionPosted': {
      const d = e.data as Extract<RecordedEvent['data'], { postings: unknown }>;
      await db.query(
        `INSERT INTO transactions (id, description, effective_at, posted_at, reverses_id, metadata)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [d.id, d.description, d.effectiveAt, d.postedAt, d.reversesId, d.metadata],
      );
      for (const p of d.postings) {
        await db.query(
          `INSERT INTO postings (transaction_id, account_id, amount, currency) VALUES ($1, $2, $3, $4)`,
          [d.id, p.accountId, p.amount, p.currency],
        );
        await db.query(
          `UPDATE account_balances
             SET balance = balance + $2::bigint,
                 debits  = debits  + GREATEST($2::bigint, 0),
                 credits = credits + GREATEST(-$2::bigint, 0),
                 updated_at = $3
           WHERE account_id = $1`,
          [p.accountId, p.amount, d.postedAt],
        );
      }
      return;
    }
    case 'TransactionReversed': {
      const d = e.data as { id: string; reversalId: string };
      await db.query(`UPDATE transactions SET reversed_by = $2 WHERE id = $1`, [
        d.id,
        d.reversalId,
      ]);
      return;
    }
    default: {
      const unknown: never = e.type as never;
      throw new Error(`Unknown event type: ${String(unknown)}`);
    }
  }
}

/**
 * Throw away every projection and rebuild it by replaying the event log.
 * Runs in a single transaction so readers never see a half-built state.
 */
export async function rebuildProjections(pool: Pool): Promise<number> {
  return withTransaction(pool, async (client) => {
    await client.query('LOCK TABLE events IN SHARE MODE');
    await client.query(
      'TRUNCATE postings, account_balances, transactions, accounts RESTART IDENTITY CASCADE',
    );
    let after = '0';
    let count = 0;
    for (;;) {
      const batch = await readAll(client, after, 1000);
      if (batch.length === 0) break;
      for (const e of batch) await project(client, e);
      count += batch.length;
      after = batch[batch.length - 1]!.seq;
    }
    return count;
  });
}
