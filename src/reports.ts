/** Сборка отчётов из SQL-запросов db/reports.sql. Суммы — в копейках. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { all, get, ROOT, type DB, type Row } from './db.ts';

export const MIN_DATE = '0000-01-01';
export const MAX_DATE = '9999-12-31';
const EXPENSE_KINDS = ['commission', 'logistics', 'advertising', 'other_expenses'] as const;
const SUM_FIELDS = ['units', 'revenue', 'cogs', 'commission', 'logistics', 'advertising', 'other_expenses', 'profit'] as const;

let cache: Record<string, string> | null = null;
export function queries(): Record<string, string> {
  if (!cache) {
    const parts = readFileSync(path.join(ROOT, 'db', 'reports.sql'), 'utf8').split(/^-- name:\s*(\w+)\s*$/m);
    cache = {};
    for (let i = 1; i < parts.length; i += 2) cache[parts[i]] = parts[i + 1].trim();
  }
  return cache;
}

export interface Filter { dateFrom?: string | null; dateTo?: string | null; productId?: number | null; marketplace?: string | null }

export function runReport<T = Row>(db: DB, name: string, f: Filter = {}): T[] {
  const sql = queries()[name];
  const params: Record<string, string | number | null> = {
    date_from: f.dateFrom || MIN_DATE,
    date_to: f.dateTo || MAX_DATE,
    product_id: f.productId ?? null,
    marketplace: f.marketplace ?? null,
  };
  // node:sqlite отвергает параметры, которых нет в запросе, — передаём только используемые
  return all<T>(db, sql, Object.fromEntries(Object.entries(params).filter(([k]) => sql.includes(`:${k}`))));
}

export const margin = (profit: number, revenue: number) => (revenue ? Math.round((1000 * profit) / revenue) / 10 : null);

function aggregate(rows: Row[], key: 'product' | 'marketplace'): Row[] {
  const agg = new Map<unknown, Row>();
  for (const r of rows) {
    let a = agg.get(r[key]);
    if (!a) {
      a = { [key]: r[key], ...(key === 'product' ? { product_id: r.product_id } : {}) };
      for (const f of SUM_FIELDS) a[f] = 0;
      agg.set(r[key], a);
    }
    for (const f of SUM_FIELDS) a[f] += r[f] ?? 0;
  }
  return [...agg.values()]
      .map((a): Row => {
      const expenses = EXPENSE_KINDS.reduce((s, k) => s + a[k], 0);
      return { ...a, expenses, margin: margin(a.profit, a.revenue) };
    })
    .sort((x, y) => y.profit - x.profit);
}

export function stock(db: DB, dateTo?: string | null) {
  const batches = runReport(db, 'stock_on_date', { dateTo })
    .filter((b) => b.remaining_qty !== 0)
    .map((b): Row => ({ ...b, value: b.remaining_qty * b.unit_cost_kop }));
  const byProduct = new Map<number, Row>();
  for (const b of batches) {
    const p = byProduct.get(b.product_id) ?? { product_id: b.product_id, product: b.product, qty: 0, value: 0 };
    p.qty += b.remaining_qty;
    p.value += b.value;
    byProduct.set(b.product_id, p);
  }
  const products = [...byProduct.values()].map((p): Row => ({ ...p, avg_cost: p.qty ? Math.round(p.value / p.qty) : 0 }));
  return {
    batches,
    by_product: products,
    total_qty: batches.reduce((s, b) => s + b.remaining_qty, 0),
    total_value: batches.reduce((s, b) => s + b.value, 0),
  };
}

export function dashboard(db: DB, dateFrom?: string | null, dateTo?: string | null) {
  const period = { dateFrom, dateTo };
  const rows = runReport(db, 'pnl_by_product_marketplace', period);
  const totals: Row = {};
  for (const f of SUM_FIELDS) totals[f] = rows.reduce((s, r) => s + r[f], 0);
  totals.expenses = EXPENSE_KINDS.reduce((s, k) => s + totals[k], 0);
  totals.gross_profit = totals.revenue - totals.cogs;
  totals.margin = margin(totals.profit, totals.revenue);

  const sales = runReport(db, 'sales_detail', period);
  const st = stock(db, dateTo);
  const warnings = [
    ...sales.filter((s) => s.shortage).map((s) =>
      `Продажа #${s.id} (${s.product}, ${s.sale_date}): не хватило остатка — себестоимость рассчитана не полностью`),
    ...st.by_product.filter((p) => p.qty < 0).map((p) => `${p.product}: отрицательный остаток (${p.qty} шт.)`),
  ];
  const bounds = get<{ min: string; max: string }>(db, `SELECT MIN(d) AS min, MAX(d) AS max FROM (
      SELECT sale_date d FROM sales UNION ALL SELECT doc_date FROM purchases UNION ALL SELECT expense_date FROM expenses)`)!;

  return {
    period: { from: dateFrom ?? null, to: dateTo ?? null, data_from: bounds.min, data_to: bounds.max },
    totals,
    by_product: aggregate(rows, 'product'),
    by_marketplace: aggregate(rows, 'marketplace'),
    matrix: rows,
    daily: runReport(db, 'daily', period),
    stock: st,
    warnings,
  };
}

const CATEGORY_METRICS = ['commission', 'logistics', 'advertising'];

/** Из каких операций сложился показатель: строки выручки, списаний FIFO, расходов или партий остатка. */
export function drilldown(db: DB, metric: string, f: Filter = {}) {
  const out: Row = { metric };
  if (['revenue', 'profit', 'margin', 'gross_profit'].includes(metric)) out.revenue = runReport(db, 'drill_revenue', f);
  if (['cogs', 'profit', 'margin', 'gross_profit'].includes(metric)) out.cogs = runReport(db, 'drill_cogs', f);
  if (['expenses', 'profit', 'margin', ...CATEGORY_METRICS].includes(metric)) {
    const exp = runReport(db, 'drill_expenses', f);
    out.expenses = CATEGORY_METRICS.includes(metric) ? exp.filter((e) => e.category === metric) : exp;
  }
  if (metric === 'stock') {
    out.stock = stock(db, f.dateTo).batches.filter((b) => f.productId == null || b.product_id === f.productId);
    out.stock_total = out.stock.reduce((s: number, b: Row) => s + b.value, 0);
  }
  for (const key of ['revenue', 'cogs', 'expenses']) {
    if (out[key]) out[`${key}_total`] = out[key].reduce((s: number, r: Row) => s + r.amount_kop, 0);
  }
  return out;
}
