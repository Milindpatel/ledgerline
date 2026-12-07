import type { FastifyPluginAsync } from 'fastify';
import type { Services } from '../app.js';
import { sendMutation } from '../app.js';
import {
  IdParam,
  ListTransactionsQuery,
  PostTransactionBody,
  ReverseBody,
  idempotencyKey,
  parse,
} from '../schemas.js';

export const transactionRoutes =
  ({ ledger }: Services): FastifyPluginAsync =>
  async (app) => {
    app.post('/transactions', async (req, reply) => {
      const body = parse(PostTransactionBody, req.body);
      const result = await ledger.postTransaction(
        body,
        idempotencyKey(req.headers['idempotency-key']),
      );
      reply.header('location', `/transactions/${result.body.id}`);
      return sendMutation(reply, result);
    });

    app.get('/transactions', async (req) => {
      const q = parse(ListTransactionsQuery, req.query);
      return ledger.listTransactions(q);
    });

    app.get('/transactions/:id', async (req) => {
      const { id } = parse(IdParam, req.params);
      return ledger.getTransaction(id);
    });

    app.post('/transactions/:id/reverse', async (req, reply) => {
      const { id } = parse(IdParam, req.params);
      const { description } = parse(ReverseBody, req.body ?? undefined);
      const result = await ledger.reverseTransaction(
        id,
        description,
        idempotencyKey(req.headers['idempotency-key']),
      );
      return sendMutation(reply, result);
    });
  };
