"""
Pure business logic, SQL builders, key normalization, and diff helpers
for Boba Cafe Master Data Portal (no Streamlit dependency).
"""

import re
from typing import Any
import numpy as np
import pandas as pd


def clean_text(val: Any, default: str = "") -> str:
    """Normalize any cell/input value into a clean stripped string without SQL escaping."""
    if val is None:
        return default
    try:
        if pd.isna(val):
            return default
    except Exception:
        pass
    text = str(val).strip()
    if not text or text.lower() in ("nan", "none"):
        return default
    return text


def sql_str(val: Any, default: str = "") -> str:
    """Sanitize a value for safe interpolation inside single-quoted Spark SQL literals."""
    text = clean_text(val, default)
    return text.replace("\\", "\\\\").replace("'", "''")


def normalize_pos_key_py(name: Any) -> str:
    """Match view_pos_sales_resolved.sql nkey: lowercase, collapsed spaces, '-' -> ' ', 'ё' -> 'е'."""
    text = clean_text(name).lower().replace("ё", "е").replace("-", " ")
    return re.sub(r"\s+", " ", text).strip()


def normalize_pos_key_sql(col_expr: str) -> str:
    """Spark SQL expression matching view_pos_sales_resolved.sql nkey."""
    return f"lower(replace(replace(trim(regexp_replace({col_expr}, '\\\\s+', ' ')), '-', ' '), 'ё', 'е'))"


def _to_int(val: Any, default: int = 0) -> int:
    try:
        if val is None or pd.isna(val):
            return default
        return int(float(val))
    except Exception:
        return default


def _to_float(val: Any, default: float = 0.0) -> float:
    try:
        if val is None or pd.isna(val):
            return default
        return float(val)
    except Exception:
        return default


def _to_bool(val: Any, default: bool = False) -> bool:
    if val is None:
        return default
    try:
        if pd.isna(val):
            return default
    except Exception:
        pass
    if isinstance(val, (bool, np.bool_)):
        return bool(val)
    if isinstance(val, (int, float, np.number)):
        return bool(val)
    return str(val).strip().lower() in ("true", "1", "t", "yes")


def _values_equal(v_orig: Any, v_new: Any) -> bool:
    orig_na = pd.isna(v_orig)
    new_na = pd.isna(v_new)
    if orig_na and new_na:
        return True
    if orig_na != new_na:
        return False

    # Check bool before int/float because isinstance(True, int) is True in Python
    if isinstance(v_orig, (bool, np.bool_)) or isinstance(v_new, (bool, np.bool_)):
        return _to_bool(v_orig) == _to_bool(v_new)

    if isinstance(v_orig, (int, float, np.number)) or isinstance(v_new, (int, float, np.number)):
        try:
            return abs(float(v_orig) - float(v_new)) <= 1e-4
        except Exception:
            return False

    return clean_text(v_orig) == clean_text(v_new)


def compute_row_diffs(
    orig_df: pd.DataFrame,
    edited_df: pd.DataFrame,
    compare_cols: list[str],
    required_text_col: str | None = None,
) -> tuple[list[pd.Series], int]:
    """Return (modified_or_new_rows, deleted_count) between orig_df and edited_df."""
    deleted_count = len(set(orig_df.index) - set(edited_df.index))
    modified_rows: list[pd.Series] = []

    for idx, row in edited_df.iterrows():
        if required_text_col and not clean_text(row.get(required_text_col)):
            continue
        if idx not in orig_df.index:
            modified_rows.append(row)
            continue
        orig = orig_df.loc[idx]
        if any(not _values_equal(orig.get(col), row.get(col)) for col in compare_cols):
            modified_rows.append(row)

    return modified_rows, deleted_count


