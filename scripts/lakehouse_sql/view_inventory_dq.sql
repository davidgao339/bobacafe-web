-- view_inventory_dq — 1-stop Data Quality alarm view (Layer 2, standalone over Layer 1 + raw dims/facts).
-- Surfaced directly in Purchase Orders & Recipes UI. Flags four concrete classes of silent PO bugs:
--   1. unmapped_pos: POS items sold in the last 14 days with 0 ingredient depletion (excl. modifiers)
--   2. duplicate_recipe: duplicate (recipe_type, product_id, ingredient_id) rows in fact_recipe_ingredients
--   3. duplicate_product: active dim_product rows sharing the same normalized Russian name
--   4. audit_anomaly: recent approved audits with suspected 1000x unit typos (e.g. 3 vs 3000 ml),
--      fat-finger spikes (e.g. 222,662 ml), or same-day duplicate approved audits
CREATE OR REPLACE VIEW inventory_tabular.view_inventory_dq (
  issue_type,
  severity,
  entity_name,
  detail,
  metric_value,
  store_code,
  last_seen_date)
WITH SCHEMA COMPENSATION
AS WITH recent_sales AS (
  SELECT
    t.product AS pos_product,
    MAX(t.date) AS last_sold_date,
    MAX(t.store_name) AS sample_store,
    SUM(CASE WHEN COALESCE(t.is_return, FALSE) THEN -ABS(t.qty) ELSE t.qty END) AS total_qty_30d,
    lower(replace(replace(trim(regexp_replace(t.product, '\\s+', ' ')), '-', ' '), 'ё', 'е')) AS nkey
  FROM workspace.default.transactions t
  WHERE to_date(t.date) >= date_add(current_date(), -30)
    AND ((COALESCE(t.is_return, FALSE) AND t.qty != 0)
      OR (NOT COALESCE(t.is_return, FALSE) AND t.qty > 0))
  GROUP BY t.product, lower(replace(replace(trim(regexp_replace(t.product, '\\s+', ' ')), '-', ' '), 'ё', 'е'))
),
dim_picked AS (
  SELECT product_id, is_modifier, nkey FROM (
    SELECT product_id, COALESCE(is_modifier, FALSE) AS is_modifier,
           lower(replace(replace(trim(regexp_replace(product_ru, '\\s+', ' ')), '-', ' '), 'ё', 'е')) AS nkey,
           ROW_NUMBER() OVER (
             PARTITION BY lower(replace(replace(trim(regexp_replace(product_ru, '\\s+', ' ')), '-', ' '), 'ё', 'е'))
             ORDER BY COALESCE(is_active, FALSE) DESC, product_id DESC) AS rn
    FROM workspace.gold.dim_product
    WHERE product_ru IS NOT NULL
  ) t WHERE rn = 1
),
resolved_nkeys AS (
  SELECT DISTINCT
         lower(replace(replace(trim(regexp_replace(product, '\\s+', ' ')), '-', ' '), 'ё', 'е')) AS nkey
  FROM workspace.inventory_tabular.view_pos_sales_resolved
  WHERE date >= date_add(current_date(), -30)
  UNION
  SELECT DISTINCT a.pos_nkey AS nkey
  FROM workspace.gold.dim_product_alias a
  JOIN workspace.gold.dim_product p ON p.product_id = a.product_id
  JOIN (
    SELECT DISTINCT lower(replace(replace(trim(regexp_replace(product, '\\s+', ' ')), '-', ' '), 'ё', 'е')) AS nkey
    FROM workspace.inventory_tabular.view_pos_sales_resolved
    WHERE date >= date_add(current_date(), -30)
  ) r ON r.nkey = lower(replace(replace(trim(regexp_replace(p.product_ru, '\\s+', ' ')), '-', ' '), 'ё', 'е'))
),
unmapped_14d AS (
  SELECT
    'unmapped_pos' AS issue_type,
    'high' AS severity,
    s.pos_product AS entity_name,
    concat('Sold ', CAST(ROUND(s.total_qty_30d, 1) AS STRING), ' pcs (30d) with 0 depletion',
           CASE WHEN dp.product_id IS NOT NULL THEN concat(' [pid=', CAST(dp.product_id AS STRING), ']') ELSE ' [no dim_product]' END) AS detail,
    CAST(s.total_qty_30d AS DOUBLE) AS metric_value,
    CAST(s.sample_store AS STRING) AS store_code,
    CAST(s.last_sold_date AS STRING) AS last_seen_date
  FROM recent_sales s
  LEFT JOIN dim_picked dp ON dp.nkey = s.nkey
  LEFT JOIN resolved_nkeys rn ON rn.nkey = s.nkey
  WHERE rn.nkey IS NULL
    AND NOT COALESCE(dp.is_modifier, FALSE)
    AND to_date(s.last_sold_date) >= date_add(current_date(), -14)
),
dup_recipes AS (
  SELECT
    'duplicate_recipe' AS issue_type,
    'high' AS severity,
    MAX(recipe_product_name) AS entity_name,
    concat(CAST(COUNT(*) AS STRING), ' duplicate ', recipe_type, ' rows for ingredient #', CAST(ingredient_id AS STRING), ' (pid=', CAST(product_id AS STRING), ')') AS detail,
    CAST(COUNT(*) AS DOUBLE) AS metric_value,
    'ALL' AS store_code,
    CAST(current_date() AS STRING) AS last_seen_date
  FROM workspace.inventory_tabular.fact_recipe_ingredients
  WHERE product_id IS NOT NULL
  GROUP BY recipe_type, product_id, ingredient_id
  HAVING COUNT(*) > 1
),
dup_products AS (
  SELECT
    'duplicate_product' AS issue_type,
    'medium' AS severity,
    MIN(product_ru) AS entity_name,
    concat(CAST(COUNT(*) AS STRING), ' active dim_product rows share name (ids: ',
           concat_ws(', ', array_sort(collect_list(CAST(product_id AS STRING)))), ')') AS detail,
    CAST(COUNT(*) AS DOUBLE) AS metric_value,
    'ALL' AS store_code,
    CAST(current_date() AS STRING) AS last_seen_date
  FROM workspace.gold.dim_product
  WHERE COALESCE(is_active, TRUE) AND product_ru IS NOT NULL
  GROUP BY lower(replace(replace(trim(regexp_replace(product_ru, '\\s+', ' ')), '-', ' '), 'ё', 'е'))
  HAVING COUNT(*) > 1
),
audit_ranked AS (
  SELECT
    c.store_id, s.store_code, c.ingredient_id, i.ingredient_name, i.unit,
    c.audit_id, c.audit_date, c.count_quantity,
    ROW_NUMBER() OVER (
      PARTITION BY c.store_id, c.ingredient_id
      ORDER BY c.audit_date DESC, h.audit_timestamp DESC, c.audit_id DESC
    ) AS rn
  FROM workspace.inventory_tabular.fact_audit_counts c
  JOIN workspace.inventory_tabular.fact_audit_headers h ON h.audit_id = c.audit_id
  JOIN workspace.inventory_tabular.dim_stores s ON s.store_id = c.store_id AND s.is_active
  JOIN workspace.inventory_tabular.dim_ingredients i ON i.ingredient_id = c.ingredient_id AND NOT COALESCE(i.is_hidden, FALSE)
  WHERE h.status = 'approved'
),
audit_pairs AS (
  SELECT
    a1.store_code, a1.ingredient_id, a1.ingredient_name, a1.unit,
    a1.audit_id AS last_audit_id, a1.audit_date AS last_date, a1.count_quantity AS last_qty,
    a2.audit_id AS prev_audit_id, a2.audit_date AS prev_date, a2.count_quantity AS prev_qty,
    prior_day.prior_qty
  FROM audit_ranked a1
  LEFT JOIN audit_ranked a2 ON a2.store_id = a1.store_id AND a2.ingredient_id = a1.ingredient_id AND a2.rn = 2
  LEFT JOIN (
    SELECT store_id, ingredient_id, audit_date AS last_d, MAX(prev_q) AS prior_qty FROM (
      SELECT r1.store_id, r1.ingredient_id, r1.audit_date, r2.count_quantity AS prev_q,
             ROW_NUMBER() OVER (PARTITION BY r1.store_id, r1.ingredient_id ORDER BY r2.audit_date DESC, r2.audit_id DESC) AS prn
      FROM audit_ranked r1
      JOIN audit_ranked r2
        ON r2.store_id = r1.store_id AND r2.ingredient_id = r1.ingredient_id AND r2.audit_date < r1.audit_date
      WHERE r1.rn = 1
    ) x WHERE prn = 1
    GROUP BY store_id, ingredient_id, audit_date
  ) prior_day ON prior_day.store_id = a1.store_id AND prior_day.ingredient_id = a1.ingredient_id AND prior_day.last_d = a1.audit_date
  WHERE a1.rn = 1
    AND to_date(a1.audit_date) >= date_add(current_date(), -30)
),
audit_anomalies AS (
  SELECT
    'audit_anomaly' AS issue_type,
    'high' AS severity,
    concat(ingredient_name, ' (', store_code, ')') AS entity_name,
    CASE
      WHEN unit IN ('мл', 'гр', 'г') AND last_qty > 0 AND last_qty < 50
           AND COALESCE(prior_qty, 0) >= 500
        THEN concat('Unit typo? Audit ', last_audit_id, ' = ', CAST(last_qty AS STRING), ' ', unit,
                    ' vs prior ', CAST(prior_qty AS STRING), ' ', unit)
      WHEN COALESCE(prior_qty, 0) > 0
           AND last_qty > prior_qty * 2.5
           AND last_qty >= 100000
        THEN concat('Spike typo? Audit ', last_audit_id, ' = ', CAST(last_qty AS STRING), ' ', unit,
                    ' vs prior ', CAST(prior_qty AS STRING), ' ', unit)
      WHEN prev_date = last_date AND prev_audit_id != last_audit_id
        THEN concat('Duplicate same-day audits (', prev_audit_id, ' & ', last_audit_id, ' on ', last_date, ')')
    END AS detail,
    CAST(last_qty AS DOUBLE) AS metric_value,
    store_code,
    CAST(last_date AS STRING) AS last_seen_date
  FROM audit_pairs
  WHERE (unit IN ('мл', 'гр', 'г') AND last_qty > 0 AND last_qty < 50
         AND COALESCE(prior_qty, 0) >= 500)
     OR (COALESCE(prior_qty, 0) > 0
         AND last_qty > prior_qty * 2.5
         AND last_qty >= 100000)
     OR (prev_date = last_date AND prev_audit_id != last_audit_id)
)
SELECT * FROM unmapped_14d
UNION ALL
SELECT * FROM dup_recipes
UNION ALL
SELECT * FROM dup_products
UNION ALL
SELECT * FROM audit_anomalies;
