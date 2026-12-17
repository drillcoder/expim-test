-- =====================================================================
-- SQL-запросы отчётности. Все строятся поверх единого журнала v_ledger.
-- Параметры: :date_from, :date_to (ISO), :product_id, :marketplace (NULL = все)
-- =====================================================================

-- name: pnl_by_product_marketplace
-- Главный отчёт: P&L в разрезе товар × площадка за период.
SELECT
    l.product_id,
    COALESCE(p.name, 'Без товара')                                     AS product,
    l.marketplace,
    COALESCE(SUM(CASE WHEN l.kind = 'revenue' THEN l.qty END), 0)        AS units,
    COALESCE(SUM(CASE WHEN l.kind = 'revenue' THEN l.amount_kop END), 0) AS revenue,
    COALESCE(SUM(CASE WHEN l.kind = 'cogs'    THEN l.amount_kop END), 0) AS cogs,
    COALESCE(SUM(CASE WHEN l.kind = 'commission'  THEN l.amount_kop END), 0) AS commission,
    COALESCE(SUM(CASE WHEN l.kind = 'logistics'   THEN l.amount_kop END), 0) AS logistics,
    COALESCE(SUM(CASE WHEN l.kind = 'advertising' THEN l.amount_kop END), 0) AS advertising,
    COALESCE(SUM(CASE WHEN l.kind IN ('storage','other') THEN l.amount_kop END), 0) AS other_expenses,
    COALESCE(SUM(CASE WHEN l.kind = 'revenue' THEN l.amount_kop
                      ELSE -l.amount_kop END), 0)                         AS profit
FROM v_ledger l
LEFT JOIN products p ON p.id = l.product_id
WHERE l.op_date BETWEEN :date_from AND :date_to
  AND (:product_id  IS NULL OR l.product_id  = :product_id)
  AND (:marketplace IS NULL OR l.marketplace = :marketplace)
GROUP BY l.product_id, l.marketplace
ORDER BY profit DESC;

-- name: daily
-- Динамика по дням: выручка и прибыль.
SELECT l.op_date AS day,
       COALESCE(SUM(CASE WHEN l.kind = 'revenue' THEN l.amount_kop END), 0)            AS revenue,
       SUM(CASE WHEN l.kind = 'revenue' THEN l.amount_kop ELSE -l.amount_kop END)     AS profit
FROM v_ledger l
WHERE l.op_date BETWEEN :date_from AND :date_to
GROUP BY l.op_date
ORDER BY l.op_date;

-- name: stock_on_date
-- Остатки по партиям на конец периода (себестоимость по FIFO).
SELECT pi.id            AS batch_id,
       pu.id            AS purchase_id,
       pu.source,
       pi.product_id,
       pr.name          AS product,
       pu.doc_date,
       pu.doc_no,
       pu.supplier,
       pi.qty           AS received_qty,
       pi.unit_cost_kop,
       pi.qty - COALESCE((SELECT SUM(fa.qty) FROM fifo_allocations fa
                          WHERE fa.purchase_item_id = pi.id AND fa.event_date <= :date_to), 0) AS remaining_qty
FROM purchase_items pi
JOIN purchases pu ON pu.id = pi.purchase_id
JOIN products  pr ON pr.id = pi.product_id
WHERE pu.doc_date <= :date_to
ORDER BY pr.name, pu.doc_date, pi.id;

-- name: sales_detail
-- Продажи периода с себестоимостью, привязанными расходами и прибылью.
SELECT s.id, s.sale_date, s.marketplace, s.product_id, p.name AS product, s.qty, s.unit_price_kop,
       s.source, s.external_id,
       s.qty * s.unit_price_kop AS revenue,
       COALESCE((SELECT SUM(qty) FROM returns r WHERE r.sale_id = s.id), 0)                       AS returned_qty,
       COALESCE((SELECT SUM(fa.qty * fa.unit_cost_kop) FROM fifo_allocations fa
                 WHERE fa.sale_id = s.id AND fa.return_id IS NULL), 0)                            AS cogs,
       COALESCE((SELECT MAX(is_shortage) FROM fifo_allocations fa WHERE fa.sale_id = s.id), 0)    AS shortage,
       COALESCE((SELECT SUM(amount_kop) FROM expenses e WHERE e.sale_id = s.id AND category='commission'), 0)  AS commission,
       COALESCE((SELECT SUM(amount_kop) FROM expenses e WHERE e.sale_id = s.id AND category='logistics'), 0)   AS logistics,
       COALESCE((SELECT SUM(amount_kop) FROM expenses e WHERE e.sale_id = s.id AND category='advertising'), 0) AS advertising
FROM sales s
JOIN products p ON p.id = s.product_id
WHERE s.sale_date BETWEEN :date_from AND :date_to
ORDER BY s.sale_date, s.id;

-- name: drill_revenue
SELECT l.op_date, l.marketplace, p.name AS product, l.ref_type, l.ref_id, l.qty, l.amount_kop,
       s.unit_price_kop, s.external_id, s.source
FROM v_ledger l
JOIN products p ON p.id = l.product_id
LEFT JOIN returns r ON l.ref_type = 'return' AND r.id = l.ref_id
LEFT JOIN sales   s ON s.id = CASE WHEN l.ref_type = 'sale' THEN l.ref_id ELSE r.sale_id END
WHERE l.kind = 'revenue' AND l.op_date BETWEEN :date_from AND :date_to
  AND (:product_id  IS NULL OR l.product_id  = :product_id)
  AND (:marketplace IS NULL OR l.marketplace = :marketplace)
ORDER BY l.op_date, l.ref_id;

-- name: drill_cogs
SELECT fa.event_date AS op_date, s.marketplace, p.name AS product, fa.sale_id, fa.return_id,
       fa.qty, fa.unit_cost_kop, fa.qty * fa.unit_cost_kop AS amount_kop, fa.is_shortage,
       pu.doc_date AS batch_date, pu.doc_no AS batch_doc, pi.qty AS batch_qty
FROM fifo_allocations fa
JOIN sales s     ON s.id = fa.sale_id
JOIN products p  ON p.id = s.product_id
LEFT JOIN purchase_items pi ON pi.id = fa.purchase_item_id
LEFT JOIN purchases pu      ON pu.id = pi.purchase_id
WHERE fa.event_date BETWEEN :date_from AND :date_to
  AND (:product_id  IS NULL OR s.product_id  = :product_id)
  AND (:marketplace IS NULL OR s.marketplace = :marketplace)
ORDER BY fa.event_date, fa.sale_id, fa.id;

-- name: drill_expenses
SELECT e.id, e.expense_date AS op_date, e.marketplace, COALESCE(p.name, 'Без товара') AS product,
       e.category, e.amount_kop, e.sale_id, e.source, e.external_id
FROM expenses e
LEFT JOIN products p ON p.id = e.product_id
WHERE e.expense_date BETWEEN :date_from AND :date_to
  AND (:product_id  IS NULL OR e.product_id  = :product_id)
  AND (:marketplace IS NULL OR e.marketplace = :marketplace)
ORDER BY e.expense_date, e.id;