def build_unmapped_query(lookback_days: int | None = 30) -> str:
    """Query SBIS POS items missing from dim_product using normalized nkey matching."""
    date_filter = ""
    if lookback_days is not None:
        date_filter = f"\n          AND CAST(t.date AS DATE) >= DATE_SUB(CURRENT_DATE(), {int(lookback_days)})"

    dim_nkey = normalize_pos_key_sql("product_ru")
    tx_nkey = normalize_pos_key_sql("t.product")

    return f"""
        WITH dim_nkeys AS (
            SELECT DISTINCT {dim_nkey} AS nkey
            FROM workspace.gold.dim_product
            WHERE product_ru IS NOT NULL
              AND TRIM(product_ru) != ''
            UNION
            SELECT DISTINCT pos_nkey AS nkey
            FROM workspace.gold.dim_product_alias
            WHERE pos_nkey IS NOT NULL
              AND TRIM(pos_nkey) != ''
        ),
        tx_summary AS (
            SELECT
                {tx_nkey} AS nkey,
                MAX(TRIM(t.product)) AS pos_product_name,
                COUNT(*) AS recent_transaction_count,
                MAX(CAST(t.date AS DATE)) AS last_seen_date,
                COALESCE(MAX(t.is_topping), FALSE) AS is_modifier
            FROM workspace.default.transactions t
            WHERE t.product IS NOT NULL
              AND TRIM(t.product) != ''
              AND COALESCE(t.transaction_type, '') != 'Non-Fiscal'{date_filter}
            GROUP BY 1
        )
        SELECT
            tx.pos_product_name,
            tx.recent_transaction_count,
            tx.last_seen_date,
            tx.is_modifier
        FROM tx_summary tx
        LEFT JOIN dim_nkeys d
          ON d.nkey = tx.nkey
        WHERE d.nkey IS NULL
        ORDER BY tx.recent_transaction_count DESC, tx.pos_product_name ASC
    """.strip()


def build_map_alias_sql(pos_product_name: str, product_id: int) -> str | None:
    """Build an idempotent MERGE mapping a raw POS spelling (by nkey) to an existing product_id."""
    raw_name = clean_text(pos_product_name)
    pid = _to_int(product_id, 0)
    if not raw_name or pid <= 0:
        return None
    nkey = normalize_pos_key_py(raw_name)
    if not nkey:
        return None

    return f"""
        MERGE INTO workspace.gold.dim_product_alias AS target
        USING (
            SELECT
                CAST('{sql_str(nkey)}' AS STRING) AS pos_nkey,
                CAST('{sql_str(raw_name)}' AS STRING) AS raw_pos_name,
                CAST({pid} AS INT) AS product_id
        ) AS source
        ON target.pos_nkey = source.pos_nkey
        WHEN MATCHED THEN UPDATE SET
            raw_pos_name = source.raw_pos_name,
            product_id = source.product_id,
            updated_at = current_timestamp()
        WHEN NOT MATCHED THEN INSERT (
            pos_nkey, raw_pos_name, product_id, updated_at
        ) VALUES (
            source.pos_nkey, source.raw_pos_name, source.product_id, current_timestamp()
        )
    """.strip()


