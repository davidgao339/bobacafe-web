# -*- coding: utf-8 -*-
"""Independent Raw-Table PO & Inventory Oracle Verifier.

Computes on-hand balances and 14-day consumption directly from raw Lakehouse
base tables (ZERO view_* queries in the oracle path) and diffs them against
live workspace.inventory_tabular.view_inventory_summary + view_ledger_daily.

Usage:
  python scripts/audit_po_oracle.py BON
  python scripts/audit_po_oracle.py RSQ
  python scripts/audit_po_oracle.py BON RSQ
"""
import json, os, re, sys, time, urllib.request
from collections import defaultdict
from datetime import date, datetime, timedelta
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")

ROOT = Path(__file__).resolve().parent.parent
HOST = os.environ.get("DATABRICKS_HOST", "https://dbc-d5bd17fc-eaf4.cloud.databricks.com").rstrip("/")
URL = f"{HOST}/api/2.0/sql/statements"

STORE_POS_MAP = {
    "RSQ": (1, "НОВО КП"),
    "GPK": (2, "ГРИН ПАРК"),
    "BON": (3, "БОН ПАССАЖ"),
    "CHM": (4, "ЧЕРНОМОРСКИЙ"),
    "GAL": (6, "ГАЛЕРЕЯ"),
    "WHS": (99, "Warehouse"),
}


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


def query(token, wh, stmt, forbid_views=False):
    if forbid_views and re.search(r"\bview_[a-zA-Z0-9_]*", stmt, re.I):
        raise ValueError(f"Oracle query must not touch views: {stmt[:120]}")
    body = json.dumps({"statement": stmt, "warehouse_id": wh, "wait_timeout": "50s"}).encode()
    req = urllib.request.Request(
        URL, data=body, method="POST",
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
    )
    r = json.loads(urllib.request.urlopen(req, timeout=120).read())
    sid = r["statement_id"]
    while r.get("status", {}).get("state") in ("PENDING", "RUNNING"):
        time.sleep(1.5)
        r = json.loads(urllib.request.urlopen(urllib.request.Request(
            f"{URL}/{sid}", headers={"Authorization": f"Bearer {token}"}
        ), timeout=30).read())
    if r.get("status", {}).get("state") != "SUCCEEDED":
        raise RuntimeError(str(r.get("status", {}).get("error")))
    cols = [c["name"] for c in (r.get("manifest", {}).get("schema", {}).get("columns") or [])]
    rows = list((r.get("result") or {}).get("data_array") or [])
    nxt = (r.get("result") or {}).get("next_chunk_index")
    while nxt is not None:
        cr = json.loads(urllib.request.urlopen(urllib.request.Request(
            f"{URL}/{sid}/result/chunks/{nxt}", headers={"Authorization": f"Bearer {token}"}
        ), timeout=60).read())
        rows.extend(cr.get("data_array") or [])
        nxt = cr.get("next_chunk_index")
    return [dict(zip(cols, row)) for row in rows]


def nkey(s):
    if not s:
        return ""
    s = re.sub(r"\s+", " ", str(s).strip()).replace("-", " ").replace("ё", "е").replace("Ё", "е")
    return s.lower()


def to_msk_dt(ts_str, fallback_date, fallback_time="23:59:59", clamp_to_date=False):
    if ts_str:
        s = str(ts_str).strip()
        is_utc = s.endswith("Z")
        clean = s.rstrip("Z").replace("T", " ")[:19]
        try:
            dt = datetime.strptime(clean, "%Y-%m-%d %H:%M:%S")
            dt_msk = dt + timedelta(hours=3) if is_utc else dt
            if not clamp_to_date or not fallback_date or dt_msk.strftime("%Y-%m-%d") == str(fallback_date)[:10]:
                return dt_msk
        except ValueError:
            pass
    if fallback_date:
        return datetime.strptime(f"{str(fallback_date)[:10]} {fallback_time}", "%Y-%m-%d %H:%M:%S")
    return None


