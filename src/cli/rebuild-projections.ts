import { loadConfig } from '../config.js';
import { migrate } from '../db/migrate.js';
import { createPool } from '../db/pool.js';
import { rebuildProjections } from '../store/projector.js';

const pool = createPool(loadConfig().DATABASE_URL);
await migrate(pool);
const started = Date.now();
const count = await rebuildProjections(pool);
console.info(`replayed ${count} events in ${Date.now() - started}ms`);
await pool.end();