def build_import_unmapped_sql(items: list[dict[str, Any]]) -> str | None:
    """Build a single atomic INSERT for selected unmapped SBIS items, deduped by nkey."""
    deduped: dict[str, tuple[str, bool]] = {}
    for item in items:
        name = clean_text(item.get("pos_product_name"))
        if not name:
            continue
        nkey = normalize_pos_key_py(name)
        if not nkey:
            continue
        is_mod = _to_bool(item.get("is_modifier"), False)
        if nkey not in deduped:
            deduped[nkey] = (name, is_mod)
        elif is_mod:
            deduped[nkey] = (deduped[nkey][0], True)

    if not deduped:
        return None

    values_sql = ",\n                ".join(
        f"(CAST('{sql_str(name)}' AS STRING), CAST({str(is_mod).upper()} AS BOOLEAN))"
        for name, is_mod in deduped.values()
    )
    dim_nkey = normalize_pos_key_sql("product_ru")
    src_nkey = normalize_pos_key_sql("src.product_ru")

    return f"""
        INSERT INTO workspace.gold.dim_product (
            product_id, parent_product_id, product_ru, parent_product_en, parent_product_ru,
            variant, category, subcategory, is_modifier, is_active, base_price, cost, updated_at
        )
        SELECT
            (SELECT COALESCE(MAX(product_id), 0) FROM workspace.gold.dim_product)
            + ROW_NUMBER() OVER (ORDER BY src.product_ru) AS product_id,
            (SELECT COALESCE(MAX(parent_product_id), 0) FROM workspace.gold.dim_product)
            + ROW_NUMBER() OVER (ORDER BY src.product_ru) AS parent_product_id,
            src.product_ru                               AS product_ru,
            src.product_ru                               AS parent_product_en,
            src.product_ru                               AS parent_product_ru,
            'Standard'                                   AS variant,
            'Uncategorized'                              AS category,
            'New POS Item'                               AS subcategory,
            src.is_modifier                              AS is_modifier,
            TRUE                                         AS is_active,
            CAST(0.0 AS DOUBLE)                          AS base_price,
            CAST(0.0 AS FLOAT)                           AS cost,
            current_timestamp()                          AS updated_at
        FROM (
            SELECT * FROM (
                VALUES
                {values_sql}
            ) AS v(product_ru, is_modifier)
        ) src
        LEFT JOIN (
            SELECT DISTINCT {dim_nkey} AS nkey
            FROM workspace.gold.dim_product
            WHERE product_ru IS NOT NULL
              AND TRIM(product_ru) != ''
        ) existing
          ON existing.nkey = {src_nkey}
        WHERE existing.nkey IS NULL
    """.strip()


def _row_to_dict(row: Any) -> dict[str, Any]:
    return row.to_dict() if hasattr(row, "to_dict") else dict(row)


def find_duplicate_active_nkeys(existing_df: pd.DataFrame, modified_rows: list[Any]) -> list[str]:
    """
    Detect whether applying `modified_rows` to `existing_df` would produce
    duplicate active `nkey` values in workspace.gold.dim_product.
    Only reports conflicts for nkeys touched by `modified_rows`.
    """
    active_by_pid: dict[int, tuple[str, str]] = {}
    if existing_df is not None and not existing_df.empty:
        for _, row in existing_df.iterrows():
            pid = _to_int(row.get("product_id"), 0)
            p_ru = clean_text(row.get("product_ru"))
            if pid > 0 and p_ru and _to_bool(row.get("is_active"), True):
                nk = normalize_pos_key_py(p_ru)
                if nk:
                    active_by_pid[pid] = (p_ru, nk)

    touched_nkeys: set[str] = set()
    new_active: list[tuple[str, str]] = []
    for raw_row in modified_rows:
        row = _row_to_dict(raw_row)
        pid = _to_int(row.get("product_id"), 0)
        p_ru = clean_text(row.get("product_ru"))
        is_act = _to_bool(row.get("is_active"), True)
        nk = normalize_pos_key_py(p_ru) if p_ru else ""

        if pid > 0:
            if is_act and nk:
                active_by_pid[pid] = (p_ru, nk)
                touched_nkeys.add(nk)
            else:
                active_by_pid.pop(pid, None)
        elif is_act and nk:
            new_active.append((p_ru, nk))
            touched_nkeys.add(nk)

    by_nkey: dict[str, list[str]] = {}
    for pid, (p_ru, nk) in active_by_pid.items():
        if nk in touched_nkeys:
            by_nkey.setdefault(nk, []).append(f"'{p_ru}' (id={pid})")
    for p_ru, nk in new_active:
        if nk in touched_nkeys:
            by_nkey.setdefault(nk, []).append(f"'{p_ru}' (new)")

    return [
        f"Duplicate active product key '{nk}': " + ", ".join(entries)
        for nk, entries in sorted(by_nkey.items())
        if len(entries) > 1
    ]


