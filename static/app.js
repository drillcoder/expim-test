'use strict';

// ---------- утилиты ----------
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const rub = (kop) => `${nf.format((kop || 0) / 100)} ₽`;
const pct = (v) => (v === null || v === undefined ? '—' : `${nf.format(v)}%`);
const share = (a, b) => (b ? Math.round((1000 * a) / b) / 10 : null);
const sign = (kop) => (kop < 0 ? 'neg' : kop > 0 ? 'pos' : '');
const dmy = (iso) => (iso ? iso.split('-').reverse().slice(0, 2).join('.') : '');
const MP = { ozon: 'Ozon', wb: 'WB' };
const mpTag = (m) => (m ? `<span class="tag ${m}">${MP[m] || m}</span>` : '—');
const CAT = { commission: 'Комиссия', logistics: 'Логистика', advertising: 'Реклама', storage: 'Хранение', other: 'Прочее' };
const SRC = { manual: 'вручную', seed: 'учёт', ozon_api: 'API Ozon', wb_api: 'API WB' };
const isoDate = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);

const state = { from: '', to: '', tab: 'summary', meta: null, dash: null, esMode: 'mp' };

async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
  return data;
}
const periodQs = () => `from=${state.from}&to=${state.to}`;
const periodLabel = () => (state.from || state.to ? `${state.from ? dmy(state.from) : '…'} — ${state.to ? dmy(state.to) : '…'}` : 'всё время');

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), 2600);
}
function openModal(html) { $('#modalBody').innerHTML = html; $('#modal').hidden = false; }
function closeModal() { $('#modal').hidden = true; }

function table(cols, rows, { foot, onRow, empty = 'Нет данных за период' } = {}) {
  if (!rows.length) return `<div class="empty">${empty}</div>`;
  const th = cols.map((c) => `<th class="${c.l ? 'l' : ''}">${c.h}</th>`).join('');
  const tr = rows.map((r, i) => `<tr class="${onRow ? 'click' : ''}" data-i="${i}">${cols.map((c) => `<td class="${c.l ? 'l' : ''}">${c.f(r)}</td>`).join('')}</tr>`).join('');
  const tf = foot ? `<tfoot><tr>${cols.map((c, i) => `<td class="${c.l ? 'l' : ''}">${foot[i] ?? ''}</td>`).join('')}</tr></tfoot>` : '';
  return `<table><thead><tr>${th}</tr></thead><tbody>${tr}</tbody>${tf}</table>`;
}
function bindRows(container, rows, fn) {
  container.querySelectorAll('tbody tr.click').forEach((tr) => tr.addEventListener('click', (e) => {
    if (e.target.closest('button, td.cell')) return;
    fn(rows[+tr.dataset.i]);
  }));
}
const marginCell = (m) => `${pct(m)}<span class="marginbar"><i style="width:${Math.max(0, Math.min(100, m || 0))}%;${m < 0 ? 'background:var(--neg)' : ''}"></i></span>`;

// ---------- загрузка ----------
async function load() {
  try {
    const [meta, dash] = await Promise.all([api('/api/meta'), api(`/api/dashboard?${periodQs()}`)]);
    state.meta = meta;
    state.dash = dash;
    renderWarnings(dash.warnings);
    renderSummary(dash);
    if (state.tab === 'sales') await renderSales();
    if (state.tab === 'purchases') await renderPurchases();
    if (state.tab === 'stock') renderStock(dash.stock);
    if (state.tab === 'integrations') renderRuns(meta.runs);
  } catch (e) {
    toast(e.message);
  }
}

function renderWarnings(ws) {
  $('#warnings').innerHTML = ws.length ? `<div class="warn">⚠ ${ws.map(esc).join('<br>⚠ ')}</div>` : '';
}

// ---------- сводка ----------
function renderSummary(d) {
  const t = d.totals, st = d.stock;
  const kpis = [
    { m: 'profit', l: 'Чистая прибыль', v: rub(t.profit), s: `маржинальность ${pct(t.margin)}`, main: true },
    { m: 'revenue', l: 'Выручка', v: rub(t.revenue), s: `${t.units} шт. продано` },
    { m: 'cogs', l: 'Себестоимость (FIFO)', v: rub(t.cogs), s: `валовая прибыль ${rub(t.gross_profit)}` },
    { m: 'expenses', l: 'Расходы маркетплейсов', v: rub(t.expenses), s: `${pct(share(t.expenses, t.revenue))} от выручки` },
    { m: 'margin', l: 'Маржинальность', v: pct(t.margin), s: 'прибыль ÷ выручка' },
    { m: 'stock', l: 'Деньги в остатках', v: rub(st.total_value), s: `${st.total_qty} шт. на складе` },
  ];
  $('#kpis').innerHTML = kpis.map((k) => `<button class="kpi ${k.main ? 'main' : ''}" data-m="${k.m}">
      <div class="l">${k.l}</div><div class="v">${k.v}</div><div class="s">${k.s}</div><div class="more">из чего состоит →</div></button>`).join('');
  $('#kpis').querySelectorAll('.kpi').forEach((b) => b.addEventListener('click', () => drill(b.dataset.m)));

  renderWaterfall(t);
  renderExpenseStructure(d);
  renderProducts(d.by_product, d.matrix, t);
  renderMarketplaces(d.by_marketplace, t);
  renderStockMini(st);
  renderDaily(d.daily);
}

