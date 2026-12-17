/** Подключение к SQLite (встроенный node:sqlite), схема и загрузка тестовых данных. */
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const DEFAULT_DB = path.join(ROOT, 'expim.sqlite3');

export type DB = DatabaseSync;
export type Row = Record<string, any>;
type Params = Record<string, SQLInputValue> | SQLInputValue[];

export function connect(file: string = DEFAULT_DB): DB {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

// Позиционные параметры — массив, именованные (:name) — объект.
export function all<T = Row>(db: DB, sql: string, p: Params = []): T[] {
  const s = db.prepare(sql);
  return (Array.isArray(p) ? s.all(...p) : s.all(p)) as T[];
}
export function get<T = Row>(db: DB, sql: string, p: Params = []): T | undefined {
  const s = db.prepare(sql);
  return (Array.isArray(p) ? s.get(...p) : s.get(p)) as T | undefined;
}
export function run(db: DB, sql: string, p: Params = []) {
  const s = db.prepare(sql);
  const r = Array.isArray(p) ? s.run(...p) : s.run(p);
  return { id: Number(r.lastInsertRowid), changes: Number(r.changes) };
}

/** Выполнить fn в транзакции: либо всё, либо ничего. */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export function rubToKop(value: unknown): number {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) throw new TypeError(`Не число: ${String(value)}`);
  return Math.round(n * 100);
}

export function initSchema(db: DB): void {
  db.exec(readFileSync(path.join(ROOT, 'db', 'schema.sql'), 'utf8'));
  for (const [code, name] of [['ozon', 'Ozon'], ['wb', 'Wildberries']]) {
    run(db, 'INSERT OR IGNORE INTO marketplaces(code, name) VALUES (?, ?)', [code, name]);
  }
}
