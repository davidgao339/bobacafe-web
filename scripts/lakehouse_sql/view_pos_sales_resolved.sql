-- view_pos_sales_resolved — the POS sale bridge as a standalone lakehouse primitive (Layer 1).
-- One row per bronze sale/return line × affected ingredient: WHICH ingredient each
-- sold unit depletes and HOW MUCH (consumed_qty, positive = depletion, negative = return credit).
--
-- Systemic safeguards:
--   - Deduplicates fact_recipe_ingredients inside CTEs (GROUP BY) so duplicate rows can NEVER
--     double-count ingredient consumption.
--   - Derives serving packaging for finished goods via COALESCE(packaging_ingredient_id,
--     CASE WHEN product_type = 'corndogs' THEN 95 END), so every new corn dog SKU automatically
--     depletes corn dog trays (id=95) without manual per-SKU tagging.
--
-- Resolution Paths:
--   Path A: retail recipes by product_id (drinks/composites);
--   Path B: finished direct link — dim_ingredients.item_class='finished' row with matching
--           product_id depletes 1 шт per sale (only when product has NO retail recipe);
--   Path B_PKG: serving packaging attached to finished goods (explicit or by product_type);
--   Path C: NULL-pid retail recipes (pseudo-products 'Списание - …') by normalized spelling;
--   Path D: fallback retail recipe match by normalized name if PID has no recipe & is not finished.
CREATE OR REPLACE VIEW inventory_tabular.view_pos_sales_resolved (
  store_id,
  event_ts,
  date,
  ingredient_id,
  product,
  qty_units,
  consumed_qty,
  order_number)
WITH SCHEMA COMPENSATION
AS WITH sales_stream AS (
  SELECT t.datetime AS event_ts, CAST(t.date AS DATE) AS date, t.product,
         lower(replace(replace(trim(regexp_replace(t.product, '\\s+', ' ')), '-', ' '), 'ё', 'е')) AS pos_nkey,
         CASE WHEN COALESCE(t.is_return, FALSE) THEN -ABS(t.qty) ELSE t.qty END AS qty,
         t.order_number,
         CASE t.store_name
           WHEN 'НОВО КП' THEN 1 WHEN 'ГРИН ПАРК' THEN 2 WHEN 'БОН ПАССАЖ' THEN 3
           WHEN 'ЧЕРНОМОРСКИЙ' THEN 4 WHEN 'СОВЕТОВ' THEN 5 WHEN 'ГАЛЕРЕЯ' THEN 6
           WHEN 'ОЗМОЛЛ' THEN 10 WHEN 'КИОСК' THEN 13 WHEN 'АНАПА' THEN 11 WHEN 'ГЕЛЕНДЖИК' THEN 12
         END AS store_id
  FROM workspace.default.transactions t
  WHERE (COALESCE(t.is_return, FALSE) AND t.qty != 0)
     OR (NOT COALESCE(t.is_return, FALSE) AND t.qty > 0)
),
dim_picked AS (
  SELECT product_id, product_ru AS dim_name, nkey FROM (
    SELECT product_id, product_ru,
           lower(replace(replace(trim(regexp_replace(product_ru, '\\s+', ' ')), '-', ' '), 'ё', 'е')) AS nkey,
           ROW_NUMBER() OVER (
             PARTITION BY lower(replace(replace(trim(regexp_replace(product_ru, '\\s+', ' ')), '-', ' '), 'ё', 'е'))
             ORDER BY COALESCE(is_active, FALSE) DESC, product_id DESC) AS rn
    FROM workspace.gold.dim_product
    WHERE product_ru IS NOT NULL
  ) t WHERE rn = 1
),
alias_map AS (
  SELECT a.pos_nkey, a.product_id, p.product_ru AS dim_name
  FROM workspace.gold.dim_product_alias a
  JOIN workspace.gold.dim_product p ON p.product_id = a.product_id
),
product_map AS (
  SELECT DISTINCT
         t.product,
         COALESCE(am.product_id, dp.product_id) AS product_id,
         COALESCE(am.dim_name, dp.dim_name) AS dim_name
  FROM (SELECT DISTINCT product, pos_nkey AS nkey FROM sales_stream) t
  LEFT JOIN alias_map am ON am.pos_nkey = t.nkey
  LEFT JOIN dim_picked dp ON dp.nkey = t.nkey
  WHERE COALESCE(am.product_id, dp.product_id) IS NOT NULL
),
-- Deduplicated retail recipes by product_id (guards against duplicate Delta inserts)
retail_by_pid AS (
  SELECT product_id, ingredient_id, MAX(amount_per_serving) AS amount_per_serving
  FROM workspace.inventory_tabular.fact_recipe_ingredients
  WHERE recipe_type = 'retail' AND product_id IS NOT NULL
  GROUP BY product_id, ingredient_id
),
-- Deduplicated NULL-pid retail recipes (POS pseudo-products) by normalized name
retail_null_pid_by_nkey AS (
  SELECT lower(replace(replace(trim(regexp_replace(recipe_product_name, '\\s+', ' ')), '-', ' '), 'ё', 'е')) AS r_nkey,
         ingredient_id,
         MAX(amount_per_serving) AS amount_per_serving
  FROM workspace.inventory_tabular.fact_recipe_ingredients
  WHERE recipe_type = 'retail' AND product_id IS NULL AND recipe_product_name IS NOT NULL
  GROUP BY lower(replace(replace(trim(regexp_replace(recipe_product_name, '\\s+', ' ')), '-', ' '), 'ё', 'е')),
           ingredient_id
),
-- Deduplicated non-null-pid retail recipes by normalized name (Path D fallback)
retail_nonnull_by_nkey AS (
  SELECT lower(replace(replace(trim(regexp_replace(recipe_product_name, '\\s+', ' ')), '-', ' '), 'ё', 'е')) AS r_nkey,
         ingredient_id,
         MAX(amount_per_serving) AS amount_per_serving
  FROM workspace.inventory_tabular.fact_recipe_ingredients
  WHERE recipe_type = 'retail' AND product_id IS NOT NULL AND recipe_product_name IS NOT NULL
  GROUP BY lower(replace(replace(trim(regexp_replace(recipe_product_name, '\\s+', ' ')), '-', ' '), 'ё', 'е')),
           ingredient_id
),
finished_link AS (
  -- One stock-keeping dim_ingredients row per product_id (deduped).
  -- Serving packaging defaults automatically by product_type (e.g. corndogs -> tray id=95)
  -- when packaging_ingredient_id is not explicitly set.
  SELECT z.ingredient_id, z.product_id, z.effective_packaging_id AS packaging_ingredient_id FROM (
    SELECT i.ingredient_id, i.product_id,
           COALESCE(i.packaging_ingredient_id,
                    CASE WHEN i.product_type = 'corndogs' THEN 95 END) AS effective_packaging_id,
           ROW_NUMBER() OVER (PARTITION BY i.product_id ORDER BY i.ingredient_id) AS rn
    FROM workspace.inventory_tabular.dim_ingredients i
    WHERE i.item_class = 'finished' AND i.product_id IS NOT NULL
  ) z WHERE rn = 1
)
-- Path A: Retail recipes by matched product_id
SELECT s.store_id, s.event_ts, s.date,
       r.ingredient_id, pm.dim_name AS product,
       s.qty AS qty_units, (s.qty * r.amount_per_serving) AS consumed_qty, s.order_number
