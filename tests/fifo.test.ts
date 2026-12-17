/** Тесты чистой логики FIFO (без БД). */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { allocate, remainingByBatch, type Allocation, type Batch, type Sale } from '../src/fifo.ts';

const A = 1;
const B = 2;

// Данные из тестового задания (в копейках)
const batches: Batch[] = [
  { id: 1, productId: A, date: '2026-12-01', qty: 1, unitCostKop: 80000 },
  { id: 2, productId: A, date: '2026-12-03', qty: 3, unitCostKop: 100000 },
  { id: 3, productId: B, date: '2026-12-04', qty: 5, unitCostKop: 60000 },
];
const sales: Sale[] = [
  { id: 1, productId: A, date: '2026-12-05', qty: 2 }, // Ozon
  { id: 2, productId: A, date: '2026-12-06', qty: 1 }, // WB
  { id: 3, productId: B, date: '2026-12-07', qty: 2 }, // Ozon
];

const costBySale = (allocs: Allocation[]) => {
  const out: Record<number, number> = {};
  for (const a of allocs) out[a.saleId] = (out[a.saleId] ?? 0) + a.qty * a.unitCostKop;
  return out;
};

describe('FIFO', () => {
  test('себестоимость и остатки на данных из задания', () => {
    const allocs = allocate(batches, sales, []);
    // 1×800 + 1×1000 = 1800; 1×1000; 2×600 = 1200
    assert.deepEqual(costBySale(allocs), { 1: 180000, 2: 100000, 3: 120000 });
    const rest = remainingByBatch(batches, allocs);
    assert.deepEqual(Object.fromEntries(rest), { 1: 0, 2: 1, 3: 3 });
    assert.equal(batches.reduce((s, b) => s + rest.get(b.id)! * b.unitCostKop, 0), 280000);
  });

  test('нехватка остатка помечается, а не скрывается', () => {
    const allocs = allocate(batches, [...sales, { id: 4, productId: A, date: '2026-12-08', qty: 3 }], [])
      .filter((a) => a.saleId === 4); // остался 1 шт. А, продаём 3
    assert.equal(allocs.filter((a) => !a.isShortage).reduce((s, a) => s + a.qty, 0), 1);
    assert.equal(allocs.filter((a) => a.isShortage).reduce((s, a) => s + a.qty, 0), 2);
  });

  test('партия, поступившая после продажи, не участвует в её себестоимости', () => {
    const allocs = allocate([...batches, { id: 4, productId: A, date: '2026-12-10', qty: 10, unitCostKop: 50000 }], sales, []);
    assert.equal(costBySale(allocs)[1], 180000);
    assert.ok(!allocs.some((a) => a.purchaseItemId === 4));
  });

  test('возврат в день продажи восстанавливает последнюю списанную партию', () => {
    // вернули 1 шт. из продажи №1 (списано 800 + 1000) в тот же день
    const allocs = allocate(batches, sales, [{ id: 1, saleId: 1, date: '2026-12-05', qty: 1 }]);
    const ret = allocs.filter((a) => a.returnId === 1).map((a) => [a.purchaseItemId, a.qty]);
    assert.deepEqual(ret, [[2, -1]]); // вернулась партия по 1000
    assert.equal(costBySale(allocs)[1], 80000);
    // партия 2: 3 − 1 (продажа 1) + 1 (возврат) − 1 (продажа 2) = 2
    assert.equal(remainingByBatch(batches, allocs).get(2), 2);
  });
});
