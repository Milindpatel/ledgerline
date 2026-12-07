import type { Pool } from '../db/pool.js';
import { WEBHOOK_TOPICS } from '../domain/events.js';
import { getEventBySeq } from '../store/eventStore.js';
import { backoffDelayMs } from './backoff.js';
import { signPayload } from './signing.js';
import type { WebhookTransport } from './transport.js';

export interface WorkerOptions {
  batchSize?: number;
  maxAttempts?: number;
  pollIntervalMs?: number;
  /** How long a claimed delivery is hidden from other workers. */
  leaseSeconds?: number;
  backoff?: (attempt: number) => number;
  logger?: Pick<Console, 'info' | 'warn' | 'error'>;
}

export interface RunStats {
  claimed: number;
  delivered: number;
  retried: number;
  dead: number;
}

interface ClaimedRow {
  id: string;
  attempts: number;
  event_seq: string;
  url: string;
  secret: string;
}

/**
 * Transactional-outbox dispatcher. Many workers can run concurrently:
 * deliveries are claimed with `FOR UPDATE SKIP LOCKED` and leased by pushing
 * `next_attempt_at` forward, so HTTP calls happen outside any DB transaction
 * and a crashed worker's claims simply become visible again after the lease.
 * Delivery is at-least-once; receivers dedupe on `Ledgerline-Event-Id`.
 */
export class OutboxWorker {
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;
  private readonly opts: Required<Omit<WorkerOptions, 'logger'>> & Pick<WorkerOptions, 'logger'>;

  constructor(
    private readonly pool: Pool,
    private readonly transport: WebhookTransport,
    options: WorkerOptions = {},
  ) {
    this.opts = {
      batchSize: options.batchSize ?? 25,
      maxAttempts: options.maxAttempts ?? 8,
      pollIntervalMs: options.pollIntervalMs ?? 1000,
      leaseSeconds: options.leaseSeconds ?? 60,
      backoff: options.backoff ?? ((n) => backoffDelayMs(n)),
      logger: options.logger,
    };
  }

  async runOnce(): Promise<RunStats> {
    const claimed = await this.pool.query<ClaimedRow>(
      `WITH due AS (
         SELECT id FROM webhook_deliveries
         WHERE status = 'pending' AND next_attempt_at <= now()
         ORDER BY next_attempt_at, id
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE webhook_deliveries d
          SET attempts = d.attempts + 1,
              next_attempt_at = now() + make_interval(secs => $2)
         FROM due, webhook_subscriptions s
        WHERE d.id = due.id AND s.id = d.subscription_id
       RETURNING d.id, d.attempts, d.event_seq, s.url, s.secret`,
      [this.opts.batchSize, this.opts.leaseSeconds],
    );

    const stats: RunStats = { claimed: claimed.rowCount ?? 0, delivered: 0, retried: 0, dead: 0 };
    await Promise.all(
      claimed.rows.map(async (row) => {
        const outcome = await this.deliver(row);
        stats[outcome]++;
      }),
    );
    return stats;
  }

  private async deliver(row: ClaimedRow): Promise<'delivered' | 'retried' | 'dead'> {
    let error: string;
    try {
      const event = await getEventBySeq(this.pool, row.event_seq);
      if (!event) throw new Error(`event ${row.event_seq} missing`);
      const body = JSON.stringify({
        id: `evt_${event.seq}`,
        type: WEBHOOK_TOPICS[event.type],
        createdAt: event.recordedAt,
        data: event.data,
      });
      const res = await this.transport.send({
        url: row.url,
        body,
        headers: {
          'content-type': 'application/json',
          'user-agent': 'ledgerline-webhooks/0.1',
          'ledgerline-event-id': `evt_${event.seq}`,
          'ledgerline-delivery-attempt': String(row.attempts),
          'ledgerline-signature': signPayload(row.secret, body, Math.floor(Date.now() / 1000)),
        },
      });
      if (res.status >= 200 && res.status < 300) {
        await this.pool.query(
          `UPDATE webhook_deliveries SET status = 'delivered', delivered_at = now(), last_error = NULL WHERE id = $1`,
          [row.id],
        );
        return 'delivered';
      }
      error = `HTTP ${res.status}`;
    } catch (err) {
      error = (err as Error).message;
    }

    if (row.attempts >= this.opts.maxAttempts) {
      await this.pool.query(
        `UPDATE webhook_deliveries SET status = 'dead', last_error = $2 WHERE id = $1`,
        [row.id, error],
      );
      this.opts.logger?.warn(
        `webhook delivery ${row.id} dead after ${row.attempts} attempts: ${error}`,
      );
      return 'dead';
    }
    const delayMs = this.opts.backoff(row.attempts);
    await this.pool.query(
      `UPDATE webhook_deliveries
          SET last_error = $2, next_attempt_at = now() + make_interval(secs => $3::double precision / 1000)
        WHERE id = $1`,
      [row.id, error, delayMs],
    );
    return 'retried';
  }

  start(): void {
    this.stopped = false;
    const tick = async () => {
      if (this.stopped) return;
      this.running = true;
      let drained: boolean;
      try {
        const stats = await this.runOnce();
        drained = stats.claimed < this.opts.batchSize;
        if (stats.claimed) this.opts.logger?.info(`outbox: ${JSON.stringify(stats)}`);
      } catch (err) {
        this.opts.logger?.error(`outbox worker error: ${(err as Error).message}`);
        drained = true;
      } finally {
        this.running = false;
      }
      if (!this.stopped) this.timer = setTimeout(tick, drained ? this.opts.pollIntervalMs : 0);
    };
    void tick();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    while (this.running) await new Promise((r) => setTimeout(r, 20));
  }
}
