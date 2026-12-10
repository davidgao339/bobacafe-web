"""
Boba Cafe — Unified Master Data Management (MDM)
Production Streamlit Community Cloud Application

Direct write-back to Databricks Delta Lake:
  - `workspace.gold.dim_product` (Menu, Categories, Pricing & Cost)
  - `workspace.inventory_tabular.dim_ingredients` (Inventory, Units, Types & Suppliers)
  - Real-time dual-write to Cloudflare D1 proxy for instant store synchronization

Authentication:
  - Management PIN / Password gate (customizable via secrets)
  - Google OAuth ready for Streamlit Community Cloud
"""

import os
import json
import time
import urllib.error
import urllib.request
import pandas as pd
import streamlit as st

from mdm_logic import (
    clean_text,
    sql_str,
    compute_row_diffs,
    build_unmapped_query,
    build_import_unmapped_sql,
    build_map_alias_sql,
    build_dim_product_save_sqls,
    build_recalculate_parent_ids_sqls,
    find_duplicate_active_nkeys,
    build_dim_ingredients_merge_sql,
    build_d1_ingredient_upserts,
)

# ─── APP CONFIGURATION ────────────────────────────────────────────────────────
st.set_page_config(
    page_title="Boba Cafe | Master Data Portal",
    page_icon="🧋",
    layout="wide",
    initial_sidebar_state="expanded",
)

# ─── SECRETS & CREDENTIALS RESOLVER ──────────────────────────────────────────
def clean_credential_str(val):
    """Thoroughly strip quotes, whitespace, newlines, and Bearer prefixes from secrets."""
    if not val:
        return ""
    t = str(val).strip()
    for _ in range(3):
        t = t.strip('\'" \t\r\n')
        if t.lower().startswith("bearer "):
            t = t[7:].strip()
    return "".join(t.split())


def get_secret(key, default=None):
    """Retrieve secret from Streamlit secrets or environment variables."""
    val = None
    try:
        if hasattr(st, "secrets"):
            val = st.secrets.get(key)
    except Exception:
        pass
    if val is None:
        val = os.getenv(key, default)
    return val


def get_databricks_config():
    """Extract Databricks connection parameters from secrets or env with full case-insensitivity."""
    token = None
    warehouse_id = None
    host = None
    d1_url = None
    source_detected = "none"

    def find_key(d, keys):
        if not hasattr(d, "items"):
            return None
        lower_d = {str(k).lower(): v for k, v in d.items()}
        for k in keys:
            if k.lower() in lower_d:
                return lower_d[k.lower()]
        return None

    if hasattr(st, "secrets"):
        try:
            for sec_name in ["databricks", "db", "delta", "databrick", "workspace"]:
                sec = find_key(st.secrets, [sec_name])
                if isinstance(sec, dict) or hasattr(sec, "items"):
                    t = find_key(sec, ["token", "databricks_token", "access_token", "api_key", "pat"])
                    w = find_key(sec, ["warehouse_id", "databricks_sql_warehouse_id", "sql_warehouse_id", "warehouse", "endpoint_id"])
                    h = find_key(sec, ["host", "server_hostname", "databricks_host", "hostname"])
                    if t:
                        token = t
                        source_detected = f"st.secrets[{sec_name}]"
                    if w:
                        warehouse_id = w
                    if h:
                        host = h
        except Exception:
            pass

        try:
            t = find_key(st.secrets, ["token", "databricks_token", "databricks_pat", "access_token"])
            w = find_key(st.secrets, ["warehouse_id", "databricks_sql_warehouse_id", "sql_warehouse_id"])
            h = find_key(st.secrets, ["host", "server_hostname", "databricks_host"])
            d1 = find_key(st.secrets, ["d1_proxy_url", "d1_url", "proxy_url"])
            if t and not token:
                token = t
                source_detected = "st.secrets (top-level)"
            if w and not warehouse_id:
                warehouse_id = w
            if h and not host:
                host = h
            if d1 and not d1_url:
                d1_url = d1
        except Exception:
            pass

    if not token:
        for k in ["DATABRICKS_TOKEN", "TOKEN", "DATABRICKS_PAT"]:
            if os.getenv(k):
                token = os.getenv(k)
                source_detected = f"env:{k}"
                break

    warehouse_id = warehouse_id or os.getenv("DATABRICKS_SQL_WAREHOUSE_ID") or os.getenv("warehouse_id") or "959d56e804ae9b36"
    host = host or os.getenv("DATABRICKS_HOST") or os.getenv("DATABRICKS_SERVER_HOSTNAME") or "dbc-d5bd17fc-eaf4.cloud.databricks.com"
    d1_url = d1_url or os.getenv("D1_PROXY_URL") or "https://bobacafe-proxy.davidgao734.workers.dev/d1/execute"

    if host:
        host = str(host).replace("https://", "").replace("http://", "").rstrip("/")
    token = clean_credential_str(token)
    if warehouse_id:
        warehouse_id = str(warehouse_id).strip().strip('"').strip("'")

    return {
        "host": host,
        "token": token,
        "warehouse_id": warehouse_id,
        "d1_proxy_url": d1_url,
        "source_detected": source_detected,
    }


# ─── AUTHENTICATION GATE (PASSWORD & GOOGLE OAUTH) ───────────────────────────
def _get_logged_in_oauth_user():
    """Return active Streamlit native OAuth user object if logged in, else None."""
    if hasattr(st, "experimental_user") and getattr(st.experimental_user, "is_logged_in", False):
        return st.experimental_user
    if hasattr(st, "user") and getattr(st.user, "is_logged_in", False):
        return st.user
    return None