FROM sales_stream s
JOIN product_map pm ON pm.product = s.product
JOIN retail_by_pid r ON r.product_id = pm.product_id
WHERE s.store_id IS NOT NULL
UNION ALL
-- Path B: Finished good 1:1 depletion (only when no retail recipe exists)
SELECT s.store_id, s.event_ts, s.date,
       fl.ingredient_id, pm.dim_name AS product,
       s.qty AS qty_units, s.qty AS consumed_qty, s.order_number
FROM sales_stream s
JOIN product_map pm ON pm.product = s.product
JOIN finished_link fl ON fl.product_id = pm.product_id
WHERE s.store_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM retail_by_pid r2 WHERE r2.product_id = pm.product_id)
UNION ALL
-- Path B_PKG: Finished good serving packaging (e.g. Подложка для корн-дога id=95)
SELECT s.store_id, s.event_ts, s.date,
       fl.packaging_ingredient_id AS ingredient_id, pm.dim_name AS product,
       s.qty AS qty_units, s.qty AS consumed_qty, s.order_number
FROM sales_stream s
JOIN product_map pm ON pm.product = s.product
JOIN finished_link fl ON fl.product_id = pm.product_id
WHERE s.store_id IS NOT NULL
  AND fl.packaging_ingredient_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM retail_by_pid r2
                  WHERE r2.product_id = pm.product_id
                    AND r2.ingredient_id = fl.packaging_ingredient_id)
UNION ALL
-- Path C: NULL-pid retail recipes (pseudo-products) matched by normalized name
SELECT s.store_id, s.event_ts, s.date,
       r.ingredient_id, s.product,
       s.qty AS qty_units, (s.qty * r.amount_per_serving) AS consumed_qty, s.order_number
FROM sales_stream s
LEFT JOIN product_map pm ON pm.product = s.product
JOIN retail_null_pid_by_nkey r ON r.r_nkey = s.pos_nkey
WHERE s.store_id IS NOT NULL
  AND (
    pm.product_id IS NULL
    OR (
      NOT EXISTS (SELECT 1 FROM retail_by_pid r2 WHERE r2.product_id = pm.product_id)
      AND NOT EXISTS (SELECT 1 FROM finished_link fl2 WHERE fl2.product_id = pm.product_id)
    )
  )
UNION ALL
-- Path D: Fallback recipe match by normalized name if PID has no recipe and is not finished
SELECT s.store_id, s.event_ts, s.date,
       r.ingredient_id, pm.dim_name AS product,
       s.qty AS qty_units, (s.qty * r.amount_per_serving) AS consumed_qty, s.order_number
FROM sales_stream s
JOIN product_map pm ON pm.product = s.product
JOIN retail_nonnull_by_nkey r ON r.r_nkey = s.pos_nkey
WHERE s.store_id IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM retail_by_pid r2 WHERE r2.product_id = pm.product_id)
  AND NOT EXISTS (SELECT 1 FROM finished_link fl2 WHERE fl2.product_id = pm.product_id);