def verify_store(token, wh, code, dims):
    store_id, pos_name = STORE_POS_MAP[code]
    print(f"\n================ {code} ({pos_name}, store_id={store_id}) ================")

    # 1. Raw audits for store
    audits = query(token, wh, f"""
        SELECT c.ingredient_id, c.audit_id, c.audit_date, c.count_quantity, h.audit_timestamp
        FROM workspace.inventory_tabular.fact_audit_counts c
        JOIN workspace.inventory_tabular.fact_audit_headers h ON h.audit_id = c.audit_id
        WHERE c.store_id = {store_id} AND h.status = 'approved'
    """, forbid_views=True)
    latest = {}
    for r in audits:
        iid = int(float(r["ingredient_id"]))
        cut = to_msk_dt(r["audit_timestamp"], r["audit_date"], "23:59:59", clamp_to_date=True)
        key = (str(r["audit_date"]), cut, str(r["audit_id"]))
        if iid not in latest or key > latest[iid]["key"]:
            latest[iid] = {
                "key": key, "audit_id": r["audit_id"], "audit_date": str(r["audit_date"]),
                "cut_ts": cut, "count": float(r["count_quantity"]),
            }

    # 2. Raw POs & non-PO manual tx
    pos_raw = query(token, wh, f"""
        SELECT po.po_id, po.store_id, po.from_store_id, po.to_store_id, po.status,
               po.received_date, po.received_at, pol.ingredient_id, pol.ordered_quantity, pol.received_quantity
        FROM workspace.inventory_tabular.fact_purchase_orders po
        JOIN workspace.inventory_tabular.fact_purchase_order_lines pol ON pol.po_id = po.po_id
        WHERE po.status IN ('received', 'partially_received')
          AND pol.ingredient_id IS NOT NULL
          AND (po.store_id = {store_id} OR po.from_store_id = {store_id} OR po.to_store_id = {store_id})
    """, forbid_views=True)
    tx_raw = query(token, wh, f"""
        SELECT t.ingredient_id, t.transaction_date, t.transaction_timestamp, t.transaction_type, t.quantity
        FROM workspace.inventory_tabular.fact_inventory_transactions t
        LEFT JOIN workspace.inventory_tabular.fact_purchase_orders po ON po.po_id = t.po_id
        WHERE t.store_id = {store_id} AND po.po_id IS NULL AND t.ingredient_id IS NOT NULL
    """, forbid_views=True)

    # 3. Raw POS sales since oldest relevant audit (exact timestamps on audit dates,
    # daily aggregates on non-audit dates so the query stays tiny and runs in seconds).
    to_date = dims["max_bronze_date"]
    from_14d = (date.fromisoformat(to_date) - timedelta(days=14)).isoformat()
    audit_dates = sorted({v["audit_date"] for v in latest.values()} | {v["cut_ts"].strftime("%Y-%m-%d") for v in latest.values() if v["cut_ts"]})
    min_cut_date = min(audit_dates + [from_14d])
    if code == "WHS":
        sales_rows = []
    else:
        ad_sql = ",".join(f"DATE '{d}'" for d in audit_dates)
        sales_rows = query(token, wh, f"""
            SELECT CAST(datetime AS STRING) AS ts, CAST(date AS STRING) AS d, product,
                   CASE WHEN COALESCE(is_return, FALSE) THEN -ABS(qty) ELSE qty END AS qty
            FROM workspace.default.transactions
            WHERE store_name = '{pos_name}'
              AND CAST(date AS DATE) IN ({ad_sql})
              AND ((COALESCE(is_return, FALSE) AND qty != 0)
                OR (NOT COALESCE(is_return, FALSE) AND qty > 0))
            UNION ALL
            SELECT concat(CAST(date AS STRING), 'T12:00:00') AS ts, CAST(date AS STRING) AS d, product,
                   SUM(CASE WHEN COALESCE(is_return, FALSE) THEN -ABS(qty) ELSE qty END) AS qty
            FROM workspace.default.transactions
            WHERE store_name = '{pos_name}'
              AND CAST(date AS DATE) >= DATE '{min_cut_date}'
              AND CAST(date AS DATE) NOT IN ({ad_sql})
              AND ((COALESCE(is_return, FALSE) AND qty != 0)
                OR (NOT COALESCE(is_return, FALSE) AND qty > 0))
            GROUP BY CAST(date AS STRING), product
        """, forbid_views=True)

    # Map POS -> ingredients using exact Path A / B / B_PKG / C / D rules
    pos_by_ing = defaultdict(list)
    for r in sales_rows:
        dt = to_msk_dt(r["ts"], r["d"], "12:00:00")
        dstr = str(r["d"])[:10]
        q = float(r["qty"])
        pk = nkey(r["product"])
        pid = dims["alias_pid"].get(pk) or dims["dim_pid"].get(pk)
        matched_a = False
        if pid is not None and pid in dims["retail_pid"]:
            matched_a = True
            for iid, amt in dims["retail_pid"][pid].items():
                pos_by_ing[iid].append((dt, dstr, q * amt))
        if pid is not None and pid in dims["fin_pid"]:
            iid, pkg_id = dims["fin_pid"][pid]
            if not matched_a:
                pos_by_ing[iid].append((dt, dstr, q))
            if pkg_id is not None and (not matched_a or pkg_id not in dims["retail_pid"].get(pid, {})):
                pos_by_ing[pkg_id].append((dt, dstr, q))
        if not matched_a and (pid is None or pid not in dims["fin_pid"]):
            if pk in dims["retail_null_nkey"]:
                for iid, amt in dims["retail_null_nkey"][pk].items():
                    pos_by_ing[iid].append((dt, dstr, q * amt))
            elif pid is not None and pk in dims["retail_nonnull_nkey"]:
                for iid, amt in dims["retail_nonnull_nkey"][pk].items():
                    pos_by_ing[iid].append((dt, dstr, q * amt))

    mov_by_ing = defaultdict(list)
    for r in pos_raw:
        iid = int(float(r["ingredient_id"]))
        ts = to_msk_dt(r["received_at"], r["received_date"], "12:00:00")
        rec = float(r["received_quantity"]) if r["received_quantity"] is not None else None
        ordq = float(r["ordered_quantity"]) if r["ordered_quantity"] is not None else 0.0
        qty = (rec or 0.0) if r["status"] == "partially_received" else (rec if rec is not None else ordq)
        if qty <= 0:
            continue
        is_tr = r["from_store_id"] is not None and r["to_store_id"] is not None
        if is_tr:
            if int(float(r["to_store_id"])) == store_id:
                mov_by_ing[iid].append((ts, "transfer", qty, r["status"]))
            if int(float(r["from_store_id"])) == store_id:
                mov_by_ing[iid].append((ts, "transfer", -qty, r["status"]))
        elif int(float(r["store_id"])) == store_id:
            mov_by_ing[iid].append((ts, "po_receipt", qty, r["status"]))
    for r in tx_raw:
        iid = int(float(r["ingredient_id"]))
        ts = to_msk_dt(r["transaction_timestamp"], r["transaction_date"], "12:00:00")
        mov_by_ing[iid].append((ts, "tx", float(r["quantity"]), r["transaction_type"]))

    # 4. Pull live view_inventory_summary + latest ending_balance from view_ledger_daily
    live_sum = query(token, wh, f"""
        SELECT ingredient_id, ingredient_name, current_on_hand, consumed_14d, order_qty_raw,
               last_audit_id, last_audit_date, last_audit_count
        FROM workspace.inventory_tabular.view_inventory_summary
        WHERE store_id = {store_id}
    """)
    live_led = query(token, wh, f"""
        SELECT ingredient_id, ending_balance FROM (
          SELECT ingredient_id, ending_balance,
                 ROW_NUMBER() OVER (PARTITION BY ingredient_id ORDER BY date DESC) AS rn
          FROM workspace.inventory_tabular.view_ledger_daily
          WHERE store_code = '{code}'
        ) t WHERE rn = 1
    """)
    led_by_id = {int(float(r["ingredient_id"])): float(r["ending_balance"]) for r in live_led}

    oh_diffs, c14_diffs, led_diffs = [], [], []
    for r in live_sum:
        iid = int(float(r["ingredient_id"]))
        v_oh = float(r["current_on_hand"])
        v_c14 = float(r["consumed_14d"])
        if iid in latest:
            cut_ts = latest[iid]["cut_ts"]
            base_cnt = latest[iid]["count"]
        else:
            all_ts = [x[0] for x in pos_by_ing[iid] if x[0] is not None] + [x[0] for x in mov_by_ing[iid] if x[0] is not None]
            cut_ts = (min(all_ts) - timedelta(seconds=1)) if all_ts else datetime(1970, 1, 1)
            base_cnt = 0.0
        o_mov = sum(q for ts, _, q, _ in mov_by_ing[iid] if ts is not None and ts > cut_ts)
        o_pos = sum(q for ts, _, q in pos_by_ing[iid] if ts is not None and ts > cut_ts)
        o_oh = round(base_cnt + o_mov - o_pos, 4)

        o_s14 = sum(q for _, dstr, q in pos_by_ing[iid] if from_14d < dstr <= to_date)
        o_t14 = sum((-q if tt == "production" and q < 0 else (0.0 if tt == "production" else q))
                    for ts, grp, q, tt in mov_by_ing[iid]
                    if ts is not None and grp == "tx" and tt != "adjustment" and from_14d < ts.strftime("%Y-%m-%d") <= to_date)
        o_c14 = max(0.0, round(o_s14 + o_t14, 1))

        if abs(o_oh - v_oh) > 0.15:
            oh_diffs.append((iid, r["ingredient_name"], v_oh, o_oh, round(o_oh - v_oh, 2)))
        if abs(o_c14 - v_c14) > 0.15:
            c14_diffs.append((iid, r["ingredient_name"], v_c14, o_c14, round(o_c14 - v_c14, 2)))
        if iid in led_by_id and abs(led_by_id[iid] - round(v_oh, 1)) > 0.15:
            led_diffs.append((iid, r["ingredient_name"], round(v_oh, 1), led_by_id[iid]))

    print(f"Live view_inventory_summary rows: {len(live_sum)} (bronze max date: {to_date})")
    print(f"  Oracle vs Summary on_hand diffs:      {len(oh_diffs)}")
    for d in oh_diffs[:10]:
        print("    OH DIFF:", d)
    print(f"  Oracle vs Summary consumed_14d diffs: {len(c14_diffs)}")
    for d in c14_diffs[:10]:
        print("    C14 DIFF:", d)
    print(f"  Summary vs Ledger ending_bal diffs:   {len(led_diffs)}")
    for d in led_diffs[:10]:
        print("    LED DIFF:", d)

    # Spot-check key previously broken items
    by_id = {int(float(r["ingredient_id"])): r for r in live_sum}
    for sid in (95, 183, 187, 40, 172, 22):
        if sid in by_id:
            x = by_id[sid]
            print(f"  Spot #{sid:<3} {x['ingredient_name']:<32} OH={float(x['current_on_hand']):>8.1f}  14d={float(x['consumed_14d']):>7.1f}  raw_ord={float(x['order_qty_raw']):>8.1f}")
    return len(oh_diffs) + len(c14_diffs) + len(led_diffs)


