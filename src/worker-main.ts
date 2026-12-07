import { loadConfig } from './config.js';
import { migrate } from './db/migrate.js';
import { createPool } from './db/pool.js';
import { HttpTransport, MockTransport, type WebhookRequest } from './outbox/transport.js';
import { OutboxWorker } from './outbox/worker.js';

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
await migrate(pool);

const transport =
  config.WEBHOOK_TRANSPORT === 'mock'
    ? new MockTransport((req: WebhookRequest) => {
        console.info(`[mock webhook] POST ${req.url} ${req.headers['ledgerline-event-id']}`);
        return 200;
      })
    : new HttpTransport();

const worker = new OutboxWorker(pool, transport, {
  batchSize: config.WORKER_BATCH_SIZE,
  maxAttempts: config.WEBHOOK_MAX_ATTEMPTS,
  pollIntervalMs: config.WORKER_POLL_INTERVAL_MS,
  logger: console,
});

const shutdown = async () => {
  await worker.stop();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());

console.info(`outbox worker started (transport=${config.WEBHOOK_TRANSPORT})`);
worker.start();