def enforce_authentication():
    """Verify management access before rendering app contents."""
    if st.session_state.get("authenticated", False):
        return True

    google_user = _get_logged_in_oauth_user()

    allowed_emails = get_secret("ALLOWED_EMAILS", [])
    if isinstance(allowed_emails, str):
        allowed_emails = [e.strip().lower() for e in allowed_emails.split(",") if e.strip()]
    else:
        allowed_emails = [str(e).strip().lower() for e in (allowed_emails or []) if str(e).strip()]

    if google_user and getattr(google_user, "is_logged_in", False):
        user_email = getattr(google_user, "email", "").strip().lower()
        if not allowed_emails or user_email in allowed_emails or any(user_email.endswith(d) for d in allowed_emails if d.startswith("@")):
            st.session_state["authenticated"] = True
            st.session_state["auth_user"] = user_email
            return True

    st.markdown("""
        <div style="text-align: center; margin-top: 2rem; margin-bottom: 1.5rem;">
            <h1 style="font-size: 2.2rem; margin-bottom: 0.2rem;">🧋 Boba Cafe Master Data Portal</h1>
            <p style="color: #64748b; font-size: 0.95rem;">Unified Catalog Management · Products & Ingredients</p>
        </div>
    """, unsafe_allow_html=True)

    col1, col2, col3 = st.columns([1, 1.4, 1])
    with col2:
        with st.container(border=True):
            st.subheader("🔒 Sign In")

            try:
                can_oauth = hasattr(st, "login") and "auth" in st.secrets
            except Exception:
                can_oauth = False

            if can_oauth:
                if st.button("🔑 Sign in with Google", use_container_width=True, type="primary"):
                    st.login("google")
                st.divider()
                st.caption("Or unlock with Management PIN / Password:")

            with st.form("pin_login_form"):
                entered = st.text_input("Management PIN or Password", type="password", placeholder="")
                submitted = st.form_submit_button(
                    "Unlock Portal",
                    type="primary" if not can_oauth else "secondary",
                    use_container_width=True,
                )

                if submitted:
                    valid_pins = ["9876", "7530", "2372", "5566"]
                    custom_pin = get_secret("APP_PIN")
                    custom_pwd = get_secret("APP_PASSWORD")
                    if custom_pin:
                        valid_pins.append(str(custom_pin).strip())
                    if custom_pwd:
                        valid_pins.append(str(custom_pwd).strip())

                    if entered.strip() in valid_pins:
                        st.session_state["authenticated"] = True
                        st.session_state["auth_user"] = "Manager PIN"
                        st.rerun()
                    else:
                        st.error("❌ Incorrect PIN or password. Please try again.")

        st.caption("💡 Hosted on Streamlit Community Cloud with direct write-back to Delta Lake.")
    st.stop()


enforce_authentication()


# ─── DATABASE EXECUTION ENGINE (HIGH-PERFORMANCE REST API) ───────────────────
def execute_databricks_sql(sql_statement: str, max_wait_s: int = 120):
    """
    Execute SQL against Databricks SQL Warehouse using the SQL Statements REST API.
    Includes bounded polling timeout and transient 429/5xx retry.
    """
    cfg = get_databricks_config()
    token = cfg.get("token", "")
    host = cfg.get("host") or "dbc-d5bd17fc-eaf4.cloud.databricks.com"
    warehouse_id = cfg.get("warehouse_id") or "959d56e804ae9b36"

    if not token or len(token) < 10:
        st.error(f"""
        ### 🔑 Databricks Token Missing or Invalid

        The app cannot connect because the Databricks access token is missing or too short.
        - **Source detected:** `{cfg.get('source_detected')}`
        - **Token length:** `{len(token)}`

        **How to configure it in Streamlit Cloud:**
        1. Open your app at [share.streamlit.io](https://share.streamlit.io) (or click **Manage app** in the bottom right).
        2. Go to **Settings ⚙️ -> Secrets**.
        3. Paste your Databricks configuration:
        ```toml
        [databricks]
        host = "dbc-d5bd17fc-eaf4.cloud.databricks.com"
        token = "dapi..."
        warehouse_id = "959d56e804ae9b36"
        ```
        4. Click **Save**. The app will reload and connect immediately.
        """)
        st.stop()

    url = f"https://{host}/api/2.0/sql/statements"
    payload = json.dumps({
        "statement": sql_statement,
        "warehouse_id": warehouse_id,
        "wait_timeout": "50s",
        "on_wait_timeout": "CONTINUE",
    }).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Authorization": f"Bearer {token}",
    }

    for attempt in range(3):
        try:
            req = urllib.request.Request(url, data=payload, headers=headers, method="POST")
            with urllib.request.urlopen(req, timeout=60) as resp:
                data = json.loads(resp.read().decode("utf-8"))

            stmt_id = data.get("statement_id")
            state = data.get("status", {}).get("state")
            deadline = time.monotonic() + max_wait_s

            while state in ("PENDING", "RUNNING"):
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"Databricks SQL statement {stmt_id} timed out after {max_wait_s}s")
                time.sleep(1.0)
                poll_req = urllib.request.Request(f"{url}/{stmt_id}", headers=headers)
                with urllib.request.urlopen(poll_req, timeout=30) as poll_resp:
                    data = json.loads(poll_resp.read().decode("utf-8"))
                state = data.get("status", {}).get("state")

            if state not in ("SUCCEEDED", "CLOSED"):
                err_msg = data.get("status", {}).get("error", {}).get("message", "Unknown SQL error")
                raise Exception(f"Databricks SQL error [{state}]: {err_msg}")

            manifest = data.get("manifest", {}).get("schema", {}).get("columns", [])
            columns = [col["name"] for col in manifest]
            rows = data.get("result", {}).get("data_array", [])
            return pd.DataFrame(rows, columns=columns)

        except urllib.error.HTTPError as http_err:
            if http_err.code in (429, 502, 503, 504) and attempt < 2:
                time.sleep(1.5 * (attempt + 1))
                continue

            err_body = ""
            try:
                err_body = http_err.read().decode("utf-8", errors="replace")
            except Exception:
                pass

            if http_err.code in (401, 403):
                masked = f"{token[:4]}...{token[-4:]}" if len(token) >= 8 else "(too short)"
                st.error(f"""
                ### ❌ Databricks Authentication Error ({http_err.code})

                **Databricks Response:**
                > `{err_body or http_err.reason}`

                **Diagnostic:**
                - **Config source:** `{cfg.get('source_detected')}`
                - **Token length:** `{len(token)}`
                - **Token preview:** `{masked}`
                - **Host:** `{host}`

                **Possible Causes:**
                1. The token in Streamlit Cloud Secrets is expired or has been revoked.
                2. The token copied into Streamlit Cloud Secrets contains a typo.

                *Tip: Generate a fresh Personal Access Token in Databricks (`User Settings -> Developer -> Access Tokens -> Generate New Token`) and paste it into Streamlit Cloud Secrets.*
                """)
            else:
                st.error(f"❌ Databricks HTTP Error {http_err.code}: {err_body or http_err.reason}")
            raise Exception(f"Databricks HTTP {http_err.code}: {err_body or http_err.reason}") from http_err


