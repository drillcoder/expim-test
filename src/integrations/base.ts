/**
 * Общий конвейер интеграции с маркетплейсами.
 *
 *   fetch (API/mock) -> raw_api_events (сырые ответы, append-only)
 *                    -> normalize (адаптер площадки -> единые операции)
 *                    -> upsert по (source, external_id) + payload_hash
 *                    -> пересчёт FIFO (вызывающий код)
 *
 * Адаптер знает только формат API своей площадки. Всё остальное общее,
 * поэтому новая площадка (Яндекс Маркет, Мегамаркет) = новый адаптер.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR, get, run, type DB } from '../db.ts';

export const MOCK_DIR = path.join(DATA_DIR, 'mock_api');

export type ExpenseCategory = 'commission' | 'logistics' | 'advertising' | 'storage' | 'other';

export interface RawRecord { kind: 'posting' | 'sale_report' | 'ads'; externalId: string; payload: any }

export interface ExpenseOp {
  type: 'expense';
  externalId: string;
  category: ExpenseCategory;
  amountKop: number;
  date: string;
  externalProductId?: string | null;
}
export interface SaleOp {
  type: 'sale';
  externalId: string;
  externalProductId: string;
  date: string;
  qty: number;
  unitPriceKop: number;
  expenses: ExpenseOp[];
}
export interface ReturnOp { type: 'return'; externalId: string; saleExternalId: string; date: string; qty: number }
export type Operation = SaleOp | ExpenseOp | ReturnOp;

export interface SyncStats { fetched: number; inserted: number; updated: number; unchanged: number; unmapped: number }

/** Детерминированный JSON (ключи по алфавиту) — для стабильного хеша. */
function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stableStringify((v as any)[k])}`).join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}
export const payloadHash = (v: unknown) => createHash('sha256').update(stableStringify(v)).digest('hex').slice(0, 16);
export const kop = (v: unknown) => Math.round(Number(v ?? 0) * 100);

export abstract class MarketplaceAdapter {
  abstract readonly code: string;
  readonly mockDir: string;

  constructor(mockDir: string = MOCK_DIR) {
    this.mockDir = mockDir;
  }

  get source(): string {
    return `${this.code}_api`;
  }

  protected load(name: string): any {
    const file = path.join(this.mockDir, name);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  }

  abstract fetch(): RawRecord[];
  abstract normalize(raw: RawRecord): Operation[];
}

/** Идемпотентная загрузка: повторный запуск не создаёт дублей,
 *  изменённые задним числом операции обновляются. */
export function sync(db: DB, adapter: MarketplaceAdapter): SyncStats {
  const runId = run(db, 'INSERT INTO integration_runs(marketplace) VALUES (?)', [adapter.code]).id;
  const st: SyncStats = { fetched: 0, inserted: 0, updated: 0, unchanged: 0, unmapped: 0 };
  try {
    for (const raw of adapter.fetch()) {
      st.fetched++;
      run(db, `INSERT OR IGNORE INTO raw_api_events(run_id, marketplace, kind, external_id, payload_hash, payload)
               VALUES (?, ?, ?, ?, ?, ?)`,
        [runId, adapter.code, raw.kind, raw.externalId, payloadHash(raw.payload), JSON.stringify(raw.payload)]);
      for (const op of adapter.normalize(raw)) apply(db, adapter, op, st);
    }
    run(db, `UPDATE integration_runs SET status = 'ok', fetched = ?, inserted = ?, updated = ?, unchanged = ?, unmapped = ?
             WHERE id = ?`, [st.fetched, st.inserted, st.updated, st.unchanged, st.unmapped, runId]);
  } catch (e) {
    // фиксируем сбой загрузки в журнале запусков
    run(db, "UPDATE integration_runs SET status = 'error', error = ? WHERE id = ?", [String(e), runId]);
    throw e;
  }
  return st;
}

function productId(db: DB, marketplace: string, externalProductId: string | null | undefined): number | null {
  if (externalProductId == null) return null;
  const row = get<{ product_id: number }>(db,
    'SELECT product_id FROM marketplace_products WHERE marketplace = ? AND external_id = ?', [marketplace, String(externalProductId)]);
  return row ? row.product_id : null;
}

function apply(db: DB, adapter: MarketplaceAdapter, op: Operation, st: SyncStats): void {
  const mp = adapter.code;
  const src = adapter.source;

  if (op.type === 'sale') {
    const pid = productId(db, mp, op.externalProductId);
    if (pid === null) {
      st.unmapped++; // в проде: очередь «товар без сопоставления» для менеджера
      return;
    }
    const h = payloadHash([op.externalProductId, op.date, op.qty, op.unitPriceKop]);
    const row = get<{ id: number; payload_hash: string }>(db,
      'SELECT id, payload_hash FROM sales WHERE source = ? AND external_id = ?', [src, op.externalId]);
    let saleId: number;
    if (!row) {
      saleId = run(db, `INSERT INTO sales(marketplace, product_id, sale_date, qty, unit_price_kop, source, external_id, payload_hash)
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [mp, pid, op.date, op.qty, op.unitPriceKop, src, op.externalId, h]).id;
      st.inserted++;
    } else {
      saleId = row.id;
      if (row.payload_hash !== h) {
        run(db, `UPDATE sales SET product_id = ?, sale_date = ?, qty = ?, unit_price_kop = ?, payload_hash = ?,
                 updated_at = datetime('now') WHERE id = ?`, [pid, op.date, op.qty, op.unitPriceKop, h, saleId]);
        st.updated++;
      } else {
        st.unchanged++;
      }
    }
    for (const e of op.expenses) upsertExpense(db, mp, src, pid, saleId, e, st);
  } else if (op.type === 'expense') {
    const pid = productId(db, mp, op.externalProductId);
    if (op.externalProductId != null && pid === null) {
      st.unmapped++;
      return;
    }
    upsertExpense(db, mp, src, pid, null, op, st);
  } else {
    const sale = get<{ id: number }>(db, 'SELECT id FROM sales WHERE source = ? AND external_id = ?', [src, op.saleExternalId]);
    if (!sale) {
      st.unmapped++;
      return;
    }
    const row = get<{ id: number; qty: number; return_date: string }>(db,
      'SELECT id, qty, return_date FROM returns WHERE source = ? AND external_id = ?', [src, op.externalId]);
    if (!row) {
      run(db, 'INSERT INTO returns(sale_id, return_date, qty, source, external_id) VALUES (?, ?, ?, ?, ?)',
        [sale.id, op.date, op.qty, src, op.externalId]);
      st.inserted++;
    } else if (row.qty !== op.qty || row.return_date !== op.date) {
      run(db, 'UPDATE returns SET qty = ?, return_date = ? WHERE id = ?', [op.qty, op.date, row.id]);
      st.updated++;
    } else {
      st.unchanged++;
    }
  }
}

function upsertExpense(db: DB, mp: string, src: string, pid: number | null, saleId: number | null, e: ExpenseOp, st: SyncStats): void {
  const h = payloadHash([e.category, e.amountKop, e.date, pid, saleId]);
  const row = get<{ id: number; payload_hash: string }>(db,
    'SELECT id, payload_hash FROM expenses WHERE source = ? AND external_id = ?', [src, e.externalId]);
  if (!row) {
    run(db, `INSERT INTO expenses(marketplace, product_id, sale_id, expense_date, category, amount_kop, source, external_id, payload_hash)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [mp, pid, saleId, e.date, e.category, e.amountKop, src, e.externalId, h]);
    st.inserted++;
  } else if (row.payload_hash !== h) {
    run(db, `UPDATE expenses SET product_id = ?, sale_id = ?, expense_date = ?, category = ?, amount_kop = ?, payload_hash = ?
             WHERE id = ?`, [pid, saleId, e.date, e.category, e.amountKop, h, row.id]);
    st.updated++;
  } else {
    st.unchanged++;
  }
}
