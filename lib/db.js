// PostgreSQL connection, migrations and a transaction helper.
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CATEGORIES, BUSINESS_CATEGORIES } from './categorize.js';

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

export async function seedCategories(db, bookId, kind = 'business') {
  const list = kind === 'personal' ? DEFAULT_CATEGORIES.map(([n, k]) => [n, k, '']) : BUSINESS_CATEGORIES;
  await db.query(
    `INSERT INTO categories (book_id, name, kind, tax_line, sort)
     SELECT $1, n, k, t, s FROM unnest($2::text[], $3::text[], $4::text[], $5::int[]) AS v(n, k, t, s) ON CONFLICT DO NOTHING`,
    [bookId, list.map(c => c[0]), list.map(c => c[1]), list.map(c => c[2]), list.map((_, i) => i)],
  );
}

export async function createBook(db, { name, kind = 'business', ownerId }) {
  const { rows: [book] } = await db.query('INSERT INTO books (name, kind, created_by) VALUES ($1, $2, $3) RETURNING id', [name, kind, ownerId]);
  await db.query("INSERT INTO book_members (book_id, user_id, role) VALUES ($1, $2, 'owner')", [book.id, ownerId]);
  await seedCategories(db, book.id, kind);
  return book.id;
}