// Как сложилась прибыль: «лесенка» в стиле P&L — строка = статья, полоса показывает,
// сколько осталось от выручки (светлая часть) и сколько съела статья (цветная).
function renderWaterfall(t) {
  const el = $('#waterfall');
  if (!t.revenue && !t.profit) { el.innerHTML = '<div class="empty">Нет продаж за период</div>'; return; }
  const mpCosts = t.commission + t.logistics + t.advertising + t.other_expenses;
  const rows = [
    { kind: 'total', l: 'Выручка', v: t.revenue, c: 'var(--c-rev)', m: 'revenue' },
    { kind: 'minus', l: 'Себестоимость', note: 'закупка товара, FIFO', v: t.cogs, c: 'var(--c-cogs)', m: 'cogs' },
    { kind: 'sub', l: 'Валовая прибыль', v: t.gross_profit, m: 'gross_profit' },
    { kind: 'minus', l: 'Комиссия', note: 'маркетплейс', v: t.commission, c: 'var(--c-commission)', m: 'commission' },
    { kind: 'minus', l: 'Логистика', note: 'маркетплейс', v: t.logistics, c: 'var(--c-logistics)', m: 'logistics' },
    { kind: 'minus', l: 'Реклама', note: 'маркетплейс', v: t.advertising, c: 'var(--c-advertising)', m: 'advertising' },
    ...(t.other_expenses ? [{ kind: 'minus', l: 'Прочие расходы', v: t.other_expenses, c: 'var(--c-other)', m: 'expenses' }] : []),
    { kind: 'sub', l: 'Чистая прибыль', v: t.profit, m: 'profit', final: true },
  ];
  // Нарастающий остаток и шкала (учитываем возможный убыток: остаток уходит ниже нуля)
  let rest = 0;
  for (const r of rows) {
    if (r.kind === 'total') rest = r.v;
    if (r.kind === 'minus') { r.from = rest; rest -= r.v; r.to = rest; }
    if (r.kind === 'sub') r.v = rest;
  }
  const lo = Math.min(0, ...rows.map((r) => (r.kind === 'minus' ? r.to : r.v)));
  const hi = Math.max(t.revenue, 1);
  const x = (v) => ((v - lo) / (hi - lo)) * 100;
  const seg = (a, b, style, cls = '') => `<i class="${cls}" style="left:${x(Math.min(a, b))}%;width:${Math.max((Math.abs(b - a) / (hi - lo)) * 100, 0.4)}%;${style}"></i>`;

  const html = rows.map((r) => {
    let bar;
    if (r.kind === 'minus') {
      bar = seg(0, Math.max(r.to, 0), '', 'rest') + seg(r.to, r.from, `background:${r.c}`);
    } else {
      const color = r.kind === 'total' ? r.c : r.v < 0 ? 'var(--neg)' : r.final ? 'var(--c-prof)' : '#7fc4a0';
      bar = seg(0, r.v, `background:${color}`);
    }
    const signTxt = r.kind === 'minus' ? '−' : r.kind === 'sub' ? '=' : '';
    const amount = r.kind === 'minus' ? `−${rub(r.v)}` : rub(r.v);
    return `<div class="pl-row ${r.kind}${r.final ? ' final' : ''}" data-m="${r.m}" title="Показать операции">
      <span class="pl-sign">${signTxt}</span>
      <span class="pl-label">${r.l}${r.note ? `<small>${r.note}</small>` : ''}</span>
      <span class="pl-amt ${r.kind === 'sub' ? sign(r.v) : ''}">${amount}</span>
      <span class="pl-pct">${pct(share(r.v, t.revenue))}</span>
      <span class="pl-track">${lo < 0 ? `<b class="pl-zero" style="left:${x(0)}%"></b>` : ''}${bar}</span></div>`;
  }).join('');

  // Из каждых 100 ₽ выручки (округлённые доли подгоняем, чтобы сумма была ровно 100)
  const parts = [Math.round((100 * t.cogs) / t.revenue), Math.round((100 * mpCosts) / t.revenue)];
  const profitPart = 100 - parts[0] - parts[1];
  const summary = t.revenue
    ? `Из каждых <b>100 ₽</b> выручки: <b>${parts[0]} ₽</b> — себестоимость товара, <b>${parts[1]} ₽</b> — расходы маркетплейсов, `
      + (profitPart >= 0 ? `<b class="pos">${profitPart} ₽</b> остаётся прибылью.` : `<b class="neg">убыток ${-profitPart} ₽</b>.`)
    : '';
  el.innerHTML = `<p class="pl-summary">${summary}</p>
    <div class="pl-head"><span></span><span></span><span>Сумма</span><span>% выручки</span><span></span></div>${html}`;
  el.querySelectorAll('.pl-row').forEach((row) => row.addEventListener('click', () => drill(row.dataset.m)));
}

// Где самые высокие расходы: всё в одних единицах — % от выручки, на общей шкале.
// Абсолютные суммы — вторичный текст: площадки и товары разного размера, сравнивать рубли нельзя.
const ES_CATS = [
  { key: 'commission', label: 'Комиссия', metric: 'commission' },
  { key: 'logistics', label: 'Логистика', metric: 'logistics' },
  { key: 'advertising', label: 'Реклама', metric: 'advertising' },
  { key: 'other_expenses', label: 'Прочее', metric: 'expenses', sw: 'other' },
];
const lc = (s) => s.charAt(0).toLowerCase() + s.slice(1);

