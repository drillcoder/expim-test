-- =====================================================================
-- EXPIM: ядро товарного учёта и управленческой аналитики (SQLite)
-- Деньги храним в копейках (INTEGER), даты — ISO 'YYYY-MM-DD'.
-- =====================================================================
PRAGMA foreign_keys = ON;

-- ---------- Справочники ------------------------------------------------
CREATE TABLE IF NOT EXISTS marketplaces (
    code        TEXT PRIMARY KEY,                 -- 'ozon', 'wb'
    name        TEXT NOT NULL
);

-- Единая карточка товара компании (мастер-данные)
CREATE TABLE IF NOT EXISTS products (
    id          INTEGER PRIMARY KEY,
    sku         TEXT NOT NULL UNIQUE,             -- внутренний артикул
    name        TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Сопоставление товара с идентификаторами на площадках
-- (offer_id/sku на Ozon, nmId/артикул продавца на WB)
CREATE TABLE IF NOT EXISTS marketplace_products (
    id              INTEGER PRIMARY KEY,
    product_id      INTEGER NOT NULL REFERENCES products(id),
    marketplace     TEXT    NOT NULL REFERENCES marketplaces(code),
    external_id     TEXT    NOT NULL,             -- Ozon sku / WB nmId
    seller_article  TEXT,                         -- Ozon offer_id / WB sa_name
    UNIQUE (marketplace, external_id)
);

-- ---------- Поступления (закупки) --------------------------------------
CREATE TABLE IF NOT EXISTS purchases (              -- документ поступления
    id          INTEGER PRIMARY KEY,
    doc_date    TEXT NOT NULL,
    doc_no      TEXT,
    supplier    TEXT,
    source      TEXT NOT NULL DEFAULT 'manual',    -- manual | seed | 1c | ...
    external_id TEXT,
    UNIQUE (source, external_id)
);

-- Строка поступления = партия для FIFO
CREATE TABLE IF NOT EXISTS purchase_items (
    id            INTEGER PRIMARY KEY,
    purchase_id   INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
    product_id    INTEGER NOT NULL REFERENCES products(id),
    qty           INTEGER NOT NULL CHECK (qty > 0),
    unit_cost_kop INTEGER NOT NULL CHECK (unit_cost_kop >= 0)
);

-- ---------- Продажи / возвраты / расходы (факты с площадок) ----------
CREATE TABLE IF NOT EXISTS sales (
    id             INTEGER PRIMARY KEY,
    marketplace    TEXT    NOT NULL REFERENCES marketplaces(code),
    product_id     INTEGER NOT NULL REFERENCES products(id),
    sale_date      TEXT    NOT NULL,
    qty            INTEGER NOT NULL CHECK (qty > 0),
    unit_price_kop INTEGER NOT NULL CHECK (unit_price_kop >= 0),
    source         TEXT    NOT NULL DEFAULT 'manual',   -- manual | ozon_api | wb_api
    external_id    TEXT,                                -- posting_number / srid
    payload_hash   TEXT,                                -- для обнаружения изменений задним числом
    updated_at     TEXT    NOT NULL DEFAULT (datetime('now')),
    UNIQUE (source, external_id)
);

CREATE TABLE IF NOT EXISTS returns (
    id           INTEGER PRIMARY KEY,
    sale_id      INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    return_date  TEXT    NOT NULL,
    qty          INTEGER NOT NULL CHECK (qty > 0),
    source       TEXT    NOT NULL DEFAULT 'manual',
    external_id  TEXT,
    UNIQUE (source, external_id)
);

CREATE TABLE IF NOT EXISTS expenses (
    id           INTEGER PRIMARY KEY,
    marketplace  TEXT    REFERENCES marketplaces(code),
    product_id   INTEGER REFERENCES products(id),        -- NULL = общий расход площадки
    sale_id      INTEGER REFERENCES sales(id) ON DELETE CASCADE, -- NULL = не привязан к продаже (реклама, хранение)
    expense_date TEXT    NOT NULL,
    category     TEXT    NOT NULL CHECK (category IN
                   ('commission','logistics','advertising','storage','other')),
    amount_kop   INTEGER NOT NULL,
    source       TEXT    NOT NULL DEFAULT 'manual',
    external_id  TEXT,
    payload_hash TEXT,
    UNIQUE (source, external_id)
);

-- ---------- Производные данные: распределение себестоимости FIFO ------
-- Полностью пересчитываемая таблица. Положительное qty — списание
-- партии продажей, отрицательное — восстановление партии возвратом.
CREATE TABLE IF NOT EXISTS fifo_allocations (
    id               INTEGER PRIMARY KEY,
    sale_id          INTEGER NOT NULL REFERENCES sales(id) ON DELETE CASCADE,
    return_id        INTEGER REFERENCES returns(id) ON DELETE CASCADE,
    purchase_item_id INTEGER REFERENCES purchase_items(id) ON DELETE CASCADE, -- NULL = нехватка остатка
    event_date       TEXT    NOT NULL,
    qty              INTEGER NOT NULL,
    unit_cost_kop    INTEGER NOT NULL,
    is_shortage      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_fifo_sale  ON fifo_allocations(sale_id);
CREATE INDEX IF NOT EXISTS ix_fifo_batch ON fifo_allocations(purchase_item_id, event_date);

-- ---------- Интеграции ------------------------------------------------
CREATE TABLE IF NOT EXISTS integration_runs (
    id          INTEGER PRIMARY KEY,
    marketplace TEXT NOT NULL,
    started_at  TEXT NOT NULL DEFAULT (datetime('now')),
    status      TEXT NOT NULL DEFAULT 'running',   -- running | ok | error
    fetched     INTEGER DEFAULT 0,
    inserted    INTEGER DEFAULT 0,
    updated     INTEGER DEFAULT 0,
    unchanged   INTEGER DEFAULT 0,
    unmapped    INTEGER DEFAULT 0,
    error       TEXT
);

-- Сырые ответы API (append-only): аудит и переигрывание нормализации
CREATE TABLE IF NOT EXISTS raw_api_events (
    id           INTEGER PRIMARY KEY,
    run_id       INTEGER REFERENCES integration_runs(id),
    marketplace  TEXT NOT NULL,
    kind         TEXT NOT NULL,                    -- posting | sale_report | ads
    external_id  TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    payload      TEXT NOT NULL,
    received_at  TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (marketplace, kind, external_id, payload_hash)
);

CREATE INDEX IF NOT EXISTS ix_sales_date    ON sales(sale_date);
CREATE INDEX IF NOT EXISTS ix_expenses_date ON expenses(expense_date);
CREATE INDEX IF NOT EXISTS ix_returns_date  ON returns(return_date);

-- ---------- Единый финансовый журнал (основа всей отчётности) ---------
-- Любой показатель = сумма строк журнала, поэтому каждую цифру
-- в отчёте можно раскрыть до исходной операции (ref_type, ref_id).
DROP VIEW IF EXISTS v_ledger;
CREATE VIEW v_ledger AS
SELECT s.sale_date AS op_date, s.marketplace, s.product_id,
       'revenue' AS kind, s.qty * s.unit_price_kop AS amount_kop,
       s.qty AS qty, 'sale' AS ref_type, s.id AS ref_id
FROM sales s
UNION ALL
SELECT r.return_date, s.marketplace, s.product_id,
       'revenue', -r.qty * s.unit_price_kop, -r.qty, 'return', r.id
FROM returns r JOIN sales s ON s.id = r.sale_id
UNION ALL
SELECT fa.event_date, s.marketplace, s.product_id,
       'cogs', fa.qty * fa.unit_cost_kop, fa.qty, 'fifo', fa.id
FROM fifo_allocations fa JOIN sales s ON s.id = fa.sale_id
UNION ALL
SELECT e.expense_date, e.marketplace, e.product_id,
       e.category, e.amount_kop, NULL, 'expense', e.id
FROM expenses e;