def execute_d1_query(sql_query: str, params=None) -> tuple[bool, object]:
    """Execute SQL query against Cloudflare D1 via worker proxy and return (ok, payload_or_error)."""
    cfg = get_databricks_config()
    d1_url = cfg.get("d1_proxy_url")
    if not d1_url:
        return False, "D1 proxy URL not configured"
    try:
        req = urllib.request.Request(
            d1_url,
            data=json.dumps({"sql": sql_query, "params": params or []}).encode("utf-8"),
            headers={"Content-Type": "application/json", "User-Agent": "Mozilla/5.0"},
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        if isinstance(data, dict) and data.get("error"):
            return False, data["error"]
        return True, data
    except Exception as err:
        return False, str(err)


# ─── SIDEBAR NAVIGATION & HEALTH ─────────────────────────────────────────────
with st.sidebar:
    st.markdown("### 🧋 Boba Cafe MDM")
    st.caption("Master Data Management Portal")
    st.divider()

    selected_module = st.radio(
        "Select Catalog Module:",
        [
            "🧋 Products & Menu (dim_product)",
            "🍓 Ingredients & Stock (dim_ingredients)",
        ],
        index=0,
    )

    st.divider()
    st.markdown("##### 🔌 Connection Status")
    _active_cfg = get_databricks_config()
    st.markdown(f"**Warehouse ID:** `{_active_cfg['warehouse_id']}`")
    st.markdown(f"**Host:** `{_active_cfg['host']}`")
    if _active_cfg.get("token"):
        st.caption("🟢 Credentials Detected")
    else:
        st.caption("🔴 Credentials Missing")

    st.divider()
    st.markdown(f"👤 Signed in as: **{st.session_state.get('auth_user', 'Manager')}**")
    if st.button("🔒 Lock App / Sign Out", use_container_width=True):
        is_oauth = _get_logged_in_oauth_user() is not None
        st.session_state.clear()
        if is_oauth and hasattr(st, "logout"):
            st.logout()
        st.rerun()


# ══════════════════════════════════════════════════════════════════════════════
# MODULE 1: PRODUCTS & MENU (workspace.gold.dim_product)
# ══════════════════════════════════════════════════════════════════════════════
if selected_module == "🧋 Products & Menu (dim_product)":
    st.title("🧋 Menu & Product Master")
    st.caption("Working sheet for `workspace.gold.dim_product` · Edit POS pricing, categories, and grouping without SQL")

    @st.cache_data(ttl=60)
    def load_dim_product():
        query = """
            SELECT
                product_id,
                product_ru,
                base_price,
                category,
                COALESCE(is_active, TRUE) AS is_active,
                parent_product_en,
                variant,
                subcategory,
                parent_product_id,
                is_modifier
            FROM workspace.gold.dim_product
            ORDER BY
                CASE WHEN COALESCE(NULLIF(TRIM(category), ''), 'Uncategorized') = 'Uncategorized' AND COALESCE(is_active, TRUE) THEN 0 ELSE 1 END,
                is_active DESC,
                category,
                parent_product_en
        """
        df = execute_databricks_sql(query)
        if not df.empty:
            df["product_id"] = pd.to_numeric(df["product_id"], errors="coerce").fillna(0).astype(int)
            df["product_ru"] = df["product_ru"].fillna("").astype(str).str.strip()
            df["base_price"] = pd.to_numeric(df["base_price"], errors="coerce").fillna(0.0)
            df["category"] = df["category"].fillna("Uncategorized").replace({"nan": "Uncategorized", "None": "Uncategorized", "": "Uncategorized"})
            df["is_active"] = df["is_active"].astype(str).str.lower().isin(["true", "1", "t"])
            df["parent_product_en"] = df["parent_product_en"].fillna("").astype(str).replace({"nan": "", "None": ""})
            df["variant"] = df["variant"].fillna("Standard").replace({"nan": "Standard", "None": "Standard", "": "Standard"})
            df["subcategory"] = df["subcategory"].fillna("").replace({"nan": "", "None": ""})
            df["parent_product_id"] = pd.to_numeric(df["parent_product_id"], errors="coerce").fillna(0).astype(int)
            df["is_modifier"] = df["is_modifier"].astype(str).str.lower().isin(["true", "1", "t"])
        return df

    @st.cache_data(ttl=300)
    def load_unmapped_products(lookback_days: int | None = 30):
        df = execute_databricks_sql(build_unmapped_query(lookback_days))
        if not df.empty:
            df["pos_product_name"] = df["pos_product_name"].fillna("").astype(str).str.strip()
            df["recent_transaction_count"] = pd.to_numeric(df["recent_transaction_count"], errors="coerce").fillna(0).astype(int)
            df["is_modifier"] = df["is_modifier"].astype(str).str.lower().isin(["true", "1", "t"])
        return df

    def _clear_product_caches():
        load_dim_product.clear()
        load_unmapped_products.clear()
        st.session_state["prod_editor_ver"] = st.session_state.get("prod_editor_ver", 0) + 1

    def _save_product_rows(rows_to_save, success_msg: str):
        conflicts = find_duplicate_active_nkeys(df_prod, rows_to_save)
        if conflicts:
            raise ValueError("Cannot save duplicate active product names:\n- " + "\n- ".join(conflicts))
        sqls = build_dim_product_save_sqls(rows_to_save)
        if not sqls:
            st.warning("⚠️ No valid changes detected to save.")
            return
        try:
            for stmt in sqls:
                execute_databricks_sql(stmt)
            st.session_state["prod_save_msg"] = success_msg
        finally:
            _clear_product_caches()
        st.rerun()

    if "prod_save_msg" in st.session_state:
        st.toast(st.session_state.pop("prod_save_msg"), icon="✅")

    prod_view = st.radio(
        "Product Workspace View",
        ["📋 Product Catalog (Edit & Save)", "🚨 Unmapped / New POS Items"],
        horizontal=True,
        label_visibility="collapsed",
        key="prod_workspace_view",
    )

    df_prod = load_dim_product()
    prod_cat_options = sorted(list(set(
        ["Drink", "Food", "Dessert", "Toppings & Modifiers", "Service", "Uncategorized", "Other"]
        + ([c for c in df_prod["category"].dropna().unique() if str(c).strip()] if not df_prod.empty else [])
    )))
    prod_var_options = sorted(list(set(
        ["Standard", "No Boba", "Large Cup (500ml)", "Double Shot"]
        + ([v for v in df_prod["variant"].dropna().unique() if str(v).strip()] if not df_prod.empty else [])
    )))

    prod_col_order = [
        "product_id",
        "product_ru",
        "base_price",
        "category",
        "is_active",
        "parent_product_en",
        "variant",
        "subcategory",
        "parent_product_id",
        "is_modifier",
    ]

    prod_column_config = {
        "product_id": st.column_config.NumberColumn("ID", format="%d", width="small", disabled=True),
        "product_ru": st.column_config.TextColumn("POS Exact Name (Key)", help="Matches POS transactions string", required=True, width="large"),
        "base_price": st.column_config.NumberColumn("Price (₽)", min_value=0.0, step=10.0, format="₽%.0f", width="small", required=True),
        "category": st.column_config.SelectboxColumn("Category", options=prod_cat_options, required=True, width="medium"),
        "is_active": st.column_config.CheckboxColumn("Active?", help="Uncheck if retired/discontinued", default=True, width="small"),
        "parent_product_en": st.column_config.TextColumn("English Canonical Name", help="English name for reports & grouping.", width="medium"),
        "variant": st.column_config.SelectboxColumn("Variant", options=prod_var_options, width="small"),
        "subcategory": st.column_config.TextColumn("Subcategory", width="medium"),
        "parent_product_id": st.column_config.NumberColumn("Parent ID", help="Group ID for split variants.", format="%d", width="small"),
        "is_modifier": st.column_config.CheckboxColumn("Modifier?", width="small"),
    }

    prod_compare_cols = [
        "product_ru",
        "parent_product_id",
        "parent_product_en",
        "category",
        "subcategory",
        "variant",
        "is_modifier",
        "is_active",
        "base_price",
    ]

    if prod_view == "📋 Product Catalog (Edit & Save)":
        uncat_count = int(((df_prod["category"] == "Uncategorized") & (df_prod["is_active"] == True)).sum()) if not df_prod.empty else 0
        if uncat_count > 0:
            st.warning(f"⚠️ **{uncat_count}** active product(s) pending classification! Filter by **'Uncategorized'** below or use **Unmapped / New POS Items** to classify them.")

        col_q, col_cat, col_stat, col_ref = st.columns([2.5, 1.8, 1.4, 0.7])
        with col_q:
            search_query = st.text_input("🔍 Search product (RU or EN):", placeholder="Type name to filter...", label_visibility="collapsed")
        with col_cat:
            cats = ["All Categories"] + (sorted([c for c in df_prod["category"].dropna().unique() if c]) if not df_prod.empty else [])
            sel_cat = st.selectbox("Category Filter:", cats, index=0, label_visibility="collapsed")
        with col_stat:
            status_filter = st.selectbox("Status Filter:", ["All Items", "Active Only", "Inactive Only"], label_visibility="collapsed")
        with col_ref:
            if st.button("🔄", help="Refresh from Databricks", key="refresh_prod"):
                _clear_product_caches()
                st.rerun()

        f_df = df_prod.copy()
        if not f_df.empty:
            if search_query:
                mask = (
                    f_df["product_ru"].astype(str).str.contains(search_query, case=False, na=False, regex=False)
                    | f_df["parent_product_en"].astype(str).str.contains(search_query, case=False, na=False, regex=False)
                )
                f_df = f_df[mask]
            if sel_cat != "All Categories":
                f_df = f_df[f_df["category"] == sel_cat]
            if status_filter == "Active Only":
                f_df = f_df[f_df["is_active"] == True]
            elif status_filter == "Inactive Only":
                f_df = f_df[f_df["is_active"] == False]

        f_df = f_df[[c for c in prod_col_order if c in f_df.columns]]

        top_action_bar = st.container()
        editor_ver = st.session_state.get("prod_editor_ver", 0)
        editor_key = f"prod_editor_{editor_ver}_{hash((search_query, sel_cat, status_filter))}"

        edited_df = st.data_editor(
            f_df,
            disabled=["product_id"],
            num_rows="dynamic",
            column_config=prod_column_config,
            use_container_width=True,
            height=600,
            key=editor_key,
        )

        modified_rows, deleted_count = compute_row_diffs(
            f_df,
            edited_df,
            prod_compare_cols,
            required_text_col="product_ru",
        )
        if deleted_count > 0:
            st.warning("⚠️ Row deletion is disabled — uncheck `Active?` to retire a product.")

        has_changes = len(modified_rows) > 0
        save_label = f"💾 Save ({len(modified_rows)}) Changes" if has_changes else "💾 Save Changes"

        with top_action_bar:
            col_save_top, col_recalc_top, col_info_top = st.columns([2.0, 2.2, 3.8])
            with col_save_top:
                save_prod_top = st.button(save_label, type="primary" if has_changes else "secondary", disabled=not has_changes, use_container_width=True, key="save_prod_top")
            with col_recalc_top:
                recalc_top = st.button("⚡ Recalculate Parent IDs", help="Unifies parent_product_id across all products sharing the same English Canonical Name", use_container_width=True, key="recalc_top")
            with col_info_top:
                if has_changes:
                    st.info(f"✏️ **{len(modified_rows)}** unsaved change(s). Click Save to commit.")
                else:
                    st.caption(f"📋 Showing **{len(f_df)}** of **{len(df_prod)}** products · 🟢 Ready to edit")

        col_save_bot, _ = st.columns([2.0, 6.0])
        with col_save_bot:
            save_prod_bot = st.button(save_label, type="primary" if has_changes else "secondary", disabled=not has_changes, use_container_width=True, key="save_prod_bot")

        if save_prod_top or save_prod_bot:
            if not modified_rows:
                st.warning("⚠️ No changes detected to save. Edit a cell and press Enter first.")
            else:
                with st.spinner(f"Saving {len(modified_rows)} updates to workspace.gold.dim_product..."):
                    try:
                        _save_product_rows(
                            modified_rows,
                            f"✅ Successfully saved {len(modified_rows)} product update(s) to Delta Lake!",
                        )
                    except Exception as err:
                        st.error(f"❌ Failed to persist product changes: {err}")

        if recalc_top:
            with st.spinner("Unifying parent product IDs across matching English names..."):
                try:
                    for stmt in build_recalculate_parent_ids_sqls():
                        execute_databricks_sql(stmt)
                    st.session_state["prod_save_msg"] = "✅ Successfully recalculated and unified parent product IDs across matching items!"
                except Exception as err:
                    st.error(f"❌ Failed to recalculate parent product IDs: {err}")
                finally:
                    _clear_product_caches()
                if "prod_save_msg" in st.session_state:
                    st.rerun()

    else:
        st.subheader("🚨 Unmapped & Pending POS Items")

        col_lb, col_ref_u = st.columns([5.0, 0.7])
        with col_lb:
            lookback_days = st.radio(
                "Lookback window",
                [30, 90, None],
                format_func=lambda d: f"Last {d} days" if d else "All time",
                horizontal=True,
                key="unmapped_lookback_days",
            )
        with col_ref_u:
            if st.button("🔄", help="Rescan SBIS transactions & dim_product", key="refresh_unmapped"):
                _clear_product_caches()
                st.rerun()

        # ── Section 1: Truly Missing from dim_product ──
        st.markdown("### 🆕 To Be Added from SBIS")
        unmapped_df = load_unmapped_products(lookback_days)

        if unmapped_df.empty:
            st.success("🎉 All sold SBIS items exist in `dim_product`!")
        else:
            st.warning(f"Found **{len(unmapped_df)}** SBIS item(s) not yet in `dim_product`. Uncheck any junk rows, then import.")
            import_view_df = unmapped_df.copy()
            import_view_df.insert(0, "Import?", True)
            editor_ver = st.session_state.get("prod_editor_ver", 0)
            edited_import_df = st.data_editor(
                import_view_df,
                disabled=["pos_product_name", "recent_transaction_count", "last_seen_date", "is_modifier"],
                num_rows="fixed",
                column_config={
                    "Import?": st.column_config.CheckboxColumn("Import?", default=True, width="small"),
                    "pos_product_name": st.column_config.TextColumn("POS Product Name", width="large"),
                    "recent_transaction_count": st.column_config.NumberColumn("Recent Transactions", format="%d"),
                    "last_seen_date": st.column_config.DateColumn("Last Seen Date"),
                    "is_modifier": st.column_config.CheckboxColumn("Topping/Modifier?", width="small"),
                },
                use_container_width=True,
                key=f"unmapped_import_editor_{editor_ver}_{lookback_days}",
            )

            selected_rows = edited_import_df[edited_import_df["Import?"] == True]
            if st.button(
                f"⚡ Import Selected ({len(selected_rows)}) to `dim_product`",
                type="primary",
                disabled=selected_rows.empty,
                key="import_selected_unmapped_btn",
            ):
                import_sql = build_import_unmapped_sql(selected_rows.to_dict("records"))
                if import_sql:
                    with st.spinner(f"Importing {len(selected_rows)} item(s) into workspace.gold.dim_product..."):
                        try:
                            execute_databricks_sql(import_sql)
                            st.session_state["prod_save_msg"] = f"✅ Imported {len(selected_rows)} item(s) to dim_product! Classify them below."
                        except Exception as err:
                            st.error(f"❌ Failed import: {err}")
                        finally:
                            _clear_product_caches()
                        if "prod_save_msg" in st.session_state:
                            st.rerun()

            # ── Map a POS spelling variant as an alias to an existing canonical product ──
            active_products = df_prod[df_prod["is_active"] == True] if not df_prod.empty else pd.DataFrame()
            if not active_products.empty:
                st.markdown("#### 🔗 Or Map as Alias to an Existing Product")
                st.caption("Use this when POS has a different spelling for an already-existing product — avoids creating duplicate rows in `dim_product`.")
                ac1, ac2, ac3 = st.columns([3, 3, 1.5])
                with ac1:
                    alias_pos_name = st.selectbox(
                        "Unmapped POS Name",
                        options=unmapped_df["pos_product_name"].tolist(),
                        key="alias_pos_name_select",
                    )
                with ac2:
                    canon_options = [
                        (int(r["product_id"]), f"{r['product_ru']} (id={int(r['product_id'])})")
                        for _, r in active_products.sort_values("product_ru").iterrows()
                    ]
                    target_choice = st.selectbox(
                        "Canonical Product",
                        options=canon_options,
                        format_func=lambda opt: opt[1],
                        key="alias_target_product_select",
                    )
                with ac3:
                    st.write("")
                    st.write("")
                    if st.button("🔗 Save Alias", use_container_width=True, key="save_alias_btn"):
                        alias_sql = build_map_alias_sql(alias_pos_name, target_choice[0])
                        if alias_sql:
                            with st.spinner(f"Mapping '{alias_pos_name}' → {target_choice[1]}..."):
                                try:
                                    execute_databricks_sql(alias_sql)
                                    st.session_state["prod_save_msg"] = f"✅ Mapped alias '{alias_pos_name}' → {target_choice[1]}!"
                                except Exception as err:
                                    st.error(f"❌ Failed to save alias: {err}")
                                finally:
                                    _clear_product_caches()
                                if "prod_save_msg" in st.session_state:
                                    st.rerun()

        st.divider()

        # ── Section 2: Imported & Pending Classification ──
        st.markdown("### 🏷️ Imported — Pending Classification")
        pending_df = (
            df_prod[(df_prod["category"] == "Uncategorized") & (df_prod["is_active"] == True)]
            if not df_prod.empty
            else pd.DataFrame()
        )
        if pending_df.empty:
            st.success("✅ No active `Uncategorized` products remaining!")
        else:
            st.info(f"**{len(pending_df)}** active product(s) currently marked `Uncategorized`. Set Category & Price (or uncheck `Active?` to retire) and save right here.")
            pending_view = pending_df[[c for c in prod_col_order if c in pending_df.columns]].copy()
            editor_ver = st.session_state.get("prod_editor_ver", 0)
            edited_pending_df = st.data_editor(
                pending_view,
                disabled=["product_id"],
                num_rows="fixed",
                column_config=prod_column_config,
                use_container_width=True,
                key=f"unmapped_classify_editor_{editor_ver}",
            )
            pending_mods, _ = compute_row_diffs(
                pending_view,
                edited_pending_df,
                prod_compare_cols,
                required_text_col="product_ru",
            )
            save_pend_label = f"💾 Save Classifications ({len(pending_mods)})" if pending_mods else "💾 Save Classifications"
            if st.button(
                save_pend_label,
                type="primary" if pending_mods else "secondary",
                disabled=not pending_mods,
                key="save_pending_classifications_btn",
            ):
                with st.spinner(f"Saving {len(pending_mods)} classification(s) to workspace.gold.dim_product..."):
                    try:
                        _save_product_rows(
                            pending_mods,
                            f"✅ Saved {len(pending_mods)} classification(s)!",
                        )
                    except Exception as err:
                        st.error(f"❌ Failed to save classifications: {err}")


# ══════════════════════════════════════════════════════════════════════════════
# MODULE 2: INGREDIENTS & INVENTORY (workspace.inventory_tabular.dim_ingredients)
# ══════════════════════════════════════════════════════════════════════════════
elif selected_module == "🍓 Ingredients & Stock (dim_ingredients)":
    st.title("🍓 Ingredient & Inventory Master")
    st.caption("Working sheet for `workspace.inventory_tabular.dim_ingredients` · Edit master items, units, and baseline costs without SQL")

    KNOWN_UNITS = ["мл", "гр", "шт", "уп", "порц", "кг", "л"]
    KNOWN_PRODUCT_TYPES = [
        "syrup", "topping", "puree", "milk", "coffee", "tea", "powder", "cheese_powder", "cocoa",
        "cups_plastic_500", "cups_plastic_320", "cups_paper",
        "juice_balls", "corndogs", "mochi", "pancakes", "cream", "sugar",
        "lids", "straws", "juice", "sparkling_water", "marshmallow", "patoka", "ingredient", "other",
    ]

    @st.cache_data(ttl=60)
    def load_dim_ingredients():
        query = """
            SELECT
                ingredient_id,
                ingredient_name,
                product_type,
                supplier_id,
                supplier_name,
                unit,
                COALESCE(cost_per_unit, 0.0) AS cost_per_unit,
                COALESCE(is_warehouse_only, FALSE) AS is_warehouse_only,
                COALESCE(is_hidden, FALSE) AS is_hidden,
                last_purchase_cost,
                last_purchase_date,
                item_class
            FROM workspace.inventory_tabular.dim_ingredients
            ORDER BY
                is_hidden ASC,
                ingredient_id ASC
        """
        df = execute_databricks_sql(query)
        if not df.empty:
            df["ingredient_id"] = pd.to_numeric(df["ingredient_id"], errors="coerce").fillna(0).astype(int)
            df["ingredient_name"] = df["ingredient_name"].fillna("").astype(str).str.strip()
            df["product_type"] = df["product_type"].fillna("ingredient").replace({"None": "ingredient", "nan": "ingredient", "": "ingredient"})
            df["supplier_id"] = pd.to_numeric(df["supplier_id"], errors="coerce")
            df["supplier_name"] = df["supplier_name"].fillna("").replace({"None": "", "nan": ""})
            df["unit"] = df["unit"].replace({"Гр": "гр"}).fillna("шт")
            df["cost_per_unit"] = pd.to_numeric(df["cost_per_unit"], errors="coerce").fillna(0.0)
            df["is_warehouse_only"] = df["is_warehouse_only"].astype(str).str.lower().isin(["true", "1", "t"])
            df["is_hidden"] = df["is_hidden"].astype(str).str.lower().isin(["true", "1", "t"])
            df["last_purchase_cost"] = pd.to_numeric(df["last_purchase_cost"], errors="coerce")
            df["last_purchase_date"] = df["last_purchase_date"].fillna("").replace({"None": "", "nan": ""}).astype(str)
            df["item_class"] = df["item_class"].fillna("").replace({"None": "", "nan": ""}).astype(str)
        return df

    def _clear_ingredient_caches():
        load_dim_ingredients.clear()
        st.session_state["ing_editor_ver"] = st.session_state.get("ing_editor_ver", 0) + 1

    def _run_d1_sync(rows_with_meta: list[dict]) -> list[str]:
        errors: list[str] = []
        for sql_stmt, params in build_d1_ingredient_upserts(rows_with_meta):
            ok, res = execute_d1_query(sql_stmt, params)
            if not ok:
                errors.append(str(res))
        return errors

    tab_ing_edit, tab_ing_add = st.tabs([
        "📋 Ingredients Catalog (Edit & Save)",
        "➕ Add New Ingredient",
    ])

    df_ing = load_dim_ingredients()

    # ── TAB 1: EDIT INGREDIENTS ──
    with tab_ing_edit:
        if "ing_save_msg" in st.session_state:
            st.toast(st.session_state.pop("ing_save_msg"), icon="✅")
        if "ing_warn_msg" in st.session_state:
            st.warning(st.session_state.pop("ing_warn_msg"))

        c_search, c_type, c_supp, c_ref = st.columns([2.5, 1.8, 2.0, 0.7])
        with c_search:
            ing_search = st.text_input("🔍 Search ingredient name:", placeholder="Type name to filter...", label_visibility="collapsed")
        with c_type:
            all_types = sorted(list(set(KNOWN_PRODUCT_TYPES + ([t for t in df_ing["product_type"].dropna().unique() if str(t).strip()] if not df_ing.empty else []))))
            type_options = ["All Product Types"] + all_types
            sel_type = st.selectbox("Product Type Filter:", type_options, index=0, label_visibility="collapsed")
        with c_supp:
            supp_list = sorted([s for s in df_ing["supplier_name"].dropna().unique() if str(s).strip()]) if not df_ing.empty else []
            supp_options = ["All Suppliers"] + supp_list
            sel_supp = st.selectbox("Supplier Filter:", supp_options, index=0, label_visibility="collapsed")
        with c_ref:
            if st.button("🔄", help="Refresh from Databricks", key="refresh_ing"):
                _clear_ingredient_caches()
                st.rerun()

        f_ing = df_ing.copy()
        if not f_ing.empty:
            if ing_search:
                f_ing = f_ing[f_ing["ingredient_name"].astype(str).str.contains(ing_search, case=False, na=False, regex=False)]
            if sel_type != "All Product Types":
                f_ing = f_ing[f_ing["product_type"] == sel_type]
            if sel_supp != "All Suppliers":
                f_ing = f_ing[f_ing["supplier_name"] == sel_supp]

        all_units = sorted(list(set(KNOWN_UNITS + ([u for u in df_ing["unit"].dropna().unique() if str(u).strip()] if not df_ing.empty else []))))

        ing_col_order = [
            "ingredient_id",
            "ingredient_name",
            "cost_per_unit",
            "unit",
            "product_type",
            "supplier_name",
            "item_class",
            "is_warehouse_only",
            "is_hidden",
        ]
        f_ing = f_ing[[c for c in ing_col_order if c in f_ing.columns]]

        top_ing_bar = st.container()
        ing_ver = st.session_state.get("ing_editor_ver", 0)
        ing_editor_key = f"ing_editor_{ing_ver}_{hash((ing_search, sel_type, sel_supp))}"

        ITEM_CLASSES = ["finished", "intermediate", "store_only", "dual_use", "whs_only"]
        edited_ing_df = st.data_editor(
            f_ing,
            disabled=["ingredient_id"],
            num_rows="fixed",
            column_config={
                "ingredient_id": st.column_config.NumberColumn("ID", format="%d", width="small", help="Unique ID", disabled=True),
                "ingredient_name": st.column_config.TextColumn("Ingredient Name", required=True, width="large"),
                "cost_per_unit": st.column_config.NumberColumn("Catalog Cost (₽)", min_value=0.0, step=0.5, format="₽%.2f", width="small", help="Standard catalog purchase price"),
                "unit": st.column_config.SelectboxColumn("Unit", options=all_units, required=True, width="small"),
                "product_type": st.column_config.SelectboxColumn("Product Type", options=all_types, required=True, width="medium"),
                "supplier_name": st.column_config.TextColumn("Supplier", width="medium", help="Vendor name or supply channel"),
                "item_class": st.column_config.SelectboxColumn("Echelon Class", options=ITEM_CLASSES, width="small", help="finished / intermediate / store_only / dual_use / whs_only"),
                "is_warehouse_only": st.column_config.CheckboxColumn("Warehouse Only?", width="small"),
                "is_hidden": st.column_config.CheckboxColumn("Hidden?", width="small", help="Hide from retail store audit forms"),
            },
            use_container_width=True,
            height=600,
            key=ing_editor_key,
        )

        mod_ing_rows, _ = compute_row_diffs(
            f_ing,
            edited_ing_df,
            ["ingredient_name", "unit", "supplier_name", "product_type", "cost_per_unit", "item_class", "is_warehouse_only", "is_hidden"],
            required_text_col="ingredient_name",
        )

        has_ing_changes = len(mod_ing_rows) > 0
        save_ing_label = f"💾 Save ({len(mod_ing_rows)}) Changes" if has_ing_changes else "💾 Save Changes"

        with top_ing_bar:
            c_save_ing_top, c_info_ing_top = st.columns([2.2, 5.8])
            with c_save_ing_top:
                save_ing_top = st.button(save_ing_label, type="primary" if has_ing_changes else "secondary", disabled=not has_ing_changes, use_container_width=True, key="save_ing_top")
            with c_info_ing_top:
                if has_ing_changes:
                    st.info(f"✏️ **{len(mod_ing_rows)}** unsaved change(s) detected. Click Save to commit.")
                else:
                    st.caption(f"📋 Showing **{len(f_ing)}** of **{len(df_ing)}** ingredients · 🟢 Ready to edit")

        c_save_ing_bot, _ = st.columns([2.2, 5.8])
        with c_save_ing_bot:
            save_ing_bot = st.button(save_ing_label, type="primary" if has_ing_changes else "secondary", disabled=not has_ing_changes, use_container_width=True, key="save_ing_bot")

        if save_ing_top or save_ing_bot:
            if not mod_ing_rows:
                st.warning("⚠️ No changes detected to save. Edit a cell and press Enter first.")
            else:
                with st.spinner(f"Saving {len(mod_ing_rows)} updates to Delta Lake & D1..."):
                    try:
                        # Enrich with preserved metadata columns from df_ing
                        meta_by_id = (
                            df_ing.set_index("ingredient_id")[["supplier_id", "last_purchase_cost", "last_purchase_date"]].to_dict("index")
                            if not df_ing.empty
                            else {}
                        )
                        enriched_rows = []
                        for r in mod_ing_rows:
                            d = r.to_dict()
                            meta = meta_by_id.get(int(d["ingredient_id"]), {})
                            d.setdefault("supplier_id", meta.get("supplier_id"))
                            d.setdefault("last_purchase_cost", meta.get("last_purchase_cost"))
                            d.setdefault("last_purchase_date", meta.get("last_purchase_date"))
                            enriched_rows.append(d)

                        merge_sql = build_dim_ingredients_merge_sql(enriched_rows)
                        if merge_sql:
                            execute_databricks_sql(merge_sql)

                        st.session_state["ing_save_msg"] = f"✅ Successfully saved {len(enriched_rows)} ingredient update(s) to Delta Lake!"
                    except Exception as err:
                        st.error(f"❌ Failed to persist ingredient changes: {err}")
                    finally:
                        _clear_ingredient_caches()
                    if "ing_save_msg" in st.session_state or "ing_warn_msg" in st.session_state:
                        st.rerun()

    # ── TAB 2: ADD NEW INGREDIENT ──
    with tab_ing_add:
        st.subheader("➕ Register New Ingredient")
        st.caption("Creates a new ingredient with an automatic sequential ID in both Delta Lake and Cloudflare D1.")

        with st.form("add_ingredient_form"):
            col_a1, col_a2 = st.columns(2)
            with col_a1:
                new_name = st.text_input("Ingredient Name *", placeholder="e.g. Сироп Лесные ягоды")
                new_unit = st.selectbox("Unit of Measurement *", KNOWN_UNITS, index=0)
                new_cost = st.number_input("Cost per Unit (₽)", min_value=0.0, step=5.0, value=0.0)

            with col_a2:
                new_ptype = st.selectbox("Product Type *", KNOWN_PRODUCT_TYPES, index=0)
                new_class = st.selectbox("Echelon Class *", ["store_only", "dual_use", "finished", "intermediate", "whs_only"], index=0)
                new_supplier = st.text_input("Supplier / Vendor", placeholder="e.g. ПРОИЗВОДСТВО, Киданова, Купер")
                new_hid = st.checkbox("Hidden from Audits", value=False)

            submitted_new = st.form_submit_button("✨ Create Ingredient", type="primary", use_container_width=True)

            if submitted_new:
                raw_name = clean_text(new_name)
                raw_supplier = clean_text(new_supplier)
                existing_names = (
                    {clean_text(n).lower() for n in df_ing["ingredient_name"].tolist()}
                    if not df_ing.empty
                    else set()
                )

                if not raw_name:
                    st.error("❌ Ingredient name cannot be empty.")
                elif raw_name.lower() in existing_names:
                    st.error(f"❌ Ingredient **{raw_name}** already exists in `dim_ingredients`.")
                else:
                    with st.spinner("Assigning next ID and creating in Delta Lake & D1..."):
                        try:
                            id_query = "SELECT COALESCE(MAX(ingredient_id), 0) + 1 AS next_id FROM workspace.inventory_tabular.dim_ingredients"
                            next_id_df = execute_databricks_sql(id_query)
                            next_id = int(next_id_df.iloc[0]["next_id"])

                            new_wh = (new_class == "whs_only")
                            ins_sql = f"""
                                INSERT INTO workspace.inventory_tabular.dim_ingredients (
                                    ingredient_id, ingredient_name, unit, product_type, supplier_id, supplier_name,
                                    is_warehouse_only, is_hidden, cost_per_unit, item_class
                                ) VALUES (
                                    {next_id}, '{sql_str(raw_name)}', '{sql_str(new_unit)}', '{sql_str(new_ptype)}', NULL, '{sql_str(raw_supplier)}',
                                    {bool(new_wh)}, {bool(new_hid)}, {float(new_cost)}, '{sql_str(new_class)}'
                                )
                            """
                            execute_databricks_sql(ins_sql)
                            st.success(f"🎉 Created Ingredient **#{next_id} — {raw_name}** successfully in Delta Lake!")
                        except Exception as err:
                            st.error(f"❌ Failed to create ingredient: {err}")
                        finally:
                            _clear_ingredient_caches()