function renderExpenseStructure(d) {
  const el = $('#expenseStructure');
  const byMp = state.esMode !== 'product';
  const ents = (byMp ? d.by_marketplace : d.by_product)
    .filter((e) => e.revenue > 0)
    .map((e) => ({
      name: byMp ? (MP[e.marketplace] || e.marketplace || 'Без площадки') : e.product,
      filter: byMp ? { marketplace: e.marketplace } : { product_id: e.product_id, product: e.product },
      revenue: e.revenue, expenses: e.expenses, share: share(e.expenses, e.revenue),
      cats: Object.fromEntries(ES_CATS.map((c) => [c.key, { amount: e[c.key], share: share(e[c.key], e.revenue) }])),
    }))
    .sort((a, b) => b.share - a.share);
  if (!ents.length) { el.innerHTML = '<div class="empty">Нет продаж за период</div>'; return; }
  const cats = ES_CATS.filter((c) => ents.some((e) => e.cats[c.key].amount));

  // Вывод словами
  const top = ents[0];
  let insight = `<b>${esc(top.name)}</b>: ${pct(top.share)} выручки уходит на расходы площадок`;
  if (ents.length > 1) {
    insight = `Дороже всего обходится <b>${esc(top.name)}</b>: ${pct(top.share)} выручки уходит на расходы `
      + `(${ents.slice(1).map((e) => `${esc(e.name)} — ${pct(e.share)}`).join(', ')}).`;
    const gaps = cats.map((c) => {
      const s = ents.map((e) => e.cats[c.key].share || 0);
      const hi = ents[s.indexOf(Math.max(...s))], lo = ents[s.indexOf(Math.min(...s))];
      return { c, hi, lo, gap: Math.max(...s) - Math.min(...s) };
    }).sort((a, b) => b.gap - a.gap)[0];
    if (gaps && gaps.gap > 0) {
      insight += ` Самая большая разница — <b>${lc(gaps.c.label)}</b>: ${esc(gaps.hi.name)} — ${pct(gaps.hi.cats[gaps.c.key].share)}, `
        + `${esc(gaps.lo.name)} — ${pct(gaps.lo.cats[gaps.c.key].share)} выручки.`;
    }
  } else {
    const big = cats.slice().sort((a, b) => top.cats[b.key].amount - top.cats[a.key].amount)[0];
    if (big) insight += `, крупнейшая статья — ${lc(big.label)} (${pct(top.cats[big.key].share)}).`;
  }

  // Полосы на общей шкале
  const axisMax = Math.max(5, Math.ceil(Math.max(...ents.map((e) => e.share)) / 5) * 5);
  const ticks = Array.from({ length: axisMax / 5 + 1 }, (_, i) => i * 5);
  const bars = ents.map((e, i) => `<div class="es-row">
      <div class="es-head"><b>${esc(e.name)}</b><span><b>${pct(e.share)}</b> выручки <span class="muted">· ${rub(e.expenses)} из ${rub(e.revenue)}</span></span></div>
      <div class="es-bar">${cats.map((c) => {
        const v = e.cats[c.key];
        if (!v.amount) return '';
        const w = (v.share / axisMax) * 100;
        return `<div style="width:${w}%;background:var(--c-${c.sw || c.key})" data-i="${i}" data-m="${c.metric}"
          title="${c.label}: ${pct(v.share)} выручки (${rub(v.amount)})">${w > 7 ? pct(v.share) : ''}</div>`;
      }).join('')}</div></div>`).join('');
  const axis = `<div class="es-axis">${ticks.map((t) => `<span style="left:${(t / axisMax) * 100}%">${t}%</span>`).join('')}</div>`;
  const legend = `<div class="legend">${cats.map((c) => `<i class="sw" style="background:var(--c-${c.sw || c.key})"></i>${lc(c.label)}`).join('')}</div>`;

  // Сравнение «статья × площадка»: где доля выше — подсвечено
  const maxIn = (key) => Math.max(...ents.map((e) => e.cats[key].share || 0));
  const cell = (e, i, key, metric) => {
    const v = e.cats[key];
    // подсвечиваем только строгий максимум: при равных долях разницы нет
    const hot = ents.length > 1 && v.share && v.share === maxIn(key)
      && ents.filter((x) => x.cats[key].share === v.share).length === 1;
    return `<td class="cell es-cell ${hot ? 'hot' : ''}" data-i="${i}" data-m="${metric}">
      <b>${pct(v.share)}</b><div class="muted">${rub(v.amount)}</div></td>`;
  };
  const tableHtml = `<table class="es-table"><thead><tr><th class="l">Статья, % выручки</th>
      ${ents.map((e) => `<th>${esc(e.name)}</th>`).join('')}</tr></thead><tbody>
    ${cats.map((c) => `<tr><td class="l"><i class="sw" style="margin-left:0;background:var(--c-${c.sw || c.key})"></i>${c.label}</td>
      ${ents.map((e, i) => cell(e, i, c.key, c.metric)).join('')}</tr>`).join('')}</tbody>
    <tfoot><tr><td class="l">Все расходы</td>${ents.map((e, i) => {
      const hot = ents.length > 1 && e === top;
      return `<td class="cell es-cell ${hot ? 'hot' : ''}" data-i="${i}" data-m="expenses"><b>${pct(e.share)}</b><div class="muted">${rub(e.expenses)}</div></td>`;
    }).join('')}</tr></tfoot></table>`;

  el.style.setProperty('--grid', `${100 / (ticks.length - 1)}%`);
  el.innerHTML = `<p class="es-insight">${insight}</p>${bars}${axis}${legend}${tableHtml}
    <p class="muted">Сравниваем доли выручки, а не рубли: ${byMp ? 'площадки' : 'товары'} разного размера. Подсвечено, где доля выше. Клик — операции.</p>`;
  el.querySelectorAll('[data-m][data-i]').forEach((n) => n.addEventListener('click', () => drill(n.dataset.m, ents[+n.dataset.i].filter)));
}

