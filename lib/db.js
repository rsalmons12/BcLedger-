// PostgreSQL connection, migrations and a transaction helper.
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CATEGORIES } from './categorize.js';

// Return NUMERIC as numbers, COUNT(*) as numbers, DATE as 'YYYY-MM-DD' strings (no time zone shifts).
pg.types.setTypeParser(1700, v => parseFloat(v));
pg.types.setTypeParser(20, v => parseInt(v, 10));
pg.types.setTypeParser(1082, v => v);

const migrationsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');

export function createPool(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) throw new Error('DATABASE_URL is not set. See README.md.');
  return new pg.Pool({ connectionString, max: Number(process.env.PG_POOL_MAX) || 10 });
}

// Applies migrations/*.sql in order, once each. Safe to run on every start.
export async function migrate(pool) {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(727274)');
    await client.query('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const done = new Set((await client.query('SELECT name FROM schema_migrations')).rows.map(r => r.name));
    for (const file of fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort()) {
      if (done.has(file)) continue;
      await client.query('BEGIN');
      try {
        await client.query(fs.readFileSync(path.join(migrationsDir, file), 'utf8'));
        await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [file]);
        await client.query('COMMIT');
        console.log('Applied migration', file);
      } catch (e) {
        await client.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await client.query('SELECT pg_advisory_unlock(727274)').catch(() => {});
    client.release();
  }
}

export async function tx(pool, fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

export async function seedCategories(db, userId) {
  await db.query(
    `INSERT INTO categories (user_id, name, kind, sort)
     SELECT $1, n, k, s FROM unnest($2::text[], $3::text[], $4::int[]) AS t(n, k, s) ON CONFLICT DO NOTHING`,
    [userId, DEFAULT_CATEGORIES.map(c => c[0]), DEFAULT_CATEGORIES.map(c => c[1]), DEFAULT_CATEGORIES.map((_, i) => i)],
  );
}
