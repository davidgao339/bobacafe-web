# -*- coding: utf-8 -*-
"""
Two-Echelon Model — Phase 2: Enforce by view
  1. view_current_inventory gains item_class + product_id (append-only, additive;
     existing named-column consumers unaffected)
  2. view_store_stock: non-WHS rows, classes finished/intermediate/store_only/dual_use
  3. view_whs_stock:   WHS rows only (what the warehouse physically holds)

Idempotent: CREATE OR REPLACE VIEW can be re-run any time.
Ledger: scratch/two_echelon_phase2_ledger.json
"""

import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')
ROOT_DIR = Path(__file__).resolve().parent.parent
SECRETS_FILE = ROOT_DIR / ".streamlit" / "secrets.toml"

def load_credentials():
    import os
    token = os.environ.get("DATABRICKS_TOKEN")
    warehouse_id = os.environ.get("DATABRICKS_SQL_WAREHOUSE_ID")
    if not token or not warehouse_id:
        if SECRETS_FILE.exists():
            for line in SECRETS_FILE.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if line.startswith("token ="):
                    token = token or line.split("=", 1)[1].strip().strip('"').strip("'")
                elif line.startswith("warehouse_id ="):
                    warehouse_id = warehouse_id or line.split("=", 1)[1].strip().strip('"').strip("'")
    return token, warehouse_id

import os
DATABRICKS_URL = 'https://dbc-d5bd17fc-eaf4.cloud.databricks.com'
DATABRICKS_TOKEN, DATABRICKS_WAREHOUSE_ID = load_credentials()
LEDGER = ROOT_DIR / 'scratch' / 'two_echelon_phase2_ledger.json'

def run_databricks_sql(sql, retries=3):
    url = f"{DATABRICKS_URL}/api/2.0/sql/statements"
    payload = json.dumps({
        "statement": sql, "warehouse_id": DATABRICKS_WAREHOUSE_ID,
        "wait_timeout": "50s", "on_wait_timeout": "CONTINUE"
    }).encode("utf-8")
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {DATABRICKS_TOKEN}"}
    for attempt in range(retries):
        try:
            req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=60) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            stmt_id = data.get("statement_id")
            state = data.get("status", {}).get("state")
            while state in ("PENDING", "RUNNING"):
                time.sleep(1.5)
                with urllib.request.urlopen(urllib.request.Request(
                        f"{url}/{stmt_id}", headers=headers), timeout=30) as poll_resp:
                    data = json.loads(poll_resp.read().decode("utf-8"))
                    state = data.get("status", {}).get("state")
            if state != "SUCCEEDED":
                err = data.get("status", {}).get("error", {})
                raise RuntimeError(f"Databricks SQL failed ({state}): {str(err.get('message', data))[:500]}")
            columns = [c["name"] for c in data.get("manifest", {}).get("schema", {}).get("columns", [])]
            rows = data.get("result", {}).get("data_array", [])
            return [dict(zip(columns, r)) for r in rows]
        except urllib.error.HTTPError as http_err:
            body = http_err.read().decode("utf-8", errors="replace")
            print(f"  [ERROR] HTTP {http_err.code} attempt {attempt+1}/{retries}: {body[:300]}")
            if attempt == retries - 1:
                raise
            time.sleep(2)

# Load canonical view_current_inventory DDL from scripts/lakehouse_sql/ so
# re-running this migration script never reverts to an older inline definition.
VIEW_CURRENT_INVENTORY = (
    Path(__file__).resolve().parents[1] / "lakehouse_sql" / "view_current_inventory.sql"
).read_text(encoding="utf-8").strip().rstrip(";")

VIEW_STORE_STOCK = """
CREATE OR REPLACE VIEW inventory_tabular.view_store_stock (
  store_id, store_code, store_name,
  ingredient_id, ingredient_name, unit, is_hidden,
  item_class, product_id,
  last_audit_id, last_audit_date, audit_quantity,
  net_movement_since_audit, pos_consumption_since_audit, po_receipts_since_audit,
  current_on_hand, current_on_hand_as_of_date
)
AS SELECT
  v.store_id, v.store_code, v.store_name,
  v.ingredient_id, v.ingredient_name, v.unit, v.is_hidden,
  v.item_class, v.product_id,
  v.last_audit_id, v.last_audit_date, v.audit_quantity,
  v.net_movement_since_audit, v.pos_consumption_since_audit, v.po_receipts_since_audit,
  v.current_on_hand, v.current_on_hand_as_of_date
FROM workspace.inventory_tabular.view_current_inventory v
WHERE v.store_code != 'WHS'
  AND v.item_class IN ('finished', 'intermediate', 'store_only', 'dual_use')
"""

