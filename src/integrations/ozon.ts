/** Адаптер Ozon: отправления (продажи + комиссия/логистика) и реклама (Performance API). */
import { kop, MarketplaceAdapter, type ExpenseOp, type Operation, type RawRecord } from './base.ts';

export class OzonAdapter extends MarketplaceAdapter {
  readonly code = 'ozon';

  fetch(): RawRecord[] {
    // В проде: POST /v3/posting/fbo/list (+ /v3/finance/transaction/list) с пагинацией
    // и окном дат с перекрытием (например, последние 30 дней), чтобы ловить изменения задним числом.
    const postings = (this.load('ozon_postings.json').result ?? []).map(
      (p: any): RawRecord => ({ kind: 'posting', externalId: p.posting_number, payload: p }));
    const ads = (this.load('ozon_ads.json').rows ?? []).map(
      (r: any): RawRecord => ({ kind: 'ads', externalId: `${r.campaign_id}:${r.date}:${r.sku}`, payload: r }));
    return [...postings, ...ads];
  }

  normalize(raw: RawRecord): Operation[] {
    const p = raw.payload;
    if (raw.kind === 'ads') {
      return [{ type: 'expense', externalId: `ads:${raw.externalId}`, category: 'advertising',
        amountKop: kop(p.spend), date: p.date, externalProductId: String(p.sku) }];
    }
    if (p.status === 'cancelled') return [];
    const date: string = p.in_process_at.slice(0, 10);
    const fin = new Map<number, any>((p.financial_data?.products ?? []).map((f: any) => [f.sku, f]));
    return p.products.map((item: any): Operation => {
      const ext = `${p.posting_number}:${item.sku}`;
      const f = fin.get(item.sku) ?? {};
      const services = Object.values(f.item_services ?? {}).reduce((s: number, v) => s + Number(v), 0);
      const expenses: ExpenseOp[] = [
        { type: 'expense', externalId: `${ext}:commission`, category: 'commission', amountKop: kop(f.commission_amount), date },
        { type: 'expense', externalId: `${ext}:logistics`, category: 'logistics', amountKop: kop(services), date },
      ];
      return { type: 'sale', externalId: ext, externalProductId: String(item.sku), date, qty: Number(item.quantity),
        unitPriceKop: kop(item.price), expenses: expenses.filter((e) => e.amountKop) };
    });
  }
}