def build_dim_product_save_sqls(modified_rows: list[Any]) -> list[str]:
    """Build batched Databricks SQL statements (1 MERGE for existing, 1 INSERT for new)."""
    existing_tuples: list[str] = []
    new_tuples: list[str] = []
    seen_new_nkeys: set[str] = set()

    for raw_row in modified_rows:
        row = _row_to_dict(raw_row)
        p_ru = clean_text(row.get("product_ru"))
        if not p_ru:
            continue

        pid = _to_int(row.get("product_id"), 0)
        parent_id = _to_int(row.get("parent_product_id"), 0)
        p_en = clean_text(row.get("parent_product_en"), "")
        cat = clean_text(row.get("category"), "Other")
        subcat = clean_text(row.get("subcategory"), "")
        var = clean_text(row.get("variant"), "Standard")
        is_mod = _to_bool(row.get("is_modifier"), False)
        is_act = _to_bool(row.get("is_active"), True)
        price = _to_float(row.get("base_price"), 0.0)

        if pid > 0:
            existing_tuples.append(
                f"(CAST({pid} AS INT), CAST('{sql_str(p_ru)}' AS STRING), CAST({parent_id} AS INT), "
                f"CAST('{sql_str(p_en)}' AS STRING), CAST('{sql_str(cat)}' AS STRING), "
                f"CAST('{sql_str(subcat)}' AS STRING), CAST('{sql_str(var)}' AS STRING), "
                f"CAST({str(is_mod).upper()} AS BOOLEAN), CAST({str(is_act).upper()} AS BOOLEAN), "
                f"CAST({price} AS DOUBLE))"
            )
        else:
            nk = normalize_pos_key_py(p_ru)
            if is_act and nk in seen_new_nkeys:
                continue
            if is_act and nk:
                seen_new_nkeys.add(nk)
            new_tuples.append(
                f"(CAST('{sql_str(p_ru)}' AS STRING), CAST({parent_id} AS INT), "
                f"CAST('{sql_str(p_en)}' AS STRING), CAST('{sql_str(cat)}' AS STRING), "
                f"CAST('{sql_str(subcat)}' AS STRING), CAST('{sql_str(var)}' AS STRING), "
                f"CAST({str(is_mod).upper()} AS BOOLEAN), CAST({str(is_act).upper()} AS BOOLEAN), "
                f"CAST({price} AS DOUBLE))"
            )

    sqls: list[str] = []
    if existing_tuples:
        values_sql = ",\n                ".join(existing_tuples)
        sqls.append(f"""
            MERGE INTO workspace.gold.dim_product AS target
            USING (
                SELECT * FROM (
                    VALUES
                    {values_sql}
                ) AS v(product_id, product_ru, parent_product_id, parent_product_en, category, subcategory, variant, is_modifier, is_active, base_price)
            ) AS source
            ON target.product_id = source.product_id
            WHEN MATCHED THEN UPDATE SET
                product_ru = source.product_ru,
                parent_product_id = CASE WHEN source.parent_product_id > 0 THEN source.parent_product_id ELSE target.parent_product_id END,
                parent_product_en = source.parent_product_en,
                category = source.category,
                subcategory = source.subcategory,
                variant = source.variant,
                is_modifier = source.is_modifier,
                is_active = source.is_active,
                base_price = source.base_price,
                updated_at = current_timestamp()
        """.strip())

    if new_tuples:
        values_sql = ",\n                ".join(new_tuples)
        dim_nkey = normalize_pos_key_sql("product_ru")
        src_nkey = normalize_pos_key_sql("v.product_ru")
        sqls.append(f"""
            INSERT INTO workspace.gold.dim_product (
                product_id, parent_product_id, product_ru, parent_product_en, parent_product_ru,
                variant, category, subcategory, is_modifier, is_active, base_price, cost, updated_at
            )
            SELECT
                (SELECT COALESCE(MAX(product_id), 0) FROM workspace.gold.dim_product)
                + ROW_NUMBER() OVER (ORDER BY v.product_ru) AS product_id,
                CASE
                    WHEN v.parent_product_id > 0 THEN v.parent_product_id
                    ELSE (SELECT COALESCE(MAX(parent_product_id), 0) FROM workspace.gold.dim_product)
                         + ROW_NUMBER() OVER (ORDER BY v.product_ru)
                END AS parent_product_id,
                v.product_ru,
                v.parent_product_en,
                v.product_ru AS parent_product_ru,
                v.variant,
                v.category,
                v.subcategory,
                v.is_modifier,
                v.is_active,
                v.base_price,
                CAST(0.0 AS FLOAT) AS cost,
                current_timestamp() AS updated_at
            FROM (
                VALUES
                {values_sql}
            ) AS v(product_ru, parent_product_id, parent_product_en, category, subcategory, variant, is_modifier, is_active, base_price)
            LEFT JOIN (
                SELECT DISTINCT {dim_nkey} AS nkey
                FROM workspace.gold.dim_product
                WHERE COALESCE(is_active, TRUE) = TRUE
                  AND product_ru IS NOT NULL
                  AND TRIM(product_ru) != ''
            ) existing
              ON existing.nkey = {src_nkey}
            WHERE existing.nkey IS NULL OR NOT v.is_active
        """.strip())

    return sqls


