-- view_ledger_daily — the Daily ledger at DAY grain (Layer 2).
-- Reads directly from Layer 1 primitives (view_pos_sales_resolved + view_inventory_movements)
-- plus audit/dim tables — zero intermediate wrapper views.
--
-- One row per store × ingredient × date since that pair's anchor audit
-- (rn=2, fallback rn=1, or synthetic 'INIT' 0-count anchor for unaudited pairs with movements).
-- Audit timestamps are normalized to naive Moscow time (Europe/Moscow), matching
-- view_inventory_summary so ending_balance always agrees 100% with current_on_hand.
CREATE OR REPLACE VIEW inventory_tabular.view_ledger_daily (
  store_id,
  store_code,
  store_name,
  ingredient_id,
  ingredient_name,
  unit,
  anchor_date,
  anchor_count,
  date,
  day_usage,
  day_received,
  day_transfer_in,
  day_transfer_out,
  audit_adj,
  ending_balance,
  details_json)
WITH SCHEMA COMPENSATION
AS WITH latest_audit AS (
  SELECT c.store_id, c.ingredient_id, c.audit_id, c.audit_date, c.count_quantity,
         CASE
           WHEN raw_ts_msk IS NOT NULL AND CAST(raw_ts_msk AS DATE) = CAST(c.audit_date AS DATE)
             THEN raw_ts_msk
           ELSE CAST(concat(c.audit_date, 'T23:59:59') AS TIMESTAMP)
         END AS cut_ts
  FROM (
    SELECT c.store_id, c.ingredient_id, c.audit_id, c.audit_date, c.count_quantity,
           CASE
             WHEN h.audit_timestamp LIKE '%Z'
               THEN CAST(h.audit_timestamp AS TIMESTAMP) + INTERVAL 3 HOURS
             ELSE try_cast(h.audit_timestamp AS TIMESTAMP)
           END AS raw_ts_msk
    FROM workspace.inventory_tabular.fact_audit_counts c
    JOIN workspace.inventory_tabular.fact_audit_headers h ON h.audit_id = c.audit_id
    WHERE h.status = 'approved'
  ) c
),
anchor_ranked AS (
  SELECT store_id, ingredient_id, audit_id, count_quantity AS audit_count, cut_ts AS event_ts,
         ROW_NUMBER() OVER (
           PARTITION BY store_id, ingredient_id
           ORDER BY audit_date DESC, cut_ts DESC, audit_id DESC
         ) AS rn
  FROM latest_audit
),
anchor_last AS (
  SELECT store_id, ingredient_id, audit_id, audit_count, event_ts
  FROM anchor_ranked WHERE rn = 1
),
anchor_picked AS (
  SELECT store_id, ingredient_id, audit_id, audit_count, event_ts
  FROM anchor_ranked WHERE rn = 2
  UNION ALL
  SELECT a1.store_id, a1.ingredient_id, a1.audit_id, a1.audit_count, a1.event_ts
  FROM anchor_ranked a1
  WHERE a1.rn = 1
    AND NOT EXISTS (SELECT 1 FROM anchor_ranked a2
                    WHERE a2.store_id = a1.store_id
                      AND a2.ingredient_id = a1.ingredient_id
                      AND a2.rn = 2)
),
pos AS (
  SELECT store_id, ingredient_id, event_ts,
         -consumed_qty AS qty_change,
         product, qty_units,
         (consumed_qty < 0) AS is_return,
         order_number,
         CASE WHEN consumed_qty < 0 THEN 'return' ELSE 'sale' END AS transaction_type
  FROM workspace.inventory_tabular.view_pos_sales_resolved
),
unaudited_pairs AS (
  SELECT store_id, ingredient_id, MIN(event_ts) - INTERVAL 1 SECOND AS event_ts
  FROM (
    SELECT store_id, ingredient_id, event_ts FROM pos
    UNION ALL
    SELECT store_id, ingredient_id, event_ts FROM workspace.inventory_tabular.view_inventory_movements
  ) m
  WHERE store_id IS NOT NULL AND ingredient_id IS NOT NULL AND event_ts IS NOT NULL
    AND NOT EXISTS (
      SELECT 1 FROM anchor_picked a
      WHERE a.store_id = m.store_id AND a.ingredient_id = m.ingredient_id
    )
  GROUP BY store_id, ingredient_id
),
anchor_effective AS (
  SELECT store_id, ingredient_id, audit_id, audit_count, event_ts, 'approved' AS transaction_type
  FROM anchor_picked
  UNION ALL
  SELECT store_id, ingredient_id, 'INIT' AS audit_id, CAST(0.0 AS DOUBLE) AS audit_count, event_ts, 'baseline' AS transaction_type
  FROM unaudited_pairs
),
events AS (
  SELECT a.store_id, a.ingredient_id, a.event_ts, 'audit' AS source,
         CAST(NULL AS DOUBLE) AS qty_change, a.audit_count, a.audit_id,
         CAST(NULL AS STRING) AS po_id, CAST(NULL AS STRING) AS product,
         CAST(NULL AS DOUBLE) AS qty_units, CAST(NULL AS STRING) AS order_number, a.transaction_type
  FROM anchor_effective a
  UNION ALL
  SELECT l.store_id, l.ingredient_id,
         CASE WHEN l.event_ts > a.event_ts THEN l.event_ts ELSE a.event_ts + INTERVAL 1 SECOND END AS event_ts,
         'audit' AS source,
         CAST(NULL AS DOUBLE) AS qty_change, l.audit_count, l.audit_id,
         CAST(NULL AS STRING) AS po_id, CAST(NULL AS STRING) AS product,
         CAST(NULL AS DOUBLE) AS qty_units, CAST(NULL AS STRING) AS order_number, 'approved' AS transaction_type
  FROM anchor_last l
  JOIN anchor_effective a ON a.store_id = l.store_id AND a.ingredient_id = l.ingredient_id AND a.audit_id != l.audit_id
  UNION ALL
  SELECT p.store_id, p.ingredient_id, p.event_ts,
         CASE WHEN p.is_return THEN 'pos_return' ELSE 'pos_sale' END,
         p.qty_change,
         CAST(NULL AS DOUBLE), CAST(NULL AS STRING), CAST(NULL AS STRING), p.product, p.qty_units, CAST(p.order_number AS STRING), p.transaction_type
  FROM pos p
  JOIN anchor_effective a ON a.store_id = p.store_id AND a.ingredient_id = p.ingredient_id AND p.event_ts > a.event_ts
  UNION ALL
  SELECT m.store_id, m.ingredient_id, m.event_ts, m.source, m.qty_change,
         CAST(NULL AS DOUBLE), CAST(NULL AS STRING), m.po_id,
         CAST(NULL AS STRING), CAST(NULL AS DOUBLE), CAST(NULL AS STRING), m.transaction_type
  FROM workspace.inventory_tabular.view_inventory_movements m
  JOIN anchor_effective a ON a.store_id = m.store_id AND a.ingredient_id = m.ingredient_id AND m.event_ts > a.event_ts
),
ev AS (
  SELECT s.store_id, s.store_code, s.store_name,
         e.ingredient_id, i.ingredient_name, i.unit,
         e.source, e.event_ts, CAST(e.event_ts AS DATE) AS d,
         e.qty_change, e.audit_count, e.audit_id,
         e.po_id, e.product, e.qty_units, e.order_number, e.transaction_type
  FROM events e
  JOIN workspace.inventory_tabular.dim_stores s ON s.store_id = e.store_id
  JOIN workspace.inventory_tabular.dim_ingredients i ON i.ingredient_id = e.ingredient_id
),
anchor AS (
  SELECT store_id, ingredient_id, event_ts AS anchor_ts, audit_count AS anchor_count,
         CAST(event_ts AS DATE) AS anchor_date,
         ROW_NUMBER() OVER (PARTITION BY store_id, ingredient_id ORDER BY event_ts ASC, audit_id ASC) AS rn
  FROM ev WHERE source = 'audit'
),
pass1 AS (
  SELECT e.*, an.anchor_ts, an.anchor_count,
         an.anchor_count + COALESCE(SUM(COALESCE(e.qty_change, 0)) OVER (
           PARTITION BY e.store_id, e.ingredient_id
           ORDER BY e.event_ts, e.audit_id, e.po_id, e.order_number, e.product, e.source, e.qty_change
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS running_before
  FROM ev e
  JOIN anchor an
    ON an.store_id = e.store_id AND an.ingredient_id = e.ingredient_id AND an.rn = 1
),
day_agg AS (
  SELECT store_id, ingredient_id, d,
         ROUND(SUM(CASE WHEN source IN ('pos_sale', 'pos_return')
                          OR (source = 'inventory_tx' AND transaction_type = 'production'
                              AND COALESCE(qty_change, 0) < 0)
                        THEN -qty_change ELSE 0 END), 1) AS day_usage,
         ROUND(SUM(CASE WHEN source IN ('po_receipt', 'transfer_in')
                          OR (source = 'inventory_tx'
                              AND NOT (transaction_type = 'production'
                                       AND COALESCE(qty_change, 0) < 0))
                        THEN qty_change ELSE 0 END), 1) AS day_received,
         ROUND(SUM(CASE WHEN source = 'transfer_in' THEN qty_change ELSE 0 END), 1) AS day_transfer_in,
         ROUND(SUM(CASE WHEN source = 'transfer_out' THEN -qty_change ELSE 0 END), 1) AS day_transfer_out,
         ROUND(SUM(CASE WHEN source = 'audit' THEN audit_count - running_before ELSE 0 END), 1) AS audit_adj,
         SUM(CASE WHEN source = 'audit' THEN audit_count - running_before
                  ELSE qty_change END) AS day_delta
  FROM pass1
  GROUP BY store_id, ingredient_id, d
),
ending AS (
  SELECT dg.store_id, dg.ingredient_id, dg.d,
         ROUND(a.anchor_count + SUM(dg.day_delta) OVER (
           PARTITION BY dg.store_id, dg.ingredient_id ORDER BY dg.d
           ROWS UNBOUNDED PRECEDING), 1) AS ending_balance
  FROM day_agg dg
  JOIN anchor a ON a.store_id = dg.store_id AND a.ingredient_id = dg.ingredient_id AND a.rn = 1
),
details AS (
  SELECT store_id, ingredient_id, d,
         to_json(array_sort(collect_list(named_struct(
           'time', CAST(event_ts AS STRING),
           'kind', CASE source
                     WHEN 'pos_sale' THEN 'sale'
                     WHEN 'pos_return' THEN 'return'
                     WHEN 'po_receipt' THEN 'po'
                     WHEN 'transfer_in' THEN 'transfer-in'
                     WHEN 'transfer_out' THEN 'transfer-out'
                     WHEN 'inventory_tx' THEN CASE WHEN transaction_type = 'production'
                                                   THEN CASE WHEN qty_change > 0 THEN 'production-yield'
                                                             ELSE 'production-usage' END
                                                   ELSE 'adjustment' END
                     ELSE 'audit' END,
           'product', product,
           'sold_qty', CASE WHEN source = 'pos_return' THEN ABS(qty_units) ELSE qty_units END,
           'consumed', CASE WHEN source = 'pos_sale' THEN ROUND(-qty_change, 1) END,
           'qty', CASE WHEN source = 'pos_return' THEN ROUND(qty_change, 1)
                       WHEN source NOT IN ('pos_sale', 'audit') THEN qty_change END,
           'po_id', po_id,
           'audit_count', audit_count,
           'adj', CASE WHEN source = 'audit' THEN ROUND(audit_count - running_before, 1) END,
           'is_anchor', source = 'audit' AND event_ts = anchor_ts
         )))) AS details_json
  FROM pass1
  GROUP BY store_id, ingredient_id, d
)
SELECT p.store_id, p.store_code, p.store_name, p.ingredient_id, p.ingredient_name, p.unit,
       a.anchor_date, a.anchor_count,
       p.d AS date, dg.day_usage, dg.day_received, dg.day_transfer_in, dg.day_transfer_out,
       dg.audit_adj, e.ending_balance, dt.details_json
FROM (SELECT DISTINCT store_id, store_code, store_name, ingredient_id, ingredient_name, unit, d
      FROM pass1) p
JOIN anchor a ON a.store_id = p.store_id AND a.ingredient_id = p.ingredient_id AND a.rn = 1
JOIN day_agg  dg ON dg.store_id = p.store_id AND dg.ingredient_id = p.ingredient_id AND dg.d = p.d
JOIN ending   e  ON e.store_id = p.store_id AND e.ingredient_id = p.ingredient_id AND e.d = p.d
JOIN details  dt ON dt.store_id = p.store_id AND dt.ingredient_id = p.ingredient_id AND dt.d = p.d;
