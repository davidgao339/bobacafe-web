-- view_production_boms — production BOMs (one row per output product × input ingredient).
-- Uses LEFT JOIN to dim_ingredients out_i with normalized name fallback so newly
-- authored production recipes are never silently dropped before a dim_ingredients
-- SKU is created or linked.
CREATE OR REPLACE VIEW inventory_tabular.view_production_boms (
  output_ingredient_id,
  output_product_name,
  output_unit,
  product_id,
  input_ingredient_id,
  input_ingredient_name,
  input_unit,
  amount_per_serving)
WITH SCHEMA COMPENSATION
AS WITH out_picked AS (
  SELECT ingredient_id, ingredient_name, unit, product_id, nkey
  FROM (
    SELECT
      ingredient_id,
      ingredient_name,
      unit,
      product_id,
      lower(replace(replace(trim(regexp_replace(ingredient_name, '\\s+', ' ')), '-', ' '), 'ё', 'е')) AS nkey,
      ROW_NUMBER() OVER (
        PARTITION BY lower(replace(replace(trim(regexp_replace(ingredient_name, '\\s+', ' ')), '-', ' '), 'ё', 'е'))
        ORDER BY COALESCE(is_hidden, FALSE) ASC, ingredient_id ASC
      ) AS rn
    FROM workspace.inventory_tabular.dim_ingredients
  ) t
  WHERE rn = 1
)
SELECT
    out_i.ingredient_id   AS output_ingredient_id,
    COALESCE(out_i.ingredient_name, r.recipe_product_name) AS output_product_name,
    COALESCE(out_i.unit, 'шт') AS output_unit,
    COALESCE(out_i.product_id, r.product_id) AS product_id,
    r.ingredient_id       AS input_ingredient_id,
    in_i.ingredient_name  AS input_ingredient_name,
    in_i.unit             AS input_unit,
    r.amount_per_serving
FROM workspace.inventory_tabular.fact_recipe_ingredients r
LEFT JOIN out_picked out_i
  ON (r.product_id IS NOT NULL AND out_i.product_id = r.product_id)
  OR out_i.nkey = lower(replace(replace(trim(regexp_replace(r.recipe_product_name, '\\s+', ' ')), '-', ' '), 'ё', 'е'))
JOIN workspace.inventory_tabular.dim_ingredients in_i
  ON in_i.ingredient_id = r.ingredient_id
WHERE r.recipe_type = 'production'
  AND (in_i.item_class != 'finished' OR in_i.item_class IS NULL)
