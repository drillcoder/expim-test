/** Тестовые данные: справочник товаров, поступления, импорт из mock-API и пересчёт FIFO. */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { DATA_DIR, get, initSchema, rubToKop, run, tx, type DB } from './db.ts';
import { recalculate } from './fifo.ts';
import { runAll } from './integrations/index.ts';

interface SeedProduct { sku: string; name: string; listings: { marketplace: string; external_id: string; seller_article?: string }[] }
interface SeedPurchase { external_id: string; doc_date: string; doc_no?: string; supplier?: string; items: { sku: string; qty: number; unit_cost: number }[] }

const readJson = <T>(file: string): T => JSON.parse(readFileSync(file, 'utf8')) as T;
const productIdBySku = (db: DB, sku: string) => get<{ id: number }>(db, 'SELECT id FROM products WHERE sku = ?', [sku])!.id;

/** Справочник товаров + сопоставления с площадками + поступления (как из учётной системы). */
export function seedMasterData(db: DB, dataDir: string = DATA_DIR): void {
  tx(db, () => {
    for (const p of readJson<SeedProduct[]>(path.join(dataDir, 'products.json'))) {
      run(db, 'INSERT OR IGNORE INTO products(sku, name) VALUES (?, ?)', [p.sku, p.name]);
      const pid = productIdBySku(db, p.sku);
      for (const l of p.listings) {
        run(db, `INSERT OR IGNORE INTO marketplace_products(product_id, marketplace, external_id, seller_article)
                 VALUES (?, ?, ?, ?)`, [pid, l.marketplace, l.external_id, l.seller_article ?? null]);
      }
    }
    for (const doc of readJson<SeedPurchase[]>(path.join(dataDir, 'purchases.json'))) {
      if (get(db, "SELECT 1 FROM purchases WHERE source = 'seed' AND external_id = ?", [doc.external_id])) continue;
      const { id } = run(db, `INSERT INTO purchases(doc_date, doc_no, supplier, source, external_id)
                              VALUES (?, ?, ?, 'seed', ?)`, [doc.doc_date, doc.doc_no ?? null, doc.supplier ?? null, doc.external_id]);
      for (const it of doc.items) {
        run(db, 'INSERT INTO purchase_items(purchase_id, product_id, qty, unit_cost_kop) VALUES (?, ?, ?, ?)',
          [id, productIdBySku(db, it.sku), it.qty, rubToKop(it.unit_cost)]);
      }
    }
  });
}

const TABLES = ['fifo_allocations', 'raw_api_events', 'integration_runs', 'expenses', 'returns', 'sales',
  'purchase_items', 'purchases', 'marketplace_products', 'products', 'marketplaces'];

/** Пересоздать БД из тестовых данных: справочники + поступления + импорт из mock-API + FIFO. */
export function reset(db: DB) {
  db.exec('DROP VIEW IF EXISTS v_ledger;' + TABLES.map((t) => `DROP TABLE IF EXISTS ${t};`).join(''));
  initSchema(db);
  seedMasterData(db);
  return tx(db, () => {
    const stats = runAll(db);
    recalculate(db);
    return stats;
  });
}
