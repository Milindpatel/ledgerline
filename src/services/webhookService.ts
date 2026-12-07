import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from '../db/pool.js';
import { DomainError } from '../domain/errors.js';
import { isUuid } from './ledgerService.js';

export interface Subscription {
  id: string;
  url: string;
  eventTypes: string[];
  active: boolean;
  createdAt: string;
}

export interface Delivery {
  id: string;
  eventSeq: string;
  status: 'pending' | 'delivered' | 'dead';
  attempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  deliveredAt: string | null;
}

interface SubRow {
  id: string;
  url: string;
  event_types: string[];
  active: boolean;
  created_at: Date;
}

const toSub = (r: SubRow): Subscription => ({
  id: r.id,
  url: r.url,
  eventTypes: r.event_types,
  active: r.active,
  createdAt: r.created_at.toISOString(),
});

export class WebhookService {
  constructor(private readonly pool: Pool) {}

  /** Returns the signing secret exactly once, at creation time. */
  async create(url: string, eventTypes: string[]): Promise<Subscription & { secret: string }> {
    const id = randomUUID();
    const secret = `whsec_${randomBytes(24).toString('base64url')}`;
    const res = await this.pool.query<SubRow>(
      `INSERT INTO webhook_subscriptions (id, url, event_types, secret)
       VALUES ($1, $2, $3, $4) RETURNING id, url, event_types, active, created_at`,
      [id, url, eventTypes, secret],
    );
    return { ...toSub(res.rows[0]!), secret };
  }

  async list(): Promise<Subscription[]> {
    const res = await this.pool.query<SubRow>(
      'SELECT id, url, event_types, active, created_at FROM webhook_subscriptions ORDER BY created_at',
    );
    return res.rows.map(toSub);
  }

  async deactivate(id: string): Promise<Subscription> {
    const res = isUuid(id)
      ? await this.pool.query<SubRow>(
          `UPDATE webhook_subscriptions SET active = FALSE WHERE id = $1
           RETURNING id, url, event_types, active, created_at`,
          [id],
        )
      : { rows: [] };
    if (!res.rows[0]) throw new DomainError('NOT_FOUND', `subscription ${id} not found`);
    return toSub(res.rows[0]);
  }

  async deliveries(subscriptionId: string, limit = 50): Promise<Delivery[]> {
    if (!isUuid(subscriptionId)) throw new DomainError('NOT_FOUND', 'subscription not found');
    const res = await this.pool.query<{
      id: string;
      event_seq: string;
      status: Delivery['status'];
      attempts: number;
      next_attempt_at: Date;
      last_error: string | null;
      delivered_at: Date | null;
    }>(
      `SELECT id, event_seq, status, attempts, next_attempt_at, last_error, delivered_at
       FROM webhook_deliveries WHERE subscription_id = $1 ORDER BY id DESC LIMIT $2`,
      [subscriptionId, limit],
    );
    return res.rows.map((r) => ({
      id: r.id,
      eventSeq: r.event_seq,
      status: r.status,
      attempts: r.attempts,
      nextAttemptAt: r.next_attempt_at.toISOString(),
      lastError: r.last_error,
      deliveredAt: r.delivered_at?.toISOString() ?? null,
    }));
  }

  /** Re-queue a dead delivery (e.g. after the receiver has been fixed). */
  async redeliver(deliveryId: string): Promise<void> {
    if (!/^\d+$/.test(deliveryId)) throw new DomainError('NOT_FOUND', 'delivery not found');
    const res = await this.pool.query(
      `UPDATE webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now()
       WHERE id = $1 AND status = 'dead'`,
      [deliveryId],
    );
    if (!res.rowCount) throw new DomainError('NOT_FOUND', 'no dead delivery with that id');
  }
}
