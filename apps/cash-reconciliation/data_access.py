import os
import gspread
import pandas as pd
from google.oauth2.service_account import Credentials
import urllib.request
import urllib.parse
import urllib.error
import json
import base64
import streamlit as st
import time

_SCOPES = ['https://www.googleapis.com/auth/spreadsheets']
SHEET_ID = '1UnD3gRyCWpsAAhnsJwjHInDUErx92Ntd2waMhrOh344'

def _client():
    if 'gcp_service_account' in st.secrets:
        info = dict(st.secrets['gcp_service_account'])
        creds = Credentials.from_service_account_info(info, scopes=_SCOPES)
        return gspread.authorize(creds)
    # local fallback if needed
    _CREDS_PATH = os.path.join(os.path.dirname(__file__), '..', 'payment', 'credentials.json')
    if os.path.exists(_CREDS_PATH):
        creds = Credentials.from_service_account_file(_CREDS_PATH, scopes=_SCOPES)
        return gspread.authorize(creds)
    raise Exception("Google credentials not found in secrets or local JSON.")

@st.cache_data(ttl=600, show_spinner=False)
def get_envelope_cash():
    print("Connecting to Google Sheets...")
    client = _client()
    sh = client.open_by_key(SHEET_ID)
    
    worksheet = None
    for ws in sh.worksheets():
        if ws.id == 809335363:
            worksheet = ws
            break
            
    if not worksheet:
        worksheet = sh.get_worksheet(0)
        
    data = worksheet.get_all_values(value_render_option='UNFORMATTED_VALUE')
    if not data:
        return pd.DataFrame()
    headers = data[0]
    rows = data[1:]
    return pd.DataFrame(rows, columns=headers)

def _urlopen_json(req, timeout=60):
    """Execute a urllib request and parse JSON, surfacing Databricks HTTP error bodies."""
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        print(f"Databricks API HTTP {e.code} for {req.full_url}: {err_body}")
        raise RuntimeError(f"Databricks API HTTP {e.code}: {err_body}") from e