function renderProducts(rows, matrix, t) {
  const mps = [...new Set(matrix.map((r) => r.marketplace))].filter(Boolean).sort();
  const cell = (pid, mp) => {
    const r = matrix.find((x) => x.product_id === pid && x.marketplace === mp);
    return r ? `<td class="cell ${sign(r.profit)}" data-pid="${pid}" data-mp="${mp}" title="Раскрыть расчёт">${rub(r.profit)}</td>` : '<td>—</td>';
  };
  const el = $('#productTable');
  if (!rows.length) { el.innerHTML = '<div class="empty">Нет продаж за период</div>'; return; }
  el.innerHTML = `<table><thead><tr><th class="l">Товар</th><th>Продано</th><th>Выручка</th><th>Себестоимость</th><th>Расходы МП</th>
    <th>Прибыль</th><th>Маржа</th>${mps.map((m) => `<th>Прибыль ${MP[m] || m}</th>`).join('')}</tr></thead><tbody>
    ${rows.map((r, i) => `<tr class="click" data-i="${i}"><td class="l"><b>${esc(r.product)}</b></td><td>${r.units} шт.</td><td>${rub(r.revenue)}</td>
      <td>${rub(r.cogs)}</td><td>${rub(r.expenses)}</td><td class="${sign(r.profit)}"><b>${rub(r.profit)}</b></td><td>${marginCell(r.margin)}</td>
      ${mps.map((m) => cell(r.product_id, m)).join('')}</tr>`).join('')}</tbody>
    <tfoot><tr><td class="l">Итого</td><td>${t.units} шт.</td><td>${rub(t.revenue)}</td><td>${rub(t.cogs)}</td><td>${rub(t.expenses)}</td>
      <td class="${sign(t.profit)}">${rub(t.profit)}</td><td>${pct(t.margin)}</td>${mps.map(() => '<td></td>').join('')}</tr></tfoot></table>`;
  bindRows(el, rows, (r) => drill('profit', { product_id: r.product_id, product: r.product }));
  el.querySelectorAll('td.cell').forEach((c) => c.addEventListener('click', () => {
    const r = rows.find((x) => String(x.product_id) === c.dataset.pid);
    drill('profit', { product_id: +c.dataset.pid, product: r && r.product, marketplace: c.dataset.mp });
  }));
}

function renderMarketplaces(rows, t) {
  const el = $('#mpTable');
  el.innerHTML = table([
    { h: 'Площадка', l: 1, f: (r) => mpTag(r.marketplace) },
    { h: 'Выручка', f: (r) => rub(r.revenue) },
    { h: 'Себест.', f: (r) => rub(r.cogs) },
    { h: 'Расходы', f: (r) => rub(r.expenses) },
    { h: 'Прибыль', f: (r) => `<b class="${sign(r.profit)}">${rub(r.profit)}</b>` },
    { h: 'Маржа', f: (r) => pct(r.margin) },
    { h: 'Доля прибыли', f: (r) => pct(share(r.profit, t.profit)) },
  ], rows, { onRow: true });
  bindRows(el, rows, (r) => drill('profit', { marketplace: r.marketplace }));
}

function renderStockMini(st) {
  const el = $('#stockMini');
  el.innerHTML = table([
    { h: 'Товар', l: 1, f: (r) => esc(r.product) },
    { h: 'Остаток', f: (r) => `${r.qty} шт.` },
    { h: 'Ср. себестоимость', f: (r) => rub(r.avg_cost) },
    { h: 'Сумма', f: (r) => `<b>${rub(r.value)}</b>` },
  ], st.by_product, { onRow: true, foot: ['Итого', `${st.total_qty} шт.`, '', rub(st.total_value)], empty: 'Остатков нет' });
  bindRows(el, st.by_product, (r) => drill('stock', { product_id: r.product_id, product: r.product }));
}

function renderDaily(days) {
  const el = $('#daily');
  if (!days.length) { el.innerHTML = '<div class="empty">Нет операций за период</div>'; return; }
  const max = Math.max(...days.map((d) => Math.max(d.revenue, Math.abs(d.profit))), 1);
  el.innerHTML = `<div class="daily">${days.map((d) => `<div class="d" title="${dmy(d.day)}: выручка ${rub(d.revenue)}, прибыль ${rub(d.profit)}">
    <div class="pair"><i style="height:${(d.revenue / max) * 100}%;background:var(--c-rev)"></i>
    <i style="height:${(Math.abs(d.profit) / max) * 100}%;background:${d.profit >= 0 ? 'var(--c-prof)' : 'var(--neg)'}"></i></div>
    <div class="x">${dmy(d.day)}</div></div>`).join('')}</div>`;
}

// ---------- детализация показателя ----------
const DRILL_TITLE = {
  profit: 'Чистая прибыль', revenue: 'Выручка', cogs: 'Себестоимость по FIFO', expenses: 'Расходы маркетплейсов',
  margin: 'Маржинальность', stock: 'Деньги в товарных остатках', commission: 'Комиссия маркетплейсов',
  logistics: 'Логистика', advertising: 'Реклама', gross_profit: 'Валовая прибыль',
};

