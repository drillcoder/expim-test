/** Сквозные тесты: тестовые данные -> импорт из mock API -> FIFO -> SQL-отчёты. */
import { afterEach, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { connect, get, type DB } from '../src/db.ts';
import { recalculate } from '../src/fifo.ts';
import { MOCK_DIR, runAll } from '../src/integrations/index.ts';
import * as ops from '../src/ops.ts';
import { dashboard, stock } from '../src/reports.ts';
import { reset } from '../src/seed.ts';

function freshDb(): DB {
  const db = connect(':memory:');
  reset(db);
  return db;
}

const count = (db: DB, table: string) => get<{ n: number }>(db, `SELECT COUNT(*) AS n FROM ${table}`)!.n;

describe('Отчёты', () => {
  let db: DB;
  beforeEach(() => { db = freshDb(); });

  test('итоги совпадают с ручным расчётом', () => {
    const t = dashboard(db).totals;
    assert.equal(t.revenue, 690000); // 3000 + 1500 + 2400
    assert.equal(t.cogs, 400000); // 1800 + 1000 + 1200
    assert.equal(t.expenses, 129000); // 550 + 300 + 440
    assert.equal(t.profit, 161000);
    assert.equal(t.margin, 23.3);
  });

  test('разрез по товарам и площадкам', () => {
    const d = dashboard(db);
    assert.deepEqual(Object.fromEntries(d.by_product.map((r) => [r.product, r.profit])), { 'Товар А': 85000, 'Товар Б': 76000 });
    assert.deepEqual(Object.fromEntries(d.by_marketplace.map((r) => [r.marketplace, r.profit])), { ozon: 141000, wb: 20000 });
  });

  test('фильтр периода и остатки на дату', () => {
    const d = dashboard(db, '2026-12-06', '2026-12-06');
    assert.equal(d.totals.revenue, 150000);
    assert.equal(d.totals.profit, 20000); // 1500 − 1000 − 150 − 50 − 100
    assert.equal(d.stock.total_value, 400000); // А: 1×1000, Б: 5×600
    assert.equal(stock(db).total_value, 280000);
  });

  test('поступление задним числом пересчитывает FIFO и снимает нехватку', () => {
    ops.addSale(db, { date: '2026-12-10', marketplace: 'wb', product_id: 1, qty: 2, unit_price: 1600 });
    assert.ok(dashboard(db).warnings.length > 0);
    ops.addPurchase(db, { date: '2026-12-08', product_id: 1, qty: 5, unit_cost: 1100 });
    const d = dashboard(db);
    assert.deepEqual(d.warnings, []);
    assert.equal(d.totals.cogs, 400000 + 100000 + 110000); // 1×1000 + 1×1100
  });

  test('валидация ввода', () => {
    assert.throws(() => ops.addSale(db, { date: '2026-12-10', marketplace: 'ozon', product_id: 1, qty: 0, unit_price: 1 }), ops.ValidationError);
    assert.throws(() => ops.addSale(db, { date: '2026-13-01', marketplace: 'ozon', product_id: 1, qty: 1, unit_price: 1 }), ops.ValidationError);
    assert.throws(() => ops.addReturn(db, { sale_id: 1, qty: 5 }), ops.ValidationError); // продано только 2
  });
});

describe('Интеграции', () => {
  let db: DB;
  let tmp: string;
  const editJson = (name: string, fn: (data: any) => void) => {
    const file = path.join(tmp, name);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    fn(data);
    writeFileSync(file, JSON.stringify(data));
  };

  beforeEach(() => {
    db = freshDb();
    tmp = mkdtempSync(path.join(tmpdir(), 'expim-'));
    cpSync(MOCK_DIR, tmp, { recursive: true });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  test('повторная загрузка идемпотентна', () => {
    const before = [count(db, 'sales'), count(db, 'expenses')];
    const stats = runAll(db, tmp);
    assert.deepEqual([count(db, 'sales'), count(db, 'expenses')], before);
    assert.equal(Object.values(stats).reduce((s, x) => s + x.inserted + x.updated, 0), 0);
  });

  test('изменение задним числом обновляет операцию и отчёт', () => {
    // Ozon задним числом изменил цену и комиссию по отправлению от 05.12
    editJson('ozon_postings.json', (d) => {
      d.result[0].products[0].price = '1400.00';
      d.result[0].financial_data.products[0].commission_amount = 280.0;
    });
    // и в отчёте WB появилась строка возврата
    editJson('wb_report.json', (d) => d.rows.push({ rrd_id: 9000002, srid: 'wb-srid-0001', nm_id: 2001, doc_type_name: 'Возврат',
      quantity: 1, retail_price_withdisc_rub: 1500.0, sale_dt: '2026-12-08T10:00:00' }));

    const stats = runAll(db, tmp);
    recalculate(db);
    assert.equal(stats.ozon.updated, 2); // продажа + комиссия
    assert.equal(stats.wb.inserted, 1); // возврат
    assert.equal(count(db, 'sales'), 3); // без дублей
    const t = dashboard(db).totals;
    // выручка: 6900 − 200 (цена) − 1500 (возврат WB); себестоимость: 4000 − 1000 (вернули партию)
    assert.equal(t.revenue, 520000);
    assert.equal(t.cogs, 300000);
    assert.equal(t.profit, 520000 - 300000 - 127000);
  });

  test('продажа несопоставленного товара учитывается в unmapped, а не теряется молча', () => {
    editJson('wb_report.json', (d) => d.rows.push({ rrd_id: 9000003, srid: 'wb-srid-0099', nm_id: 9999, doc_type_name: 'Продажа',
      quantity: 1, retail_price_withdisc_rub: 999.0, sale_dt: '2026-12-09T10:00:00' }));
    const stats = runAll(db, tmp);
    assert.equal(stats.wb.unmapped, 1);
    assert.equal(count(db, 'sales'), 3);
  });
});
