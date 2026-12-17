# Задание 1. Архитектура и структура данных

## 1. Схема архитектуры

```mermaid
flowchart LR
  subgraph Sources["Источники"]
    OZ["Ozon Seller API<br/>+ Performance API"]
    WB["WB Statistics API<br/>+ Advert API"]
    ACC["Закупки: ручной ввод / 1С / Excel"]
  end

  subgraph Integration["Слой интеграции"]
    SCH["Планировщик<br/>(cron / очередь задач)"]
    AD["Адаптеры площадок<br/>OzonAdapter, WildberriesAdapter, …"]
    RAW[("raw_api_events<br/>сырые ответы, append-only")]
    NORM["Нормализация + upsert<br/>по (source, external_id) + payload_hash"]
  end

  subgraph Core["Ядро учёта (единые данные)"]
    MD[("Мастер-данные<br/>products, marketplace_products")]
    OPS[("Операции<br/>purchases, sales, returns, expenses")]
    FIFO["Движок FIFO<br/>пересчёт с даты изменения"]
    ALLOC[("fifo_allocations")]
    LED[["v_ledger<br/>единый финансовый журнал"]]
  end

  subgraph Apps["Модули / потребители"]
    API["HTTP API"]
    UI["Дашборд руководителя"]
    NEXT["Будущие модули:<br/>закупки, склад, ИИ-агенты,<br/>автоматизация"]
  end

  OZ & WB --> AD
  SCH --> AD
  AD --> RAW --> NORM --> OPS
  ACC --> OPS
  MD --- NORM
  OPS --> FIFO --> ALLOC
  OPS & ALLOC --> LED --> API --> UI
  API --> NEXT
  OPS -. "события: operation.changed" .-> NEXT
```

**Принципы:**

1. **Один товар — одна карточка.** Идентификаторы площадок (Ozon `sku`/`offer_id`, WB `nmId`) хранятся отдельно в `marketplace_products`. Всё, что приходит с площадки, сначала сопоставляется с внутренним товаром.
2. **Операции — источник истины, отчёты — производные.** Закупки, продажи, возвраты и расходы хранятся как факты с внешними ID. Себестоимость (`fifo_allocations`) и отчёты пересчитываются из фактов, поэтому правка задним числом не ломает данные.
3. **Единый финансовый журнал `v_ledger`.** Любая строка P&L (выручка, себестоимость, комиссия, логистика, реклама…) — строка журнала со ссылкой на исходную операцию (`ref_type`, `ref_id`). Отсюда детализация любого показателя до операции, а новые отчёты — это просто `GROUP BY` по журналу.
4. **Деньги — целые копейки**, даты — ISO. Никаких float в учёте.

## 2. Сущности и связи

```mermaid
erDiagram
  products ||--o{ marketplace_products : "идентификаторы на площадках"
  marketplaces ||--o{ marketplace_products : ""
  purchases ||--|{ purchase_items : "строки = партии FIFO"
  products ||--o{ purchase_items : ""
  products ||--o{ sales : ""
  marketplaces ||--o{ sales : ""
  sales ||--o{ returns : ""
  sales ||--o{ expenses : "комиссия, логистика (если привязаны)"
  products ||--o{ expenses : "реклама, хранение (по товару/дню)"
  sales ||--o{ fifo_allocations : "списание"
  returns ||--o{ fifo_allocations : "восстановление"
  purchase_items ||--o{ fifo_allocations : "из какой партии"
  integration_runs ||--o{ raw_api_events : ""

  products {
    int id PK
    text sku UK
    text name
  }
  marketplace_products {
    int id PK
    int product_id FK
    text marketplace FK
    text external_id
    text seller_article
  }
  purchases {
    int id PK
    text doc_date
    text doc_no
    text supplier
    text source
    text external_id
  }
  purchase_items {
    int id PK
    int purchase_id FK
    int product_id FK
    int qty
    int unit_cost_kop
  }
  sales {
    int id PK
    text marketplace FK
    int product_id FK
    text sale_date
    int qty
    int unit_price_kop
    text source
    text external_id
    text payload_hash
  }
  returns {
    int id PK
    int sale_id FK
    text return_date
    int qty
    text external_id
  }
  expenses {
    int id PK
    text marketplace
    int product_id FK
    int sale_id FK
    text expense_date
    text category
    int amount_kop
    text external_id
  }
  fifo_allocations {
    int id PK
    int sale_id FK
    int return_id FK
    int purchase_item_id FK
    text event_date
    int qty
    int unit_cost_kop
    int is_shortage
  }
  integration_runs {
    int id PK
    text marketplace
    text status
    int inserted
    int updated
    int unchanged
    int unmapped
  }
  raw_api_events {
    int id PK
    int run_id FK
    text kind
    text external_id
    text payload_hash
    text payload
  }
```

Полное SQL-описание — [db/schema.sql](../db/schema.sql), запросы отчётности — [db/reports.sql](../db/reports.sql).

## 3. Как связаны поступления, товары, продажи и финансы

```
purchase_items (партия: товар, кол-во, цена)
      ▲  списание по FIFO (qty > 0) / восстановление возвратом (qty < 0)
fifo_allocations ───► sales (площадка, товар, кол-во, цена) ◄── returns
                          ▲
                       expenses (комиссия/логистика по sale_id; реклама/хранение по товару и дате)

v_ledger = revenue(sales − returns) ∪ cogs(fifo_allocations) ∪ expenses
P&L = Σ v_ledger по периоду, товару, площадке
```