async function drill(metric, f = {}) {
  const q = new URLSearchParams({ metric, from: state.from, to: state.to });
  if (f.product_id) q.set('product_id', f.product_id);
  if (f.marketplace) q.set('marketplace', f.marketplace);
  let d;
  try { d = await api(`/api/drilldown?${q}`); } catch (e) { return toast(e.message); }
  const scope = [f.product && esc(f.product), f.marketplace && (MP[f.marketplace] || f.marketplace), periodLabel()].filter(Boolean).join(' · ');
  const R = d.revenue_total || 0, C = d.cogs_total || 0, E = d.expenses_total || 0;
  let formula = '';
  if (metric === 'profit') formula = `Прибыль = Выручка <b>${rub(R)}</b> − Себестоимость <b>${rub(C)}</b> − Расходы МП <b>${rub(E)}</b> = <b class="${sign(R - C - E)}">${rub(R - C - E)}</b>`;
  if (metric === 'margin') formula = `Маржинальность = Прибыль <b>${rub(R - C - E)}</b> ÷ Выручка <b>${rub(R)}</b> = <b>${pct(share(R - C - E, R))}</b>`;
  if (metric === 'gross_profit') formula = `Валовая прибыль = Выручка <b>${rub(R)}</b> − Себестоимость <b>${rub(C)}</b> = <b class="${sign(R - C)}">${rub(R - C)}</b>`;
  if (metric === 'revenue') formula = `Выручка = Σ (количество × цена) по продажам − возвраты = <b>${rub(R)}</b>`;
  if (metric === 'cogs') formula = `Себестоимость = Σ (списанное количество × цена партии), партии списываются по FIFO — от самой ранней = <b>${rub(C)}</b>`;
  if (['expenses', 'commission', 'logistics', 'advertising'].includes(metric)) {
    const by = {};
    (d.expenses || []).forEach((e) => (by[e.category] = (by[e.category] || 0) + e.amount_kop));
    formula = `${Object.entries(by).map(([k, v]) => `${CAT[k]} <b>${rub(v)}</b>`).join(' + ')} = <b>${rub(E)}</b>`;
  }
  if (metric === 'stock') formula = `Остатки = Σ (остаток партии × цена закупки партии) на ${state.to ? dmy(state.to) : 'сегодня'} = <b>${rub(d.stock_total)}</b>`;

  let html = `<h3>${DRILL_TITLE[metric] || metric}</h3><div class="muted">${scope}</div><div class="formula">${formula}</div>`;
  if (d.revenue) html += `<h4>Выручка: ${rub(R)}</h4>` + table([
    { h: 'Дата', l: 1, f: (r) => dmy(r.op_date) }, { h: 'Площадка', l: 1, f: (r) => mpTag(r.marketplace) },
    { h: 'Товар', l: 1, f: (r) => esc(r.product) },
    { h: 'Операция', l: 1, f: (r) => (r.ref_type === 'sale' ? `Продажа #${r.ref_id}` : `<span class="tag warn">Возврат #${r.ref_id}</span>`) },
    { h: 'Внешний ID', l: 1, f: (r) => `<span class="muted">${esc(r.external_id || SRC[r.source] || '')}</span>` },
    { h: 'Кол-во', f: (r) => r.qty }, { h: 'Цена', f: (r) => rub(r.unit_price_kop) }, { h: 'Сумма', f: (r) => `<b>${rub(r.amount_kop)}</b>` },
  ], d.revenue);
  if (d.cogs) html += `<h4>Себестоимость (FIFO): ${rub(C)}</h4>` + table([
    { h: 'Дата', l: 1, f: (r) => dmy(r.op_date) }, { h: 'Площадка', l: 1, f: (r) => mpTag(r.marketplace) },
    { h: 'Товар', l: 1, f: (r) => esc(r.product) },
    { h: 'Операция', l: 1, f: (r) => (r.return_id ? `<span class="tag warn">Возврат #${r.return_id}</span> по продаже #${r.sale_id}` : `Продажа #${r.sale_id}`) },
    { h: 'Списано из партии', l: 1, f: (r) => (r.is_shortage ? '<span class="tag warn">нет остатка — себестоимость не определена</span>' : `${esc(r.batch_doc)} от ${dmy(r.batch_date)} (${r.batch_qty} шт.)`) },
    { h: 'Кол-во', f: (r) => r.qty }, { h: 'Цена партии', f: (r) => rub(r.unit_cost_kop) }, { h: 'Сумма', f: (r) => `<b>${rub(r.amount_kop)}</b>` },
  ], d.cogs);
  if (d.expenses) html += `<h4>Расходы маркетплейсов: ${rub(E)}</h4>` + table([
    { h: 'Дата', l: 1, f: (r) => dmy(r.op_date) }, { h: 'Площадка', l: 1, f: (r) => mpTag(r.marketplace) },
    { h: 'Товар', l: 1, f: (r) => esc(r.product) }, { h: 'Статья', l: 1, f: (r) => CAT[r.category] || r.category },
    { h: 'Привязка', l: 1, f: (r) => (r.sale_id ? `Продажа #${r.sale_id}` : '<span class="muted">товар / день</span>') },
    { h: 'Источник', l: 1, f: (r) => `<span class="muted">${SRC[r.source] || r.source}${r.external_id ? ' · ' + esc(r.external_id) : ''}</span>` },
    { h: 'Сумма', f: (r) => `<b>${rub(r.amount_kop)}</b>` },
  ], d.expenses);
  if (d.stock) html += table([
    { h: 'Товар', l: 1, f: (r) => esc(r.product) }, { h: 'Партия', l: 1, f: (r) => `${esc(r.doc_no || '#' + r.purchase_id)} от ${dmy(r.doc_date)}` },
    { h: 'Поступило', f: (r) => `${r.received_qty} шт.` }, { h: 'Остаток', f: (r) => `${r.remaining_qty} шт.` },
    { h: 'Цена закупки', f: (r) => rub(r.unit_cost_kop) }, { h: 'Сумма', f: (r) => `<b>${rub(r.value)}</b>` },
  ], d.stock, { foot: ['Итого', '', '', `${d.stock.reduce((s, b) => s + b.remaining_qty, 0)} шт.`, '', rub(d.stock_total)], empty: 'Остатков нет' });
  openModal(html);
}

