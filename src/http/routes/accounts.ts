import type { FastifyPluginAsync } from 'fastify';
import type { Services } from '../app.js';
import { sendMutation } from '../app.js';
import {
  BalanceQuery,
  IdParam,
  OpenAccountBody,
  RenameAccountBody,
  StatementQuery,
  idempotencyKey,
  parse,
  parseIfMatch,
} from '../schemas.js';

export const accountRoutes =
  ({ ledger }: Services): FastifyPluginAsync =>
  async (app) => {
    app.post('/accounts', async (req, reply) => {
      const body = parse(OpenAccountBody, req.body);
      const result = await ledger.openAccount(body, idempotencyKey(req.headers['idempotency-key']));
      reply.header('etag', `"${result.body.version}"`);
      reply.header('location', `/accounts/${result.body.id}`);
      return sendMutation(reply, result);
    });

    app.get('/accounts', async () => ({ data: await ledger.listAccounts() }));

    app.get('/accounts/:id', async (req, reply) => {
      const { id } = parse(IdParam, req.params);
      const account = await ledger.getAccount(id);
      reply.header('etag', `"${account.version}"`);
      return account;
    });

    app.patch('/accounts/:id', async (req, reply) => {
      const { id } = parse(IdParam, req.params);
      const version = parseIfMatch(req.headers['if-match']);
      const { name } = parse(RenameAccountBody, req.body);
      const account = await ledger.renameAccount(id, name, version);
      reply.header('etag', `"${account.version}"`);
      return account;
    });

    app.post('/accounts/:id/close', async (req, reply) => {
      const { id } = parse(IdParam, req.params);
      const version = parseIfMatch(req.headers['if-match']);
      const account = await ledger.closeAccount(id, version);
      reply.header('etag', `"${account.version}"`);
      return account;
    });

    app.get('/accounts/:id/balance', async (req) => {
      const { id } = parse(IdParam, req.params);
      const { at } = parse(BalanceQuery, req.query);
      return ledger.balanceAsOf(id, at ?? new Date().toISOString());
    });

    app.get('/accounts/:id/statement', async (req) => {
      const { id } = parse(IdParam, req.params);
      const { from, to } = parse(StatementQuery, req.query);
      return ledger.statement(id, from, to);
    });
  };