* **Остаток партии на дату** = `qty − Σ fifo_allocations.qty` с `event_date ≤ дата`. Стоимость остатков = Σ остаток × цена партии.
* **Себестоимость продажи** = Σ (qty × цена партии) по её строкам `fifo_allocations`.
* **Нехватка остатка** (маркетплейс прислал продажу раньше, чем внесли поступление) не скрывается: пишется строка с `is_shortage = 1`, интерфейс показывает предупреждение. После внесения поступления задним числом FIFO пересчитывается и нехватка исчезает.
* **Возврат** возвращает товар в те партии, из которых он был списан (начиная с последней), по той же цене.

**Пересчёт FIFO.** Данные маркетплейсов меняются задним числом, а изменение ранней операции сдвигает очередь партий для всех последующих продаж товара. Поэтому `fifo_allocations` — производная таблица, которая пересчитывается после каждой загрузки или ручной правки. В прототипе пересчёт полный (это миллисекунды на таких объёмах). В продакшене — по затронутым товарам, начиная с даты самого раннего изменения. Закрытые периоды фиксируются отдельно, см. [задание 3](task3-operations.md#1-интеграции).

## 4. Интеграция с Ozon и Wildberries

```mermaid
sequenceDiagram
  participant S as Планировщик
  participant A as Адаптер (Ozon/WB)
  participant M as API площадки
  participant R as raw_api_events
  participant C as Ядро (sales/expenses/returns)
  participant F as FIFO
  S->>A: sync(окно: последние N дней)
  A->>M: запросы с пагинацией, ретраями, учётом rate limit
  M-->>A: JSON
  A->>R: сохранить сырой ответ (hash)
  A->>C: нормализованные операции → upsert по (source, external_id)
  Note over C: новая → insert, хеш изменился → update,<br/>хеш тот же → unchanged, товар не сопоставлен → unmapped
  C->>F: пересчитать с даты самого раннего изменения
  A->>S: статистика запуска (integration_runs)
```

* **Адаптер** знает только формат API своей площадки и превращает ответ в единые операции `SaleOp / ReturnOp / ExpenseOp` ([src/integrations](../src/integrations)). Конвейер (сырые данные → upsert → статистика) общий.
* **Идемпотентность:** уникальный ключ `(source, external_id)`. Для Ozon это `posting_number:sku`, для WB — `srid` и `rrd_id`, для рекламы — `кампания:дата:товар`. Повторная загрузка не создаёт дублей.
* **Изменения задним числом:** каждый запуск забирает окно с перекрытием (например, 30–60 дней, отчёт реализации WB — за закрытые недели). Изменение операции определяется по `payload_hash`.
* **Аудит:** сырые ответы хранятся в `raw_api_events`, поэтому нормализацию можно переиграть после исправления адаптера без повторного запроса к API.
* В прототипе API имитируется JSON-файлами `data/mock_api/*.json`, кнопка «Загрузить из API» запускает тот же конвейер.

## 5. Как подключать новые модули без переработки основы

| Новый модуль | Что добавляется | Что остаётся неизменным |
|---|---|---|
| Новая площадка (Яндекс Маркет) | Адаптер + строка в `marketplaces` | Схема, FIFO, отчёты |
| Закупки и поставщики | `suppliers`, `purchase_orders`, статусы заказа; приход по-прежнему создаёт `purchase_items` | FIFO и журнал |
| Складской учёт | `warehouses`, `stock_movements` (перемещения на склады МП, списания, инвентаризация); `purchase_items` получают `warehouse_id` | Карточка товара, операции |
| Полная себестоимость | `batch_costs` (доставка, таможня, маркировка) распределяется на партии и увеличивает `unit_cost` | Механизм FIFO |
| Налоги, общие расходы | Новые категории в `expenses` + правила распределения | `v_ledger` автоматически включит их в P&L |
| ИИ-ассистенты и агенты | Слой инструментов поверх HTTP API (`/api/dashboard`, `/api/drilldown`) и read-only реплики БД. Агенту не нужен прямой доступ к таблицам | Бизнес-логика, права доступа |
| Автоматизация процессов | Подписка на события `operation.changed`, `stock.low`, `integration.failed` (outbox-таблица → очередь) | Ядро не знает о подписчиках |

Ключевые решения, которые делают это возможным: мастер-данные отделены от идентификаторов площадок, операции отделены от производных расчётов, а журнал `v_ledger` служит единственным источником всех финансовых отчётов.

## 6. Обоснование технических решений

* **TypeScript на Node.js 22 без runtime-зависимостей** — Node запускает `.ts` напрямую (type stripping), SQLite встроен (`node:sqlite`), HTTP — `node:http`, тесты — `node:test`. Прототип запускается одной командой, проверяющему ничего не нужно настраивать, а `tsc --noEmit` в strict-режиме проверяет типы. В продакшене: PostgreSQL (та же схема), Fastify или NestJS, очередь задач (BullMQ или Temporal) для интеграций, frontend на React. Доменная логика (`fifo.ts`, адаптеры, SQL) переносится без изменений.
* **FIFO на TypeScript, отчёты на SQL.** FIFO — последовательный алгоритм с состоянием, его проще и надёжнее писать и тестировать как чистую функцию. Агрегаты отчётов эффективнее и прозрачнее считать в SQL.
* **Хранимые распределения FIFO**, а не расчёт «на лету»: отчёт читает готовые строки (быстро), а детализация «из какой партии списано» берётся из той же таблицы.
* **Ванильный JS без сборки** — интерфейс открывается сразу и не требует node_modules.