VIEW_WHS_STOCK = """
CREATE OR REPLACE VIEW inventory_tabular.view_whs_stock (
  ingredient_id, ingredient_name, unit, is_hidden,
  item_class, product_id,
  last_audit_id, last_audit_date, audit_quantity,
  net_movement_since_audit, pos_consumption_since_audit, po_receipts_since_audit,
  current_on_hand, current_on_hand_as_of_date
)
AS SELECT
  v.ingredient_id, v.ingredient_name, v.unit, v.is_hidden,
  v.item_class, v.product_id,
  v.last_audit_id, v.last_audit_date, v.audit_quantity,
  v.net_movement_since_audit, v.pos_consumption_since_audit, v.po_receipts_since_audit,
  v.current_on_hand, v.current_on_hand_as_of_date
FROM workspace.inventory_tabular.view_current_inventory v
WHERE v.store_code = 'WHS'
  AND v.item_class IN ('whs_only', 'dual_use', 'intermediate', 'finished')
"""

def main():
    print("=" * 70)
    print("TWO-ECHELON PHASE 2: ENFORCE BY VIEW")
    print("=" * 70)

    # 1. view_current_inventory — additive extension
    run_databricks_sql(VIEW_CURRENT_INVENTORY)
    print("view_current_inventory recreated (added item_class, product_id)")

    # 2. Echelon views
    run_databricks_sql(VIEW_STORE_STOCK)
    print("view_store_stock created")
    run_databricks_sql(VIEW_WHS_STOCK)
    print("view_whs_stock created")

    # 3. Verification
    out = {}
    # class coverage in the base view
    counts = run_databricks_sql("""
        SELECT item_class, COUNT(*) AS rows FROM workspace.inventory_tabular.view_current_inventory
        GROUP BY item_class ORDER BY item_class""")
    print("\nview_current_inventory rows by class:", json.dumps([(r["item_class"], int(r["rows"])) for r in counts]))
    out["class_counts"] = counts

    # store view must never return anything WHS-flavored
    leak = run_databricks_sql("""
        SELECT ingredient_name, item_class FROM workspace.inventory_tabular.view_store_stock
        WHERE item_class NOT IN ('finished','intermediate','store_only','dual_use')""")
    print(f"store-view class leak: {len(leak)} rows")
    out["store_view_leak"] = leak

    flour = run_databricks_sql("""
        SELECT ingredient_name FROM workspace.inventory_tabular.view_store_stock
        WHERE ingredient_name LIKE '%Мука%' OR ingredient_name LIKE '%крахмал%'""")
    print(f"store-view raw-material leak (мука/крахмал): {len(flour)} rows")
    out["store_view_flour"] = flour

    # tapioca must appear in BOTH views (the dual-zone item)
    tapioca = run_databricks_sql("""
        SELECT 'store' AS zone, COUNT(*) AS rows FROM workspace.inventory_tabular.view_store_stock WHERE ingredient_name = 'Тапиока в шариках'
        UNION ALL
        SELECT 'whs', COUNT(*) FROM workspace.inventory_tabular.view_whs_stock WHERE ingredient_name = 'Тапиока в шариках'""")
    print("tapioca presence:", json.dumps([(r["zone"], int(r["rows"])) for r in tapioca]))
    out["tapioca"] = tapioca

    store_counts = run_databricks_sql("""
        SELECT item_class, COUNT(*) AS rows FROM workspace.inventory_tabular.view_store_stock
        GROUP BY item_class ORDER BY item_class""")
    print("view_store_stock rows by class:", json.dumps([(r["item_class"], int(r["rows"])) for r in store_counts]))
    out["store_counts"] = store_counts

    whs_counts = run_databricks_sql("""
        SELECT item_class, COUNT(*) AS rows FROM workspace.inventory_tabular.view_whs_stock
        GROUP BY item_class ORDER BY item_class""")
    print("view_whs_stock rows by class:", json.dumps([(r["item_class"], int(r["rows"])) for r in whs_counts]))
    out["whs_counts"] = whs_counts

    Path(LEDGER).write_text(json.dumps(out, ensure_ascii=False, indent=1, default=str), encoding="utf-8")
    print(f"\nledger -> {LEDGER}")

if __name__ == "__main__":
    main()
