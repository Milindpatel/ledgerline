import type { Queryable } from '../db/pool.js';
import { DomainError } from '../domain/errors.js';
import type { LedgerEvent, RecordedEvent } from '../domain/events.js';
import { WEBHOOK_TOPICS } from '../domain/events.js';

interface EventRow {
  seq: string;
  stream_id: string;
  stream_type: 'account' | 'transaction';
  version: number;
  type: LedgerEvent['type'];
  payload: LedgerEvent['data'];
  recorded_at: Date;
}

function toRecorded(row: EventRow): RecordedEvent {
  return {
    seq: row.seq,
    streamId: row.stream_id,
    streamType: row.stream_type,
    version: row.version,
    type: row.type,
    data: row.payload,
    recordedAt: row.recorded_at.toISOString(),
  } as RecordedEvent;
}

export interface AppendOptions {
  streamId: string;
  streamType: 'account' | 'transaction';
  /** Version the caller last saw; 0 for a brand-new stream. */
  expectedVersion: number;
  event: LedgerEvent;
}

/**
 * Append one event with optimistic concurrency, and enqueue webhook
 * deliveries for it in the same transaction (transactional outbox).
 * Must be called inside a DB transaction.
 */
export async function appendEvent(db: Queryable, opts: AppendOptions): Promise<RecordedEvent> {
  let row: EventRow;
  try {
    const res = await db.query<EventRow>(
      `INSERT INTO events (stream_id, stream_type, version, type, payload)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING seq, stream_id, stream_type, version, type, payload, recorded_at`,
      [opts.streamId, opts.streamType, opts.expectedVersion + 1, opts.event.type, opts.event.data],
    );
    row = res.rows[0]!;
  } catch (err) {
    if ((err as { constraint?: string }).constraint === 'events_stream_version_uniq') {
      throw new DomainError(
        'VERSION_CONFLICT',
        `stream ${opts.streamId} was modified concurrently (expected version ${opts.expectedVersion})`,
      );
    }
    throw err;
  }

  await db.query(
    `INSERT INTO webhook_deliveries (subscription_id, event_seq)
     SELECT id, $1 FROM webhook_subscriptions
     WHERE active AND ($2 = ANY(event_types) OR '*' = ANY(event_types))`,
    [row.seq, WEBHOOK_TOPICS[opts.event.type]],
  );

  return toRecorded(row);
}

export async function readStream(db: Queryable, streamId: string): Promise<RecordedEvent[]> {
  const res = await db.query<EventRow>(
    `SELECT seq, stream_id, stream_type, version, type, payload, recorded_at
     FROM events WHERE stream_id = $1 ORDER BY version`,
    [streamId],
  );
  return res.rows.map(toRecorded);
}

export async function readAll(
  db: Queryable,
  afterSeq: string | bigint = 0n,
  limit = 500,
): Promise<RecordedEvent[]> {
  const res = await db.query<EventRow>(
    `SELECT seq, stream_id, stream_type, version, type, payload, recorded_at
     FROM events WHERE seq > $1 ORDER BY seq LIMIT $2`,
    [afterSeq.toString(), limit],
  );
  return res.rows.map(toRecorded);
}

export async function getEventBySeq(db: Queryable, seq: string): Promise<RecordedEvent | null> {
  const res = await db.query<EventRow>(
    `SELECT seq, stream_id, stream_type, version, type, payload, recorded_at
     FROM events WHERE seq = $1`,
    [seq],
  );
  return res.rows[0] ? toRecorded(res.rows[0]) : null;
}