// ---------- продажи ----------
async function renderSales() {
  const [rows, returns, extra] = await Promise.all([
    api(`/api/sales?${periodQs()}`), api('/api/returns'), api(`/api/drilldown?metric=profit&${periodQs()}`),
  ]);
  const profit = (r) => r.revenue - r.cogs - r.commission - r.logistics - r.advertising;
  const unlinked = (extra.expenses || []).filter((e) => !e.sale_id).reduce((s, e) => s + e.amount_kop, 0);
  const retRev = (extra.revenue || []).filter((r) => r.ref_type === 'return').reduce((s, r) => s + r.amount_kop, 0);
  const retCogs = (extra.cogs || []).filter((r) => r.return_id).reduce((s, r) => s + r.amount_kop, 0);
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  const el = $('#salesTable');
  el.innerHTML = table([
    { h: 'Дата', l: 1, f: (r) => dmy(r.sale_date) }, { h: '№', l: 1, f: (r) => `#${r.id}` },
    { h: 'Площадка', l: 1, f: (r) => mpTag(r.marketplace) },
    { h: 'Товар', l: 1, f: (r) => `${esc(r.product)}${r.shortage ? ' <span class="tag warn">нет остатка</span>' : ''}${r.returned_qty ? ` <span class="tag warn">возврат ${r.returned_qty} шт.</span>` : ''}` },
    { h: 'Кол-во', f: (r) => r.qty }, { h: 'Цена', f: (r) => rub(r.unit_price_kop) }, { h: 'Выручка', f: (r) => rub(r.revenue) },
    { h: 'Себест. FIFO', f: (r) => rub(r.cogs) }, { h: 'Комиссия', f: (r) => rub(r.commission) },
    { h: 'Логистика', f: (r) => rub(r.logistics) }, { h: 'Реклама', f: (r) => rub(r.advertising) },
    { h: 'Прибыль', f: (r) => `<b class="${sign(profit(r))}">${rub(profit(r))}</b>` },
    { h: 'Источник', l: 1, f: (r) => `<span class="muted">${SRC[r.source] || r.source}</span>` },
    { h: '', f: (r) => `<button class="btn sm" data-ret="${r.id}">Возврат</button> <button class="btn sm danger" data-del="sales/${r.id}">✕</button>` },
  ], rows, {
    onRow: true, empty: 'Продаж за период нет',
    foot: ['Итого по продажам', '', '', '', sum('qty'), '', rub(sum('revenue')), rub(sum('cogs')), rub(sum('commission')), rub(sum('logistics')), rub(sum('advertising')), rub(rows.reduce((s, r) => s + profit(r), 0)), '', ''],
  });
  if (rows.length) {
    el.insertAdjacentHTML('beforeend', `<table style="margin-top:4px"><tbody>
      <tr><td class="l muted">Реклама и расходы, не привязанные к конкретной продаже (приходят из API по товару/дню)</td><td>−${rub(unlinked)}</td></tr>
      <tr><td class="l muted">Возвраты: выручка − восстановленная себестоимость</td><td>${rub(retRev - retCogs)}</td></tr>
      <tr><td class="l"><b>Чистая прибыль за период (как в сводке)</b></td><td><b>${rub(state.dash.totals.profit)}</b></td></tr></tbody></table>`);
  }
  bindRows(el, rows, (r) => saleDetail(r, extra));
  el.querySelectorAll('[data-ret]').forEach((b) => b.addEventListener('click', () => returnForm(rows.find((r) => r.id === +b.dataset.ret))));
  bindDeletes(el);

  $('#returnsTable').innerHTML = table([
    { h: 'Дата', l: 1, f: (r) => dmy(r.return_date) }, { h: 'Продажа', l: 1, f: (r) => `#${r.sale_id}` },
    { h: 'Площадка', l: 1, f: (r) => mpTag(r.marketplace) }, { h: 'Товар', l: 1, f: (r) => esc(r.product) },
    { h: 'Кол-во', f: (r) => r.qty }, { h: 'Сумма', f: (r) => rub(r.qty * r.unit_price_kop) },
    { h: 'Источник', l: 1, f: (r) => `<span class="muted">${SRC[r.source] || r.source}</span>` },
    { h: '', f: (r) => `<button class="btn sm danger" data-del="returns/${r.id}">✕</button>` },
  ], returns, { empty: 'Возвратов нет' });
  bindDeletes($('#returnsTable'));
}

async function saleDetail(s, extra) {
  const all = await api(`/api/drilldown?metric=profit`);
  const cogs = all.cogs.filter((c) => c.sale_id === s.id);
  const exps = all.expenses.filter((e) => e.sale_id === s.id);
  const p = s.revenue - s.cogs - s.commission - s.logistics - s.advertising;
  openModal(`<h3>Продажа #${s.id}: ${esc(s.product)}, ${s.qty} шт.</h3>
    <div class="muted">${dmy(s.sale_date)} · ${MP[s.marketplace]} · ${SRC[s.source] || s.source}${s.external_id ? ' · ' + esc(s.external_id) : ''}</div>
    <div class="formula">Прибыль = Выручка <b>${rub(s.revenue)}</b> (${s.qty} × ${rub(s.unit_price_kop)}) − Себестоимость <b>${rub(s.cogs)}</b>
      − Комиссия <b>${rub(s.commission)}</b> − Логистика <b>${rub(s.logistics)}</b> − Реклама <b>${rub(s.advertising)}</b> = <b class="${sign(p)}">${rub(p)}</b></div>
    <h4>Списание партий по FIFO</h4>` + table([
      { h: 'Дата', l: 1, f: (r) => dmy(r.op_date) },
      { h: 'Партия', l: 1, f: (r) => (r.is_shortage ? '<span class="tag warn">нет остатка</span>' : `${esc(r.batch_doc)} от ${dmy(r.batch_date)}`) },
      { h: 'Операция', l: 1, f: (r) => (r.return_id ? `<span class="tag warn">возврат #${r.return_id}</span>` : 'списание') },
      { h: 'Кол-во', f: (r) => r.qty }, { h: 'Цена партии', f: (r) => rub(r.unit_cost_kop) }, { h: 'Сумма', f: (r) => `<b>${rub(r.amount_kop)}</b>` },
    ], cogs) + '<h4>Расходы по продаже</h4>' + table([
      { h: 'Статья', l: 1, f: (r) => CAT[r.category] }, { h: 'Источник', l: 1, f: (r) => `<span class="muted">${SRC[r.source] || r.source} ${esc(r.external_id || '')}</span>` },
      { h: 'Сумма', f: (r) => rub(r.amount_kop) },
    ], exps, { empty: 'Нет привязанных расходов (реклама из API учитывается на уровне товара/дня)' }));
}

