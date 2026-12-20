-- view_ingredient_wac_30d — Level 0 purchased-item unit cost (30-day rolling PO WAC,
-- falling back to last_purchase_cost, then dim_ingredients.cost_per_unit, then 0.0).
CREATE OR REPLACE VIEW inventory_tabular.view_ingredient_wac_30d AS
WITH po_ranked AS (
    SELECT
        l.ingredient_id,
        l.received_quantity,
        l.unit_cost,
        h.received_date,
        ROW_NUMBER() OVER (PARTITION BY l.ingredient_id ORDER BY h.received_date DESC) AS rn
    FROM workspace.inventory_tabular.fact_purchase_order_lines l
    JOIN workspace.inventory_tabular.fact_purchase_orders h ON l.po_id = h.po_id
    WHERE h.status = 'received'
      AND l.received_quantity > 0
      AND l.unit_cost > 0
),
wac_30d AS (
    SELECT
        ingredient_id,
        ROUND(SUM(received_quantity * unit_cost) / SUM(received_quantity), 4) AS wac_30d,
        SUM(received_quantity) AS units_30d,
        COUNT(*) AS po_count_30d
    FROM po_ranked
    WHERE received_date >= date_sub(current_date(), 30)
    GROUP BY ingredient_id
),
last_po AS (
    SELECT
        ingredient_id,
        unit_cost AS last_purchase_cost,
        received_date AS last_purchase_date
    FROM po_ranked
    WHERE rn = 1
)
SELECT
    i.ingredient_id,
    i.ingredient_name,
    i.unit,
    i.supplier_id,
    i.supplier_name,
    i.product_type,
    i.is_warehouse_only,
    i.is_hidden,
    COALESCE(i.cost_per_unit, 0.0) AS manual_catalog_cost,
    w.wac_30d,
    w.units_30d,
    w.po_count_30d,
    lp.last_purchase_cost,
    lp.last_purchase_date,
    CASE
        WHEN w.wac_30d IS NOT NULL THEN '30d_wac'
        WHEN lp.last_purchase_cost IS NOT NULL THEN 'last_purchase'
        WHEN i.cost_per_unit > 0 THEN 'manual_catalog'
        ELSE 'unpriced'
    END AS cost_source,
    COALESCE(w.wac_30d, lp.last_purchase_cost, i.cost_per_unit, 0.0) AS effective_unit_cost
FROM workspace.inventory_tabular.dim_ingredients i
LEFT JOIN wac_30d w ON i.ingredient_id = w.ingredient_id
LEFT JOIN last_po lp ON i.ingredient_id = lp.ingredient_id;