def build_recalculate_parent_ids_sqls() -> list[str]:
    """
    Build the 3 Spark SQL statements to unify parent_product_id and propagate
    product_id + parent_product_id safely to fact_recipe_ingredients.
    """
    dim_nkey = normalize_pos_key_sql("product_ru")
    recipe_nkey = normalize_pos_key_sql("target.recipe_product_name")

    unify_sql = """
        MERGE INTO workspace.gold.dim_product AS target
        USING (
            WITH canonical_parents AS (
                SELECT
                    TRIM(LOWER(parent_product_en)) AS clean_parent_en,
                    MIN(parent_product_id) AS canonical_id
                FROM workspace.gold.dim_product
                WHERE parent_product_en IS NOT NULL
                  AND TRIM(parent_product_en) != ''
                  AND parent_product_id IS NOT NULL
                  AND parent_product_id > 0
                GROUP BY 1
            )
            SELECT
                p.product_id,
                c.canonical_id
            FROM workspace.gold.dim_product p
            JOIN canonical_parents c
              ON TRIM(LOWER(p.parent_product_en)) = c.clean_parent_en
            WHERE p.parent_product_id IS NULL
               OR p.parent_product_id != c.canonical_id
        ) AS source
        ON target.product_id = source.product_id
        WHEN MATCHED THEN UPDATE SET
            target.parent_product_id = source.canonical_id,
            target.updated_at = current_timestamp()
    """.strip()

    assign_sql = """
        MERGE INTO workspace.gold.dim_product AS target
        USING (
            SELECT
                product_id,
                (SELECT COALESCE(MAX(parent_product_id), 0) FROM workspace.gold.dim_product)
                + DENSE_RANK() OVER (
                    ORDER BY COALESCE(NULLIF(TRIM(LOWER(parent_product_en)), ''), LOWER(TRIM(product_ru)))
                ) AS assigned_id
            FROM workspace.gold.dim_product
            WHERE parent_product_id IS NULL OR parent_product_id <= 0
        ) AS source
        ON target.product_id = source.product_id
        WHEN MATCHED THEN UPDATE SET
            target.parent_product_id = source.assigned_id,
            target.updated_at = current_timestamp()
    """.strip()

    sync_recipes_sql = f"""
        MERGE INTO workspace.inventory_tabular.fact_recipe_ingredients AS target
        USING (
            SELECT product_id, parent_product_id, nkey
            FROM (
                SELECT
                    product_id,
                    parent_product_id,
                    {dim_nkey} AS nkey,
                    ROW_NUMBER() OVER (
                        PARTITION BY {dim_nkey}
                        ORDER BY COALESCE(is_active, TRUE) DESC, product_id DESC
                    ) AS rn
                FROM workspace.gold.dim_product
                WHERE product_ru IS NOT NULL
                  AND TRIM(product_ru) != ''
                  AND parent_product_id IS NOT NULL
                  AND parent_product_id > 0
            ) ranked
            WHERE rn = 1
        ) AS source
        ON {recipe_nkey} = source.nkey
        WHEN MATCHED AND (
            target.product_id IS NULL
            OR target.product_id != source.product_id
            OR target.parent_product_id IS NULL
            OR target.parent_product_id != source.parent_product_id
        ) THEN UPDATE SET
            target.product_id = source.product_id,
            target.parent_product_id = source.parent_product_id
    """.strip()

    return [unify_sql, assign_sql, sync_recipes_sql]


