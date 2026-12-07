import type { FastifyPluginAsync } from 'fastify';
import type { Services } from '../app.js';
import { CreateWebhookBody, IdParam, parse } from '../schemas.js';

export const webhookRoutes =
  ({ webhooks }: Services): FastifyPluginAsync =>
  async (app) => {
    app.post('/webhooks', async (req, reply) => {
      const body = parse(CreateWebhookBody, req.body);
      return reply.code(201).send(await webhooks.create(body.url, body.eventTypes));
    });

    app.get('/webhooks', async () => ({ data: await webhooks.list() }));

    app.delete('/webhooks/:id', async (req) => {
      const { id } = parse(IdParam, req.params);
      return webhooks.deactivate(id);
    });

    app.get('/webhooks/:id/deliveries', async (req) => {
      const { id } = parse(IdParam, req.params);
      return { data: await webhooks.deliveries(id) };
    });

    app.post('/webhooks/deliveries/:id/redeliver', async (req, reply) => {
      const { id } = parse(IdParam, req.params);
      await webhooks.redeliver(id);
      return reply.code(202).send({ status: 'queued' });
    });
  };