def main():
    token, wh = load_creds()
    codes = [c.upper() for c in sys.argv[1:]] or ["BON", "RSQ"]

    max_d = query(token, wh, """
        SELECT CAST(MAX(CAST(date AS DATE)) AS STRING) AS d
        FROM workspace.default.transactions
        WHERE (COALESCE(is_return, FALSE) AND qty != 0)
           OR (NOT COALESCE(is_return, FALSE) AND qty > 0)
    """, forbid_views=True)[0]["d"]
    dp = query(token, wh, "SELECT product_id, product_ru, is_active FROM workspace.gold.dim_product WHERE product_ru IS NOT NULL", forbid_views=True)
    da = query(token, wh, "SELECT pos_nkey, product_id FROM workspace.gold.dim_product_alias", forbid_views=True)
    rec = query(token, wh, "SELECT recipe_product_name, product_id, ingredient_id, amount_per_serving FROM workspace.inventory_tabular.fact_recipe_ingredients WHERE recipe_type = 'retail'", forbid_views=True)
    ing = query(token, wh, "SELECT ingredient_id, item_class, product_id, product_type, packaging_ingredient_id FROM workspace.inventory_tabular.dim_ingredients", forbid_views=True)

    dim_pid = {}
    for p in sorted(dp, key=lambda x: (str(x["is_active"]).lower() in ("true", "1"), int(float(x["product_id"]))), reverse=True):
        k = nkey(p["product_ru"])
        if k and k not in dim_pid:
            dim_pid[k] = int(float(p["product_id"]))
    alias_pid = {str(a["pos_nkey"]): int(float(a["product_id"])) for a in da}

    retail_pid, retail_null_nkey, retail_nonnull_nkey = defaultdict(dict), defaultdict(dict), defaultdict(dict)
    for r in rec:
        iid = int(float(r["ingredient_id"]))
        amt = float(r["amount_per_serving"])
        if r["product_id"] is not None:
            pid = int(float(r["product_id"]))
            retail_pid[pid][iid] = max(retail_pid[pid].get(iid, amt), amt)
            rk = nkey(r["recipe_product_name"])
            if rk:
                retail_nonnull_nkey[rk][iid] = max(retail_nonnull_nkey[rk].get(iid, amt), amt)
        else:
            rk = nkey(r["recipe_product_name"])
            if rk:
                retail_null_nkey[rk][iid] = max(retail_null_nkey[rk].get(iid, amt), amt)

    fin_pid = {}
    for i in sorted(ing, key=lambda x: int(float(x["ingredient_id"]))):
        if i["item_class"] == "finished" and i["product_id"] is not None:
            pid = int(float(i["product_id"]))
            if pid not in fin_pid:
                pkg = int(float(i["packaging_ingredient_id"])) if i["packaging_ingredient_id"] is not None else (95 if i["product_type"] == "corndogs" else None)
                fin_pid[pid] = (int(float(i["ingredient_id"])), pkg)

    dims = {
        "max_bronze_date": max_d, "dim_pid": dim_pid, "alias_pid": alias_pid,
        "retail_pid": retail_pid, "retail_null_nkey": retail_null_nkey,
        "retail_nonnull_nkey": retail_nonnull_nkey, "fin_pid": fin_pid,
    }

    total_errs = sum(verify_store(token, wh, c, dims) for c in codes)

    print("\n================ LIVE view_inventory_dq ================")
    dq = query(token, wh, "SELECT issue_type, severity, entity_name, store_code, detail, last_seen_date FROM workspace.inventory_tabular.view_inventory_dq ORDER BY issue_type, store_code, entity_name")
    print(f"Total DQ alerts: {len(dq)}")
    for row in dq:
        print(f"  [{row['issue_type']:<17}] {row['store_code']:<12} | {row['entity_name']:<38} | {row['detail']}")

    if total_errs > 0:
        print(f"\nFAIL: {total_errs} unexplained view divergence(s) found.")
        sys.exit(1)
    print("\nPASS: 0 unexplained divergences between Raw Human Oracle, view_inventory_summary, and view_ledger_daily!")


if __name__ == "__main__":
    main()
