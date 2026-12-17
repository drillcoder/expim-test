/** Ручной ввод и удаление операций. Каждое изменение — одна транзакция
 *  с последующим пересчётом FIFO, поэтому показатели всегда согласованы. */
import { get, run, rubToKop, tx, type DB } from './db.ts';
import { recalculate } from './fifo.ts';

const MARKETPLACES = new Set(['ozon', 'wb']);
const EXPENSE_FIELDS = ['commission', 'logistics', 'advertising'] as const;

export class ValidationError extends Error {}

type Input = Record<string, unknown>;

function isoDate(v: unknown): string {
  const s = String(v ?? '');
  const d = new Date(`${s}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
    throw new ValidationError(`Некорректная дата: '${s}'`);
  }
  return s;
}

function posInt(v: unknown, name: string): number {
  const n = Number(v);
  if (v === '' || v == null || !Number.isInteger(n)) throw new ValidationError(`${name}: нужно целое число`);
  if (n <= 0) throw new ValidationError(`${name}: должно быть больше нуля`);
  return n;
}

function money(v: unknown, name: string): number {
  let k: number;
  try {
    k = rubToKop(v === '' ? 0 : v);
  } catch {
    throw new ValidationError(`${name}: нужно число`);
  }
  if (k < 0) throw new ValidationError(`${name}: не может быть отрицательным`);
  return k;
}

function productId(db: DB, v: unknown): number {
  const row = get<{ id: number }>(db, 'SELECT id FROM products WHERE id = ?', [Number(v)]);
  if (!row) throw new ValidationError('Товар не найден');
  return row.id;
}

/** Изменение + пересчёт FIFO в одной транзакции. */
const commit = <T>(db: DB, fn: () => T): T => tx(db, () => {
  const result = fn();
  recalculate(db);
  return result;
});

export function addProduct(db: DB, data: Input): number {
  const name = String(data.name ?? '').trim();
  const sku = String(data.sku ?? '').trim() || name;
  if (!name) throw new ValidationError('Укажите название товара');
  if (get(db, 'SELECT 1 FROM products WHERE sku = ?', [sku])) throw new ValidationError('Товар с таким артикулом уже есть');
  return run(db, 'INSERT INTO products(sku, name) VALUES (?, ?)', [sku, name]).id;
}

export function addPurchase(db: DB, data: Input): number {
  const date = isoDate(data.date);
  const pid = productId(db, data.product_id);
  const qty = posInt(data.qty, 'Количество');
  const cost = money(data.unit_cost, 'Цена закупки');
  return commit(db, () => {
    const { id } = run(db, "INSERT INTO purchases(doc_date, doc_no, supplier, source) VALUES (?, ?, ?, 'manual')",
      [date, (data.doc_no as string) || null, (data.supplier as string) || null]);
    run(db, 'INSERT INTO purchase_items(purchase_id, product_id, qty, unit_cost_kop) VALUES (?, ?, ?, ?)', [id, pid, qty, cost]);
    return id;
  });
}

export function addSale(db: DB, data: Input): number {
  const date = isoDate(data.date);
  const mp = String(data.marketplace ?? '');
  if (!MARKETPLACES.has(mp)) throw new ValidationError('Площадка должна быть ozon или wb');
  const pid = productId(db, data.product_id);
  const qty = posInt(data.qty, 'Количество');
  const price = money(data.unit_price, 'Цена продажи');
  const expenses = EXPENSE_FIELDS.map((f) => [f, money(data[f], f)] as const);
  return commit(db, () => {
    const saleId = run(db, `INSERT INTO sales(marketplace, product_id, sale_date, qty, unit_price_kop, source)
                            VALUES (?, ?, ?, ?, ?, 'manual')`, [mp, pid, date, qty, price]).id;
    for (const [category, amount] of expenses) {
      if (amount) {
        run(db, `INSERT INTO expenses(marketplace, product_id, sale_id, expense_date, category, amount_kop, source)
                 VALUES (?, ?, ?, ?, ?, ?, 'manual')`, [mp, pid, saleId, date, category, amount]);
      }
    }
    return saleId;
  });
}

export function addReturn(db: DB, data: Input): number {
  const sale = get<{ id: number; qty: number; sale_date: string }>(db,
    'SELECT id, qty, sale_date FROM sales WHERE id = ?', [Number(data.sale_id)]);
  if (!sale) throw new ValidationError('Продажа не найдена');
  const date = isoDate(data.date || sale.sale_date);
  if (date < sale.sale_date) throw new ValidationError('Дата возврата раньше даты продажи');
  const qty = posInt(data.qty, 'Количество');
  const returned = get<{ n: number }>(db, 'SELECT COALESCE(SUM(qty), 0) AS n FROM returns WHERE sale_id = ?', [sale.id])!.n;
  if (returned + qty > sale.qty) throw new ValidationError(`Можно вернуть не более ${sale.qty - returned} шт.`);
  return commit(db, () => run(db, "INSERT INTO returns(sale_id, return_date, qty, source) VALUES (?, ?, ?, 'manual')",
    [sale.id, date, qty]).id);
}

const DELETABLE: Record<string, string> = { purchases: 'purchases', sales: 'sales', returns: 'returns' };

export function remove(db: DB, entity: string, id: number): void {
  const table = DELETABLE[entity];
  if (!table) throw new ValidationError('Неизвестный тип операции');
  commit(db, () => {
    // FIFO-распределения всё равно пересчитаются; удаляем их заранее, чтобы не мешали внешние ключи
    if (table === 'purchases') run(db, 'DELETE FROM fifo_allocations');
    if (run(db, `DELETE FROM ${table} WHERE id = ?`, [id]).changes === 0) throw new ValidationError('Запись не найдена');
  });
}