function bindDeletes(el) {
  el.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!confirm('Удалить операцию? Показатели будут пересчитаны.')) return;
    try { await api(`/api/${b.dataset.del}`, { method: 'DELETE' }); toast('Удалено, показатели пересчитаны'); load(); } catch (err) { toast(err.message); }
  }));
}

// ---------- поступления и остатки ----------
async function renderPurchases() {
  const rows = await api(`/api/purchases?${periodQs()}`);
  const el = $('#purchasesTable');
  el.innerHTML = table([
    { h: 'Дата', l: 1, f: (r) => dmy(r.doc_date) }, { h: 'Документ', l: 1, f: (r) => esc(r.doc_no || '#' + r.purchase_id) },
    { h: 'Поставщик', l: 1, f: (r) => esc(r.supplier || '—') }, { h: 'Товар', l: 1, f: (r) => esc(r.product) },
    { h: 'Кол-во', f: (r) => r.received_qty }, { h: 'Цена', f: (r) => rub(r.unit_cost_kop) }, { h: 'Сумма', f: (r) => rub(r.received_qty * r.unit_cost_kop) },
    { h: 'Осталось', f: (r) => `${r.remaining_qty} шт.` }, { h: 'Остаток, ₽', f: (r) => rub(r.remaining_qty * r.unit_cost_kop) },
    { h: 'Источник', l: 1, f: (r) => `<span class="muted">${SRC[r.source] || r.source}</span>` },
    { h: '', f: (r) => `<button class="btn sm danger" data-del="purchases/${r.purchase_id}">✕</button>` },
  ], rows, {
    empty: 'Поступлений за период нет',
    foot: ['Итого', '', '', '', rows.reduce((s, r) => s + r.received_qty, 0), '', rub(rows.reduce((s, r) => s + r.received_qty * r.unit_cost_kop, 0)),
      `${rows.reduce((s, r) => s + r.remaining_qty, 0)} шт.`, rub(rows.reduce((s, r) => s + r.remaining_qty * r.unit_cost_kop, 0)), '', ''],
  });
  bindDeletes(el);
}

function renderStock(st) {
  const el = $('#stockTable');
  el.innerHTML = `<p class="muted">На ${state.to ? dmy(state.to) : 'сегодня'}: <b>${st.total_qty} шт.</b> на сумму <b>${rub(st.total_value)}</b> по себестоимости.</p>` +
    table([
      { h: 'Товар', l: 1, f: (r) => esc(r.product) }, { h: 'Партия', l: 1, f: (r) => `${esc(r.doc_no || '#' + r.purchase_id)} от ${dmy(r.doc_date)}` },
      { h: 'Поступило', f: (r) => `${r.received_qty} шт.` }, { h: 'Остаток', f: (r) => `<b>${r.remaining_qty} шт.</b>` },
      { h: 'Цена закупки', f: (r) => rub(r.unit_cost_kop) }, { h: 'Стоимость остатка', f: (r) => `<b>${rub(r.value)}</b>` },
    ], st.batches, { foot: ['Итого', '', '', `${st.total_qty} шт.`, '', rub(st.total_value)], empty: 'Остатков нет' });
}

function renderRuns(runs) {
  $('#runsTable').innerHTML = table([
    { h: '№', l: 1, f: (r) => r.id }, { h: 'Время (UTC)', l: 1, f: (r) => esc(r.started_at) }, { h: 'Площадка', l: 1, f: (r) => mpTag(r.marketplace) },
    { h: 'Статус', l: 1, f: (r) => (r.status === 'ok' ? '<span class="pos">успешно</span>' : `<span class="neg">${esc(r.status)} ${esc(r.error || '')}</span>`) },
    { h: 'Получено', f: (r) => r.fetched }, { h: 'Новых', f: (r) => r.inserted }, { h: 'Изменено', f: (r) => r.updated },
    { h: 'Без изменений', f: (r) => r.unchanged }, { h: 'Не сопоставлено', f: (r) => (r.unmapped ? `<span class="neg">${r.unmapped}</span>` : 0) },
  ], runs, { empty: 'Загрузок не было' });
}

// ---------- формы ----------
const opts = (list, v, l) => list.map((x) => `<option value="${esc(x[v])}">${esc(x[l])}</option>`).join('');
function defaultDate() { return state.to || isoDate(new Date()); }

