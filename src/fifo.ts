/**
 * Себестоимость реализованного товара методом FIFO.
 *
 * Ядро — чистая функция `allocate()`: партии, продажи и возвраты на входе,
 * строки распределения на выходе. От БД она не зависит, поэтому легко тестируется.
 * `recalculate()` загружает данные из БД, вызывает `allocate()` и полностью
 * перезаписывает таблицу fifo_allocations.
 *
 * Почему полный пересчёт: данные маркетплейсов меняются задним числом,
 * и изменение любой ранней операции сдвигает FIFO-очередь для всех
 * последующих продаж товара. В продакшене пересчитываем по затронутому
 * товару с даты самого раннего изменения.
 */
import { all, run, type DB } from './db.ts';

export interface Batch { id: number; productId: number; date: string; qty: number; unitCostKop: number }
export interface Sale { id: number; productId: number; date: string; qty: number }
export interface Return { id: number; saleId: number; date: string; qty: number }
export interface Allocation {
  saleId: number;
  returnId: number | null;
  purchaseItemId: number | null; // null — продали больше, чем было на остатке
  eventDate: string;
  qty: number;                   // >0 списание, <0 восстановление возвратом
  unitCostKop: number;
  isShortage: boolean;
}

// Порядок событий внутри дня: приход -> продажи -> возвраты
// (возврат в день продажи должен обрабатываться после самой продажи).
const ORDER = { purchase: 0, sale: 1, return: 2 } as const;

type Event =
  | { kind: 'purchase'; date: string; id: number; obj: Batch }
  | { kind: 'sale'; date: string; id: number; obj: Sale }
  | { kind: 'return'; date: string; id: number; obj: Return };

export function allocate(batches: Batch[], sales: Sale[], returns: Return[]): Allocation[] {
  const events: Event[] = [
    ...batches.map((b) => ({ kind: 'purchase' as const, date: b.date, id: b.id, obj: b })),
    ...sales.map((s) => ({ kind: 'sale' as const, date: s.date, id: s.id, obj: s })),
    ...returns.map((r) => ({ kind: 'return' as const, date: r.date, id: r.id, obj: r })),
  ];
  events.sort((a, b) => a.date.localeCompare(b.date) || ORDER[a.kind] - ORDER[b.kind] || a.id - b.id);

  const remaining = new Map<number, number>();      // batchId -> остаток
  const queue = new Map<number, Batch[]>();         // productId -> партии в порядке поступления
  const bySale = new Map<number, Allocation[]>();   // saleId -> его строки (для возвратов)
  const saleIds = new Set(sales.map((s) => s.id));
  const result: Allocation[] = [];
  const push = (a: Allocation) => {
    result.push(a);
    if (!bySale.has(a.saleId)) bySale.set(a.saleId, []);
    bySale.get(a.saleId)!.push(a);
  };

  for (const ev of events) {
    if (ev.kind === 'purchase') {
      remaining.set(ev.obj.id, ev.obj.qty);
      if (!queue.has(ev.obj.productId)) queue.set(ev.obj.productId, []);
      queue.get(ev.obj.productId)!.push(ev.obj);
    } else if (ev.kind === 'sale') {
      let need = ev.obj.qty;
      for (const b of queue.get(ev.obj.productId) ?? []) {
        if (need === 0) break;
        const take = Math.min(need, remaining.get(b.id)!);
        if (take > 0) {
          remaining.set(b.id, remaining.get(b.id)! - take);
          need -= take;
          push({ saleId: ev.obj.id, returnId: null, purchaseItemId: b.id, eventDate: ev.date, qty: take, unitCostKop: b.unitCostKop, isShortage: false });
        }
      }
      if (need > 0) {
        push({ saleId: ev.obj.id, returnId: null, purchaseItemId: null, eventDate: ev.date, qty: need, unitCostKop: 0, isShortage: true });
      }
    } else {
      const r = ev.obj;
      if (!saleIds.has(r.saleId)) continue;
      // Возвращаем товар в те партии, из которых он был списан,
      // начиная с последней списанной (обратный порядок).
      const net = new Map<string, { batchId: number | null; cost: number; shortage: boolean; qty: number }>();
      for (const a of bySale.get(r.saleId) ?? []) {
        const key = `${a.purchaseItemId}|${a.unitCostKop}|${a.isShortage}`;
        const cur = net.get(key) ?? { batchId: a.purchaseItemId, cost: a.unitCostKop, shortage: a.isShortage, qty: 0 };
        cur.qty += a.qty;
        net.set(key, cur);
      }
      let back = r.qty;
      for (const n of [...net.values()].reverse()) {
        if (back === 0) break;
        const take = Math.min(back, n.qty);
        if (take <= 0) continue;
        back -= take;
        if (n.batchId !== null) remaining.set(n.batchId, remaining.get(n.batchId)! + take);
        push({ saleId: r.saleId, returnId: r.id, purchaseItemId: n.batchId, eventDate: ev.date, qty: -take, unitCostKop: n.cost, isShortage: n.shortage });
      }
    }
  }
  return result;
}

export function remainingByBatch(batches: Batch[], allocations: Allocation[]): Map<number, number> {
  const rest = new Map(batches.map((b) => [b.id, b.qty]));
  for (const a of allocations) {
    if (a.purchaseItemId !== null) rest.set(a.purchaseItemId, rest.get(a.purchaseItemId)! - a.qty);
  }
  return rest;
}

/** Пересчитать FIFO по всей базе. Возвращает число строк распределения. */
export function recalculate(db: DB): number {
  const batches = all<Batch>(db, `SELECT pi.id, pi.product_id AS productId, p.doc_date AS date, pi.qty, pi.unit_cost_kop AS unitCostKop
                                  FROM purchase_items pi JOIN purchases p ON p.id = pi.purchase_id`);
  const sales = all<Sale>(db, 'SELECT id, product_id AS productId, sale_date AS date, qty FROM sales');
  const returns = all<Return>(db, 'SELECT id, sale_id AS saleId, return_date AS date, qty FROM returns');
  const allocations = allocate(batches, sales, returns);
  run(db, 'DELETE FROM fifo_allocations');
  const insert = db.prepare(`INSERT INTO fifo_allocations (sale_id, return_id, purchase_item_id, event_date, qty, unit_cost_kop, is_shortage)
                             VALUES (?, ?, ?, ?, ?, ?, ?)`);
  for (const a of allocations) {
    insert.run(a.saleId, a.returnId, a.purchaseItemId, a.eventDate, a.qty, a.unitCostKop, a.isShortage ? 1 : 0);
  }
  return allocations.length;
}
