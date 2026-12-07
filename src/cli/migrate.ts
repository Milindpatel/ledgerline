import { loadConfig } from '../config.js';
import { migrate } from '../db/migrate.js';
import { createPool } from '../db/pool.js';

const pool = createPool(loadConfig().DATABASE_URL);
const applied = await migrate(pool);
console.info(applied.length ? `applied: ${applied.join(', ')}` : 'schema up to date');
await pool.end();
