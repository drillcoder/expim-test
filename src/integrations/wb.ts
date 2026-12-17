/** Адаптер Wildberries: детализация отчёта реализации (продажи, возвраты, комиссия, логистика) и реклама. */
import { kop, MarketplaceAdapter, type ExpenseOp, type Operation, type RawRecord } from './base.ts';

export class WildberriesAdapter extends MarketplaceAdapter {
  readonly code = 'wb';

  fetch(): RawRecord[] {
    // В проде: GET /api/v5/supplier/reportDetailByPeriod (пагинация по rrdid),
    // GET /adv/v2/fullstats — с учётом лимитов запросов WB.
    const report = (this.load('wb_report.json').rows ?? []).map(
      (r: any): RawRecord => ({ kind: 'sale_report', externalId: String(r.rrd_id), payload: r }));
    const ads = (this.load('wb_ads.json').rows ?? []).map(
      (r: any): RawRecord => ({ kind: 'ads', externalId: `${r.advertId}:${r.date}:${r.nmId}`, payload: r }));
    return [...report, ...ads];
  }

  normalize(raw: RawRecord): Operation[] {
    const r = raw.payload;
    if (raw.kind === 'ads') {
      return [{ type: 'expense', externalId: `ads:${raw.externalId}`, category: 'advertising',
        amountKop: kop(r.sum), date: r.date, externalProductId: String(r.nmId) }];
    }
    const date: string = r.sale_dt.slice(0, 10);
    if (r.doc_type_name === 'Возврат') {
      return [{ type: 'return', externalId: `return:${r.rrd_id}`, saleExternalId: r.srid, date, qty: Number(r.quantity) }];
    }
    const ext: string = r.srid;
    const expenses: ExpenseOp[] = [
      { type: 'expense', externalId: `${ext}:commission`, category: 'commission', amountKop: kop(r.ppvz_sales_commission), date },
      { type: 'expense', externalId: `${ext}:logistics`, category: 'logistics', amountKop: kop(r.delivery_rub), date },
    ];
    // retail_price_withdisc_rub — цена за единицу с учётом скидки
    return [{ type: 'sale', externalId: ext, externalProductId: String(r.nm_id), date, qty: Number(r.quantity),
      unitPriceKop: kop(r.retail_price_withdisc_rub), expenses: expenses.filter((e) => e.amountKop) }];
  }
}