def build_dim_ingredients_merge_sql(rows: list[Any]) -> str | None:
    """Build a single batched Databricks MERGE for modified/new dim_ingredients rows."""
    tuples: list[str] = []
    for raw_row in rows:
        row = _row_to_dict(raw_row)
        i_id = _to_int(row.get("ingredient_id"), 0)
        i_name = clean_text(row.get("ingredient_name"))
        if i_id <= 0 or not i_name:
            continue
        i_unit = clean_text(row.get("unit"), "шт")
        i_ptype = clean_text(row.get("product_type"), "ingredient")
        i_sname = clean_text(row.get("supplier_name"), "")
        i_wh = _to_bool(row.get("is_warehouse_only"), False)
        i_hid = _to_bool(row.get("is_hidden"), False)
        i_cost = _to_float(row.get("cost_per_unit"), 0.0)
        i_class = clean_text(row.get("item_class"), "")
        i_class_sql = f"CAST('{sql_str(i_class)}' AS STRING)" if i_class else "CAST(NULL AS STRING)"

        tuples.append(
            f"(CAST({i_id} AS INT), CAST('{sql_str(i_name)}' AS STRING), "
            f"CAST('{sql_str(i_unit)}' AS STRING), CAST('{sql_str(i_ptype)}' AS STRING), "
            f"CAST('{sql_str(i_sname)}' AS STRING), CAST({str(i_wh).upper()} AS BOOLEAN), "
            f"CAST({str(i_hid).upper()} AS BOOLEAN), CAST({i_cost} AS DOUBLE), {i_class_sql})"
        )

    if not tuples:
        return None

    values_sql = ",\n                ".join(tuples)
    return f"""
        MERGE INTO workspace.inventory_tabular.dim_ingredients AS target
        USING (
            SELECT * FROM (
                VALUES
                {values_sql}
            ) AS v(ingredient_id, ingredient_name, unit, product_type, supplier_name, is_warehouse_only, is_hidden, cost_per_unit, item_class)
        ) AS source
        ON target.ingredient_id = source.ingredient_id
        WHEN MATCHED THEN UPDATE SET
            ingredient_name = source.ingredient_name,
            unit = source.unit,
            product_type = source.product_type,
            supplier_name = source.supplier_name,
            is_warehouse_only = source.is_warehouse_only,
            is_hidden = source.is_hidden,
            cost_per_unit = source.cost_per_unit,
            item_class = COALESCE(source.item_class, target.item_class)
        WHEN NOT MATCHED THEN INSERT (
            ingredient_id, ingredient_name, unit, product_type, supplier_id, supplier_name,
            is_warehouse_only, is_hidden, cost_per_unit, item_class
        ) VALUES (
            source.ingredient_id, source.ingredient_name, source.unit, source.product_type, NULL, source.supplier_name,
            source.is_warehouse_only, source.is_hidden, source.cost_per_unit, source.item_class
        )
    """.strip()


