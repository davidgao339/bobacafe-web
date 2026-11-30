"""Unit checks for apps/menu-manager/mdm_logic.py."""

import pandas as pd

from mdm_logic import (
    clean_text,
    sql_str,
    normalize_pos_key_py,
    normalize_pos_key_sql,
    compute_row_diffs,
    build_unmapped_query,
    build_import_unmapped_sql,
    build_dim_product_save_sqls,
    build_recalculate_parent_ids_sqls,
    build_dim_ingredients_merge_sql,
    build_d1_ingredient_upserts,
)


def test_clean_text_and_sql_str():
    assert clean_text("  M&M's  ") == "M&M's"
    assert clean_text(None, "def") == "def"
    assert clean_text(float("nan"), "def") == "def"
    assert clean_text("None", "def") == "def"
    assert clean_text("nan", "") == ""
    assert sql_str("  M&M's \\ top  ") == "M&M''s \\\\ top"
    assert sql_str(None, "Other") == "Other"


def test_normalize_pos_key():
    assert normalize_pos_key_py("  Айс-матча   Ёжик ") == "айс матча ежик"
    sql_expr = normalize_pos_key_sql("t.product")
    assert sql_expr == "lower(replace(replace(trim(regexp_replace(t.product, '\\\\s+', ' ')), '-', ' '), 'ё', 'е'))"


def test_compute_row_diffs():
    orig = pd.DataFrame(
        [
            {"product_id": 1, "product_ru": "Чай", "base_price": 200.0, "is_active": True},
            {"product_id": 2, "product_ru": "Кофе", "base_price": 150.0, "is_active": False},
            {"product_id": 3, "product_ru": "Моти", "base_price": 180.0, "is_active": True},
        ],
        index=[0, 1, 2],
    )
    edited = pd.DataFrame(
        [
            {"product_id": 1, "product_ru": "Чай Новый", "base_price": 200.0, "is_active": True},
            {"product_id": 2, "product_ru": "Кофе", "base_price": float("nan"), "is_active": True},
            # row index 2 deleted
            {"product_id": 0, "product_ru": "Новый десерт", "base_price": 250.0, "is_active": True},
            {"product_id": 0, "product_ru": "   ", "base_price": 10.0, "is_active": True},  # blank skipped
        ],
        index=[0, 1, 99, 100],
    )
    mods, deleted_count = compute_row_diffs(
        orig,
        edited,
        ["product_ru", "base_price", "is_active"],
        required_text_col="product_ru",
    )
    assert deleted_count == 1
    assert [r["product_ru"] for r in mods] == ["Чай Новый", "Кофе", "Новый десерт"]


def test_build_unmapped_query():
    q30 = build_unmapped_query(30)
    assert "WHERE d.nkey IS NULL" in q30
    assert "Uncategorized" not in q30
    assert "t.product IS NOT NULL" in q30
    assert "TRIM(t.product) != ''" in q30
    assert "DATE_SUB(CURRENT_DATE(), 30)" in q30

    q_all = build_unmapped_query(None)
    assert "DATE_SUB" not in q_all
    assert "WHERE d.nkey IS NULL" in q_all


def test_build_import_unmapped_sql():
    assert build_import_unmapped_sql([{"pos_product_name": "   ", "is_modifier": False}]) is None
    sql = build_import_unmapped_sql([
        {"pos_product_name": "  Айс-латте  ", "is_modifier": False},
        {"pos_product_name": "Айс латте", "is_modifier": True},  # duplicate by nkey
        {"pos_product_name": "M&M's Топпинг", "is_modifier": True},
    ])
    assert sql is not None
    assert "WHERE existing.nkey IS NULL" in sql
    assert "'Айс-латте'" in sql
    assert "'M&M''s Топпинг'" in sql
    assert sql.count("CAST('Айс-латте'") == 1


def test_build_dim_product_save_sqls():
    sqls = build_dim_product_save_sqls([
        {
            "product_id": 10,
            "product_ru": "Матча'Латте",
            "parent_product_id": 5,
            "parent_product_en": "Matcha Latte",
            "category": "Drink",
            "subcategory": "",
            "variant": "Standard",
            "is_modifier": False,
            "is_active": True,
            "base_price": 320.0,
        },
        {
            "product_id": 0,
            "product_ru": "Новый чай",
            "parent_product_id": 0,
            "parent_product_en": "New Tea",
            "category": "Drink",
            "subcategory": None,
            "variant": "Standard",
            "is_modifier": False,
            "is_active": True,
            "base_price": 290.0,
        },
    ])
    assert len(sqls) == 2
    assert "MERGE INTO workspace.gold.dim_product AS target" in sqls[0]
    assert "ON target.product_id = source.product_id" in sqls[0]
    assert "'Матча''Латте'" in sqls[0]
    assert "INSERT INTO workspace.gold.dim_product" in sqls[1]
    assert "'Новый чай'" in sqls[1]


def test_build_recalculate_parent_ids_sqls():
    sqls = build_recalculate_parent_ids_sqls()
    assert len(sqls) == 3
    assert "ON target.product_id = source.product_id" in sqls[0]
    assert "NULLIF(TRIM(LOWER(parent_product_en)), '')" in sqls[1]
    assert "ON target.product_id = source.product_id" in sqls[1]
    assert "ROW_NUMBER() OVER" in sqls[2]
    assert "target.product_id = source.product_id" in sqls[2]
    assert "target.parent_product_id = source.parent_product_id" in sqls[2]


def test_ingredients_databricks_and_d1_upserts():
    rows = [
        {
            "ingredient_id": i,
            "ingredient_name": "M&M's" if i == 1 else f"Ing {i}",
            "unit": "гр",
            "product_type": "topping",
            "supplier_id": 7 if i == 1 else None,
            "supplier_name": "Киданова",
            "is_warehouse_only": False,
            "is_hidden": False,
            "cost_per_unit": 12.5,
            "last_purchase_cost": 11.0 if i == 1 else None,
            "last_purchase_date": "2026-11-29" if i == 1 else None,
        }
        for i in range(1, 11)  # 10 rows -> 2 chunks (8 + 2)
    ]

    merge_sql = build_dim_ingredients_merge_sql(rows)
    assert merge_sql is not None
    assert "MERGE INTO workspace.inventory_tabular.dim_ingredients AS target" in merge_sql
    assert "'M&M''s'" in merge_sql

    stmts = build_d1_ingredient_upserts(rows, chunk_size=8)
    assert len(stmts) == 4  # 2 chunks * (ingredients + dim_ingredients)
    assert stmts[0][0].startswith("INSERT INTO ingredients ")
    assert stmts[1][0].startswith("INSERT INTO dim_ingredients ")
    assert "INSERT OR REPLACE" not in stmts[1][0]
    assert "ON CONFLICT(ingredient_id) DO UPDATE SET" in stmts[1][0]
    assert "COALESCE(excluded.last_purchase_cost, dim_ingredients.last_purchase_cost)" in stmts[1][0]
    # Raw apostrophe in D1 bound params, never double-escaped
    assert "M&M's" in stmts[0][1]
    assert "M&M''s" not in stmts[0][1]
    assert "M&M's" in stmts[1][1]
    for _sql, params in stmts:
        assert len(params) <= 100


if __name__ == "__main__":
    test_clean_text_and_sql_str()
    test_normalize_pos_key()
    test_compute_row_diffs()
    test_build_unmapped_query()
    test_build_import_unmapped_sql()
    test_build_dim_product_save_sqls()
    test_build_recalculate_parent_ids_sqls()
    test_ingredients_databricks_and_d1_upserts()
    print("ALL TESTS PASSED")
