import type { FastifyPluginAsync } from 'fastify';
import { readAll } from '../../store/eventStore.js';
import type { Services } from '../app.js';
import { EventsQuery, parse } from '../schemas.js';

export const systemRoutes =
  ({ pool, ledger }: Services): FastifyPluginAsync =>
  async (app) => {
    app.get('/health', async (_req, reply) => {
      try {
        await pool.query('SELECT 1');
        return { status: 'ok', db: 'up' };
      } catch {
        return reply.code(503).send({ status: 'degraded', db: 'down' });
      }
    });

    app.get('/reports/trial-balance', async () => ({ data: await ledger.trialBalance() }));

    /** Raw event feed for downstream consumers (pull-based alternative to webhooks). */
    app.get('/events', async (req) => {
      const q = parse(EventsQuery, req.query);
      const data = await readAll(pool, q.after, q.limit);
      return { data, nextAfter: data.length ? data[data.length - 1]!.seq : q.after };
    });
  };