function addForm(kind = 'sale') {
  const pr = opts(state.meta.products, 'id', 'name');
  const forms = {
    sale: `<div class="form">
      <label>Дата<input name="date" type="date" value="${defaultDate()}" required></label>
      <label>Площадка<select name="marketplace">${opts(state.meta.marketplaces, 'code', 'name')}</select></label>
      <label>Товар<select name="product_id">${pr}</select></label>
      <label>Количество<input name="qty" type="number" min="1" step="1" value="1"></label>
      <label>Цена за единицу, ₽<input name="unit_price" type="number" min="0" step="0.01" value="1500"></label>
      <label>Комиссия, ₽<input name="commission" type="number" min="0" step="0.01" value="0"></label>
      <label>Логистика, ₽<input name="logistics" type="number" min="0" step="0.01" value="0"></label>
      <label>Реклама, ₽<input name="advertising" type="number" min="0" step="0.01" value="0"></label></div>`,
    purchase: `<div class="form">
      <label>Дата<input name="date" type="date" value="${defaultDate()}" required></label>
      <label>Товар<select name="product_id">${pr}</select></label>
      <label>Количество<input name="qty" type="number" min="1" step="1" value="1"></label>
      <label>Цена закупки, ₽<input name="unit_cost" type="number" min="0" step="0.01" value="900"></label>
      <label>Документ<input name="doc_no" placeholder="ПТ-4"></label>
      <label>Поставщик<input name="supplier"></label></div>`,
    product: `<div class="form"><label>Название<input name="name" placeholder="Товар В"></label><label>Артикул<input name="sku" placeholder="C-001"></label></div>`,
  };
  const title = { sale: 'Продажа', purchase: 'Поступление', product: 'Новый товар' };
  openModal(`<h3>Новая операция</h3><div class="muted">После сохранения FIFO и все показатели пересчитаются автоматически.</div>
    <div class="form-tabs">${Object.keys(forms).map((k) => `<button data-k="${k}" class="${k === kind ? 'active' : ''}">${title[k]}</button>`).join('')}</div>
    <form id="opForm">${forms[kind]}<div class="err" id="formErr"></div><button class="btn primary" type="submit">Сохранить</button></form>`);
  document.querySelectorAll('.form-tabs button').forEach((b) => b.addEventListener('click', () => addForm(b.dataset.k)));
  $('#opForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.target));
    const url = { sale: '/api/sales', purchase: '/api/purchases', product: '/api/products' }[kind];
    try {
      await api(url, { method: 'POST', body });
      closeModal();
      toast(kind === 'product' ? 'Товар добавлен' : 'Сохранено, показатели пересчитаны');
      load();
    } catch (err) { $('#formErr').textContent = err.message; }
  });
}

function returnForm(s) {
  openModal(`<h3>Возврат по продаже #${s.id}</h3><div class="muted">${esc(s.product)}, ${MP[s.marketplace]}, продано ${s.qty} шт., уже возвращено ${s.returned_qty} шт.
    Товар вернётся в те партии, из которых был списан.</div>
    <form id="retForm"><div class="form"><label>Дата<input name="date" type="date" value="${s.sale_date}"></label>
    <label>Количество<input name="qty" type="number" min="1" max="${s.qty - s.returned_qty}" value="1"></label></div>
    <div class="err" id="formErr"></div><button class="btn primary">Оформить возврат</button></form>`);
  $('#retForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/returns', { method: 'POST', body: { ...Object.fromEntries(new FormData(e.target)), sale_id: s.id } });
      closeModal(); toast('Возврат оформлен, показатели пересчитаны'); load();
    } catch (err) { $('#formErr').textContent = err.message; }
  });
}

// ---------- период и навигация ----------
function setPreset(p) {
  const now = new Date();
  const first = (y, m) => isoDate(new Date(y, m, 1));
  const last = (y, m) => isoDate(new Date(y, m + 1, 0));
  if (p === 'all') { state.from = ''; state.to = ''; }
  if (p === 'month') { state.from = first(now.getFullYear(), now.getMonth()); state.to = isoDate(now); }
  if (p === 'prev') { state.from = first(now.getFullYear(), now.getMonth() - 1); state.to = last(now.getFullYear(), now.getMonth() - 1); }
  if (p === '7d') { state.from = isoDate(new Date(now - 6 * 864e5)); state.to = isoDate(now); }
  $('#from').value = state.from; $('#to').value = state.to;
  document.querySelectorAll('#presets button').forEach((b) => b.classList.toggle('active', b.dataset.preset === p));
  load();
}

function init() {
  document.querySelectorAll('#presets button').forEach((b) => b.addEventListener('click', () => setPreset(b.dataset.preset)));
  ['from', 'to'].forEach((id) => $('#' + id).addEventListener('change', (e) => {
    state[id] = e.target.value;
    document.querySelectorAll('#presets button').forEach((b) => b.classList.remove('active'));
    load();
  }));
  document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => {
    state.tab = b.dataset.tab;
    document.querySelectorAll('#tabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.view').forEach((v) => v.classList.toggle('active', v.dataset.view === state.tab));
    load();
  }));
  document.querySelectorAll('#esMode button').forEach((b) => b.addEventListener('click', () => {
    state.esMode = b.dataset.mode;
    document.querySelectorAll('#esMode button').forEach((x) => x.classList.toggle('active', x === b));
    if (state.dash) renderExpenseStructure(state.dash);
  }));
  $('#btnAdd').addEventListener('click', () => addForm());
  $('#btnSync').addEventListener('click', async () => {
    try {
      const r = await api('/api/import', { method: 'POST' });
      const s = Object.entries(r).map(([k, v]) => `${MP[k]}: новых ${v.inserted}, изменено ${v.updated}, без изменений ${v.unchanged}`).join(' · ');
      toast(s); load();
    } catch (e) { toast(e.message); }
  });
  $('#btnReset').addEventListener('click', async () => {
    if (!confirm('Удалить все изменения и вернуть тестовые данные?')) return;
    await api('/api/reset', { method: 'POST' }); toast('База сброшена к тестовым данным'); load();
  });
  $('#modalClose').addEventListener('click', closeModal);
  $('#modal').addEventListener('click', (e) => { if (e.target.id === 'modal') closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
  load();
}
init();
