import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyReply } from 'fastify';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from '../db/pool.js';
import { DomainError } from '../domain/errors.js';
import type { MutationResult } from '../services/idempotency.js';
import { LedgerService } from '../services/ledgerService.js';
import { WebhookService } from '../services/webhookService.js';
import { accountRoutes } from './routes/accounts.js';
import { systemRoutes } from './routes/system.js';
import { transactionRoutes } from './routes/transactions.js';
import { webhookRoutes } from './routes/webhooks.js';

export interface AppDeps {
  pool: Pool;
  logLevel?: string;
}

export interface Services {
  pool: Pool;
  ledger: LedgerService;
  webhooks: WebhookService;
}

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../public');

export function sendMutation<T>(reply: FastifyReply, result: MutationResult<T>): FastifyReply {
  if (result.replayed) reply.header('idempotent-replayed', 'true');
  return reply.code(result.status).send(result.body);
}

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: { level: deps.logLevel ?? 'info' },
    bodyLimit: 256 * 1024,
  });

  const services: Services = {
    pool: deps.pool,
    ledger: new LedgerService(deps.pool),
    webhooks: new WebhookService(deps.pool),
  };

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof DomainError) {
      return reply.code(err.status).send({
        error: { code: err.code, message: err.message, details: err.details },
      });
    }
    const pgCode = (err as { code?: string }).code;
    if (pgCode === '23505') {
      return reply
        .code(409)
        .send({ error: { code: 'CONFLICT', message: 'resource already exists' } });
    }
    if (pgCode === '22007' || pgCode === '22008' || pgCode === '22P02') {
      return reply
        .code(400)
        .send({ error: { code: 'VALIDATION_ERROR', message: 'invalid input value' } });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({
        error: {
          code: status === 400 ? 'VALIDATION_ERROR' : 'BAD_REQUEST',
          message: (err as Error).message,
        },
      });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'internal server error' } });
  });

  app.setNotFoundHandler((req, reply) =>
    reply
      .code(404)
      .send({ error: { code: 'NOT_FOUND', message: `route ${req.method} ${req.url} not found` } }),
  );

  await app.register(fastifyStatic, { root: PUBLIC_DIR, prefix: '/' });
  await app.register(systemRoutes(services));
  await app.register(accountRoutes(services));
  await app.register(transactionRoutes(services));
  await app.register(webhookRoutes(services));

  return app;
}