def build_d1_ingredient_upserts(rows: list[Any], chunk_size: int = 8) -> list[tuple[str, list[Any]]]:
    """
    Build chunked parameterized D1 upserts for BOTH legacy `ingredients` (so nightly
    sync_d1_to_databricks_tabular.py does not overwrite edits) and `dim_ingredients`
    (executed second so triggers do not wipe cost_per_unit or last_purchase_* columns).
    """
    cleaned: list[dict[str, Any]] = []
    for raw_row in rows:
        row = _row_to_dict(raw_row)
        i_id = _to_int(row.get("ingredient_id"), 0)
        i_name = clean_text(row.get("ingredient_name"))
        if i_id <= 0 or not i_name:
            continue

        supp_id_raw = row.get("supplier_id")
        supp_id = _to_int(supp_id_raw, 0)
        supp_id_param = supp_id if supp_id > 0 else None

        lpc_raw = row.get("last_purchase_cost")
        try:
            lpc_param = None if (lpc_raw is None or pd.isna(lpc_raw) or str(lpc_raw).strip() == "") else float(lpc_raw)
        except Exception:
            lpc_param = None

        lpd_str = clean_text(row.get("last_purchase_date"), "")
        lpd_param = lpd_str if lpd_str else None

        cleaned.append({
            "ingredient_id": i_id,
            "ingredient_name": i_name,
            "unit": clean_text(row.get("unit"), "шт"),
            "product_type": clean_text(row.get("product_type"), "ingredient"),
            "supplier_id": supp_id_param,
            "supplier_name": clean_text(row.get("supplier_name"), ""),
            "is_warehouse_only": 1 if _to_bool(row.get("is_warehouse_only"), False) else 0,
            "is_hidden": 1 if _to_bool(row.get("is_hidden"), False) else 0,
            "cost_per_unit": _to_float(row.get("cost_per_unit"), 0.0),
            "last_purchase_cost": lpc_param,
            "last_purchase_date": lpd_param,
        })

    if not cleaned:
        return []

    statements: list[tuple[str, list[Any]]] = []
    step = max(1, min(int(chunk_size), 8))
    for i in range(0, len(cleaned), step):
        chunk = cleaned[i : i + step]

        # 1. Legacy `ingredients` first (fires trg_ingredients_insert/update)
        leg_placeholders = ", ".join(["(?, ?, ?, ?, ?, ?, ?)"] * len(chunk))
        leg_params: list[Any] = []
        for r in chunk:
            leg_params.extend([
                r["ingredient_id"],
                r["ingredient_name"],
                r["unit"],
                r["product_type"],
                r["supplier_id"],
                r["is_hidden"],
                r["is_warehouse_only"],
            ])
        leg_sql = (
            "INSERT INTO ingredients (id, name, unit, productType, supplierId, hidden, warehouseOnly) "
            f"VALUES {leg_placeholders} "
            "ON CONFLICT(id) DO UPDATE SET "
            "name = excluded.name, "
            "unit = excluded.unit, "
            "productType = excluded.productType, "
            "supplierId = COALESCE(excluded.supplierId, ingredients.supplierId), "
            "hidden = excluded.hidden, "
            "warehouseOnly = excluded.warehouseOnly"
        )
        statements.append((leg_sql, leg_params))

        # 2. Tabular `dim_ingredients` second (restores cost_per_unit & supplier_name, preserves last_purchase_*)
        dim_placeholders = ", ".join(["(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"] * len(chunk))
        dim_params: list[Any] = []
        for r in chunk:
            dim_params.extend([
                r["ingredient_id"],
                r["ingredient_name"],
                r["unit"],
                r["product_type"],
                r["supplier_id"],
                r["supplier_name"],
                r["is_warehouse_only"],
                r["is_hidden"],
                r["cost_per_unit"],
                r["last_purchase_cost"],
                r["last_purchase_date"],
            ])
        dim_sql = (
            "INSERT INTO dim_ingredients ("
            "ingredient_id, ingredient_name, unit, product_type, supplier_id, supplier_name, "
            "is_warehouse_only, is_hidden, cost_per_unit, last_purchase_cost, last_purchase_date"
            f") VALUES {dim_placeholders} "
            "ON CONFLICT(ingredient_id) DO UPDATE SET "
            "ingredient_name = excluded.ingredient_name, "
            "unit = excluded.unit, "
            "product_type = excluded.product_type, "
            "supplier_id = COALESCE(excluded.supplier_id, dim_ingredients.supplier_id), "
            "supplier_name = excluded.supplier_name, "
            "is_warehouse_only = excluded.is_warehouse_only, "
            "is_hidden = excluded.is_hidden, "
            "cost_per_unit = excluded.cost_per_unit, "
            "last_purchase_cost = COALESCE(excluded.last_purchase_cost, dim_ingredients.last_purchase_cost), "
            "last_purchase_date = COALESCE(excluded.last_purchase_date, dim_ingredients.last_purchase_date)"
        )
        statements.append((dim_sql, dim_params))

    return statements