def _get_warehouse_status(workspace, warehouse_id, token):
    """Fetch Databricks SQL warehouse status, returning None if inaccessible."""
    req = urllib.request.Request(
        f"{workspace}/api/2.0/sql/warehouses/{warehouse_id}",
        headers={"Authorization": f"Bearer {token}"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        print(f"Databricks warehouse status HTTP {e.code} for {warehouse_id}: {err_body}")
        return None
    except Exception as e:
        print(f"Databricks warehouse status check failed for {warehouse_id}: {e}")
        return None


def _ensure_warehouse_running(workspace, warehouse_id, token, timeout_s=90, poll_interval_s=3):
    """Ensure the Databricks SQL warehouse is RUNNING before submitting statements."""
    info = _get_warehouse_status(workspace, warehouse_id, token)
    if info is None:
        return

    state = info.get("state")
    health = info.get("health") or {}
    state_message = info.get("state_message") or ""

    if state == "RUNNING":
        return
    if state in ("DELETED", "DELETING"):
        raise RuntimeError(f"Databricks warehouse {warehouse_id} is {state}: {state_message or health}")
    if health.get("status") == "FAILED":
        raise RuntimeError(
            f"Databricks warehouse {warehouse_id} health is FAILED (state={state}): {health} {state_message}".strip()
        )

    if state in ("STOPPED", "STOPPING"):
        print(f"Starting Databricks warehouse {warehouse_id} (state={state})...")
        start_req = urllib.request.Request(
            f"{workspace}/api/2.0/sql/warehouses/{warehouse_id}/start",
            data=b"{}",
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(start_req, timeout=15):
                pass
        except urllib.error.HTTPError as e:
            err_body = e.read().decode("utf-8", errors="replace")
            print(f"Databricks warehouse start HTTP {e.code} for {warehouse_id}: {err_body}")
            if e.code in (401, 403):
                return

    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        time.sleep(poll_interval_s)
        info = _get_warehouse_status(workspace, warehouse_id, token)
        if info is None:
            return
        state = info.get("state")
        health = info.get("health") or {}
        state_message = info.get("state_message") or ""
        if state == "RUNNING":
            print(f"Databricks warehouse {warehouse_id} is RUNNING.")
            return
        if state in ("DELETED", "DELETING") or health.get("status") == "FAILED":
            raise RuntimeError(
                f"Databricks warehouse {warehouse_id} failed (state={state}, health={health}): {state_message}"
            )

    raise RuntimeError(
        f"Timed out waiting for Databricks warehouse {warehouse_id} to start "
        f"(last state={state}, health={health}, message={state_message})"
    )


@st.cache_data(ttl=600, show_spinner=False)
def get_sbis_revenue(start_date, end_date):
    if 'databricks' not in st.secrets:
        raise Exception("Databricks secrets not found in secrets.toml.")
        
    dbx = dict(st.secrets['databricks'])
    token = dbx.get('token')
    token = str(token).strip() if token else None
    client_id = dbx.get('client_id')
    client_secret = dbx.get('client_secret')

    raw_warehouse_id = str(dbx.get('warehouse_id') or '').strip()
    if '/' in raw_warehouse_id:
        raw_warehouse_id = raw_warehouse_id.rstrip('/').rsplit('/', 1)[-1].strip()
    warehouse_id = raw_warehouse_id or "959d56e804ae9b36"

    raw_host = str(dbx.get('host') or dbx.get('server_hostname') or '').strip().rstrip('/')
    if raw_host and not raw_host.startswith(('http://', 'https://')):
        raw_host = f"https://{raw_host}"
    workspace = raw_host or "https://dbc-d5bd17fc-eaf4.cloud.databricks.com"
        
    if not token:
        if not all([client_id, client_secret]):
            raise Exception("Databricks credentials missing.")
        
        basic = base64.b64encode(f"{client_id}:{client_secret}".encode()).decode()
        body = urllib.parse.urlencode({"grant_type": "client_credentials", "scope": "all-apis"}).encode()
        req = urllib.request.Request(
            f"{workspace}/oidc/v1/token",
            data=body,
            headers={"Content-Type": "application/x-www-form-urlencoded", "Authorization": f"Basic {basic}"},
        )
        token = _urlopen_json(req)["access_token"]

    _ensure_warehouse_running(workspace, warehouse_id, token)
            
    # Update table name to the one provided by the user
    table_name = "workspace.default.daily_sales_v2"
    
    query = f"""
        SELECT date, store, revenue 
        FROM {table_name} 
        WHERE date >= '{start_date}' AND date <= '{end_date}'
          AND payment_type = 'cash'
    """
    
    payload = json.dumps({
        "statement": query,
        "warehouse_id": warehouse_id,
        "wait_timeout": "10s",
        "on_wait_timeout": "CONTINUE",
    }).encode()
    
    req = urllib.request.Request(
        f"{workspace}/api/2.0/sql/statements",
        data=payload,
        headers={"Content-Type": "application/json", "Authorization": f"Bearer {token}"},
        method="POST",
    )

    max_attempts = 3
    result = None
    for attempt in range(max_attempts):
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                result = json.loads(resp.read())
            break
        except urllib.error.HTTPError as e:
            err_body = e.read().decode("utf-8", errors="replace")
            print(f"Databricks API HTTP {e.code} (attempt {attempt + 1}/{max_attempts}) for {req.full_url}: {err_body}")
            is_warehouse_400 = (
                e.code == 400 and "could not be processed by the warehouse" in err_body.lower()
            )
            is_retryable = is_warehouse_400 or e.code in (429, 500, 502, 503, 504)
            if is_retryable and attempt < max_attempts - 1:
                if is_warehouse_400:
                    _ensure_warehouse_running(workspace, warehouse_id, token, timeout_s=60)
                delay = 3 * (2 ** attempt)
                print(f"Retrying Databricks SQL statement in {delay}s...")
                time.sleep(delay)
                continue

            diag = ""
            if is_warehouse_400:
                info = _get_warehouse_status(workspace, warehouse_id, token)
                if info is not None:
                    diag = f", state={info.get('state')}, health={info.get('health')}"
            raise RuntimeError(f"Databricks API HTTP {e.code} (warehouse={warehouse_id}{diag}): {err_body}") from e
        
    statement_id = result.get("statement_id")
    print(f"Databricks query submitted. Statement ID: {statement_id}. Initial state: {result.get('status', {}).get('state')}")
    while result.get("status", {}).get("state") in ["PENDING", "RUNNING"]:
        print(f"Databricks query state is {result.get('status', {}).get('state')}... waiting 2 seconds.")
        time.sleep(2)
        poll_req = urllib.request.Request(
            f"{workspace}/api/2.0/sql/statements/{statement_id}",
            headers={"Authorization": f"Bearer {token}"},
            method="GET",
        )
        result = _urlopen_json(poll_req, timeout=30)
            
    if result.get("status", {}).get("state") != "SUCCEEDED":
        raise Exception(f"Databricks SQL error: {result.get('status')}")
        
    cols = [c["name"] for c in result["manifest"]["schema"]["columns"]]
    rows = result.get("result", {}).get("data_array", [])
    
    df = pd.DataFrame([dict(zip(cols, row)) for row in rows])
    return df
