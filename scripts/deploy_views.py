# -*- coding: utf-8 -*-
"""Deploy all Lakehouse SQL views in strict topological order.

Reads DATABRICKS_TOKEN / DATABRICKS_SQL_WAREHOUSE_ID from environment (CI)
or falls back to .streamlit/secrets.toml (local runs).
"""
import json, os, sys, time, urllib.request
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
SQL_DIR = ROOT / "scripts" / "lakehouse_sql"
DATABRICKS_HOST = os.environ.get("DATABRICKS_HOST", "https://dbc-d5bd17fc-eaf4.cloud.databricks.com").rstrip("/")
URL = f"{DATABRICKS_HOST}/api/2.0/sql/statements"

# Topological order: 2 Layer 1 primitives -> 3 Layer 2 app views -> 1 costing view (6 total)
DEPLOY_ORDER = [
    "view_pos_sales_resolved.sql",
    "view_inventory_movements.sql",
    "view_inventory_summary.sql",
    "view_ledger_daily.sql",
    "view_inventory_dq.sql",
    "view_ingredient_wac_30d.sql",
]


def load_creds():
    token = os.environ.get("DATABRICKS_TOKEN", "").strip()
    wh = os.environ.get("DATABRICKS_SQL_WAREHOUSE_ID", "").strip()
    if token and wh:
        return token, wh
    secrets = ROOT / ".streamlit" / "secrets.toml"
    if secrets.exists():
        for line in secrets.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if not token and line.startswith("token ="):
                token = line.split("=", 1)[1].strip().strip('"').strip("'")
            elif not wh and line.startswith("warehouse_id ="):
                wh = line.split("=", 1)[1].strip().strip('"').strip("'")
    if not token or not wh:
        raise RuntimeError("Missing DATABRICKS_TOKEN or DATABRICKS_SQL_WAREHOUSE_ID")
    return token, wh


def run_sql(token, wh, statement):
    body = json.dumps({"statement": statement, "warehouse_id": wh, "wait_timeout": "50s"}).encode()
    req = urllib.request.Request(
        URL, data=body, method="POST",
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
    )
    r = json.loads(urllib.request.urlopen(req, timeout=120).read())
    while r.get("status", {}).get("state") in ("PENDING", "RUNNING"):
        time.sleep(2)
        r = json.loads(urllib.request.urlopen(urllib.request.Request(
            f"{URL}/{r['statement_id']}", headers={"Authorization": f"Bearer {token}"}
        ), timeout=30).read())
    if r.get("status", {}).get("state") != "SUCCEEDED":
        raise RuntimeError(str(r.get("status", {}).get("error")))
    return r


def main():
    token, wh = load_creds()
    only = set(sys.argv[1:])
    deployed = 0
    for fname in DEPLOY_ORDER:
        if only and fname not in only:
            continue
        path = SQL_DIR / fname
        if not path.exists():
            raise FileNotFoundError(f"Missing SQL file: {path}")
        stmt = path.read_text(encoding="utf-8").strip()
        t0 = time.time()
        run_sql(token, wh, stmt)
        print(f"OK  {fname:<42} ({time.time() - t0:.1f}s)")
        deployed += 1
    print(f"\nDeployed {deployed} view(s) cleanly.")


if __name__ == "__main__":
    main()
