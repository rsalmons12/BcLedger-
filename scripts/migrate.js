import { createPool, migrate } from '../lib/db.js';
const pool = createPool();
await migrate(pool);
await pool.end();
console.log('Database is up to date.');
