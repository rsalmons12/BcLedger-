import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_CATEGORIES } from './categorize.js';

export function openDb(file = process.env.LEDGER_DB || 'data/ledger.db') {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE IF NOT EXISTS categories (
      name TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK (kind IN ('spend','income','transfer')),
      sort INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL,
      account TEXT NOT NULL,
      added INTEGER NOT NULL DEFAULT 0,
      skipped INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      import_id INTEGER REFERENCES imports(id) ON DELETE CASCADE,
      account TEXT NOT NULL DEFAULT '',
      date TEXT NOT NULL,
      description TEXT NOT NULL,
      amount REAL NOT NULL,
      category TEXT NOT NULL DEFAULT 'Uncategorized',
      source TEXT NOT NULL DEFAULT 'auto' CHECK (source IN ('auto','rule','claude','manual')),
      note TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS tx_date ON transactions(date);
    CREATE TABLE IF NOT EXISTS rules (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pattern TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'you' CHECK (origin IN ('you','claude')),
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const count = db.prepare('SELECT COUNT(*) n FROM categories').get().n;
  if (!count) {
    const ins = db.prepare('INSERT INTO categories (name, kind, sort) VALUES (?, ?, ?)');
    db.transaction(() => DEFAULT_CATEGORIES.forEach(([n, k], i) => ins.run(n, k, i)))();
  }
  return db;
}
