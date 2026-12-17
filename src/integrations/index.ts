/** Реестр адаптеров маркетплейсов. Новая площадка = новый адаптер в ADAPTERS. */
import type { DB } from '../db.ts';
import { MOCK_DIR, sync, type SyncStats } from './base.ts';
import { OzonAdapter } from './ozon.ts';
import { WildberriesAdapter } from './wb.ts';

export { MOCK_DIR } from './base.ts';

export const ADAPTERS = [OzonAdapter, WildberriesAdapter];

export function runAll(db: DB, mockDir: string = MOCK_DIR): Record<string, SyncStats> {
  const out: Record<string, SyncStats> = {};
  for (const Adapter of ADAPTERS) {
    const adapter = new Adapter(mockDir);
    out[adapter.code] = sync(db, adapter);
  }
  return out;
}
