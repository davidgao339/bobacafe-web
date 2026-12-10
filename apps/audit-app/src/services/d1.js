// Lakehouse Client & Relational Audit API (via Cloudflare Proxy /lh/sql & /lh/audit)

const isDevDeploy = typeof window !== 'undefined' && (
  window.location.hostname.startsWith('dev.') ||
  window.location.hostname === 'localhost' ||
  window.location.hostname === '127.0.0.1'
);

const BACKUP_BASE = isDevDeploy
  ? 'https://bobacafe-proxy-dev.davidgao734.workers.dev'
  : 'https://bobacafe-proxy.davidgao734.workers.dev';

const LH_SCHEMA = 'workspace.inventory_tabular';
const T = (table) => `${LH_SCHEMA}.${table}`;
const esc = (s) => String(s ?? '').replace(/'/g, "''");

const NUMERIC_TYPES = new Set(['INT', 'INTEGER', 'BIGINT', 'LONG', 'SHORT', 'TINYINT', 'DOUBLE', 'FLOAT', 'DECIMAL']);

function coerceCell(val, typeName) {
  if (val === null || val === undefined) return null;
  if (NUMERIC_TYPES.has(typeName)) {
    const n = Number(val);
    return Number.isNaN(n) ? val : n;
  }
  if (typeName === 'BOOLEAN') {
    return val === true || val === 'true' || val === '1' || val === 1;
  }
  return val;
}

export async function queryLh(sql, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const resp = await fetch(`${BACKUP_BASE}/lh/sql`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ statement: sql }),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        let errMsg = text;
        try {
          const parsed = JSON.parse(text);
          errMsg = parsed.error || parsed.message || text;
        } catch {}
        throw new Error(`Lakehouse Error (${resp.status}): ${errMsg}`);
      }
      const data = await resp.json();
      const payload = data.results?.[0] || data;
      if (payload.status?.state && payload.status.state !== 'SUCCEEDED') {
        throw new Error(payload.status?.error?.message || `Lakehouse query ${payload.status.state}`);
      }
      const cols = payload.manifest?.schema?.columns || [];
      return (payload.result?.data_array || []).map(row =>
        Object.fromEntries(cols.map((c, idx) => [c.name, coerceCell(row[idx], c.type_name)]))
      );
    } catch (err) {
      if (attempt === retries) throw err;
      await new Promise(r => setTimeout(r, 1200 * (attempt + 1)));
    }
  }
}

// ─── STORES & INGREDIENTS ────────────────────────────────────────────────────

export async function fetchStores() {
  const sql = `
    SELECT store_id, store_code, store_name, store_name_en, city, store_type, is_active
    FROM ${T('dim_stores')}
    ORDER BY store_id ASC
  `;
  const rows = await queryLh(sql);
  return rows.filter(s => s.is_active === true || s.is_active === 1 || s.is_active === 'true' || s.is_active === '1');
}

export async function fetchIngredients() {
  const sql = `
    SELECT ingredient_id, ingredient_name, unit, product_type, supplier_name, item_class
    FROM ${T('dim_ingredients')}
    WHERE COALESCE(is_hidden, false) = false
      AND (
        item_class IN ('finished', 'intermediate', 'store_only', 'dual_use')
        OR (item_class IS NULL AND COALESCE(is_warehouse_only, false) = false)
      )
    ORDER BY product_type ASC, ingredient_name ASC
  `;
  return await queryLh(sql);
}

// ─── LAST AUDIT BASELINE ─────────────────────────────────────────────────────

export async function fetchLatestStoreAudit(storeId) {
  const sql = `
    WITH latest_header AS (
      SELECT audit_id, audit_date, audit_timestamp
      FROM ${T('fact_audit_headers')}
      WHERE store_id = ${Number(storeId)} AND status = 'approved'
      ORDER BY audit_date DESC, audit_timestamp DESC
      LIMIT 1
    )
    SELECT h.audit_id, CAST(h.audit_date AS STRING) AS audit_date, h.audit_timestamp, c.ingredient_id, c.count_quantity
    FROM latest_header h
    JOIN ${T('fact_audit_counts')} c ON h.audit_id = c.audit_id
  `;
  const rows = await queryLh(sql);
  const map = {};
  let auditDate = null;
  for (const r of rows) {
    map[r.ingredient_id] = r.count_quantity;
    auditDate = r.audit_date;
  }
  return { lastDate: auditDate, counts: map };
}

export async function fetchAuditForStoreAndDate(storeId, auditDate) {
  const sql = `
    SELECT audit_id, store_id, store_code, CAST(audit_date AS STRING) AS audit_date, audit_timestamp, status
    FROM ${T('fact_audit_headers')}
    WHERE store_id = ${Number(storeId)} AND CAST(audit_date AS STRING) = '${esc(auditDate)}'
    ORDER BY audit_timestamp DESC
    LIMIT 1
  `;
  const rows = await queryLh(sql);
  if (rows.length === 0) return null;

  const details = await fetchAuditDetails(rows[0].audit_id);
  const countsMap = {};
  for (const d of details) {
    countsMap[d.ingredient_id] = d.count_quantity;
  }
  return { header: rows[0], counts: countsMap };
}

// ─── DATE GUARDRAILS (blind-count safe: dates only, never counts) ────────────

export async function fetchLatestStoreAuditDate(storeId) {
  const sql = `
    SELECT CAST(audit_date AS STRING) AS audit_date
    FROM ${T('fact_audit_headers')}
    WHERE store_id = ${Number(storeId)} AND status = 'approved'
    ORDER BY audit_date DESC, audit_timestamp DESC
    LIMIT 1
  `;
  const rows = await queryLh(sql);
  return rows.length > 0 ? rows[0].audit_date : null;
}

export async function fetchLatestAuditDates() {
  const sql = `
    SELECT store_id, CAST(MAX(audit_date) AS STRING) AS last_date
    FROM ${T('fact_audit_headers')}
    WHERE status = 'approved'
    GROUP BY store_id
  `;
  const rows = await queryLh(sql);
  const map = {};
  for (const r of rows) map[r.store_id] = r.last_date;
  return map;
}

// ─── LAKEHOUSE AUDIT WRITE (via proxy worker /lh/audit) ──────────────────────

export async function pushAuditToLakehouse(entries) {
  const resp = await fetch(`${BACKUP_BASE}/lh/audit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(entries),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`Lakehouse write error (${resp.status}): ${text.slice(0, 200)}`);
  }
  return true;
}

// ─── SAVE AUDIT (LAKEHOUSE PRIMARY) ──────────────────────────────────────────

export async function saveAudit({ auditId, storeId, storeCode, storeName, auditDate, auditTimestamp, status = 'approved', counts, ingredientNames = {} }) {
  let id = auditId;
  if (!id) {
    const code = storeCode || 'AUD';
    const prefix = `${code}-`;
    const res = await queryLh(
      `SELECT MAX(TRY_CAST(SUBSTRING(audit_id, ${prefix.length + 1}) AS INT)) AS max_num
       FROM ${T('fact_audit_headers')}
       WHERE audit_id LIKE '${esc(prefix)}%'`
    );
    const nextNum = (res.length > 0 && res[0].max_num != null) ? Number(res[0].max_num) + 1 : 1;
    id = `${prefix}${String(nextNum).padStart(3, '0')}`;
  }

  const timestamp = auditTimestamp || new Date().toISOString();

  const activeEntries = Object.entries(counts)
    .filter(([_, qty]) => qty !== '' && qty !== null && qty !== undefined && !isNaN(parseFloat(qty)))
    .map(([ingId, qty]) => {
      const numericId = parseInt(ingId, 10);
      return {
        ingredientId: numericId,
        name: ingredientNames[numericId] || '',
        qty: parseFloat(qty),
      };
    });

  await pushAuditToLakehouse({
    audits: [{
      auditId: id,
      storeId,
      storeCode,
      date: auditDate,
      ts: timestamp,
      status,
      counts: activeEntries,
    }],
  });

  return { id, storeId, storeCode, auditDate, status };
}

// ─── AUDIT HISTORY ───────────────────────────────────────────────────────────

export async function fetchAuditHistory(storeId = null, limit = 50) {
  const whereClause = storeId ? `WHERE store_id = ${Number(storeId)}` : '';
  const sql = `
    WITH recent_headers AS (
      SELECT audit_id, store_id, store_code, audit_date, audit_timestamp, status
      FROM ${T('fact_audit_headers')}
      ${whereClause}
      ORDER BY audit_date DESC, audit_timestamp DESC
      LIMIT ${Number(limit)}
    )
    SELECT
        h.audit_id,
        h.store_id,
        h.store_code,
        COALESCE(s.store_name, h.store_code) AS store_name,
        CAST(h.audit_date AS STRING) AS audit_date,
        h.audit_timestamp,
        h.status,
        COUNT(c.ingredient_id) AS items_counted,
        ROUND(SUM(c.count_quantity), 1) AS total_units
    FROM recent_headers h
    LEFT JOIN ${T('dim_stores')} s ON h.store_id = s.store_id
    LEFT JOIN ${T('fact_audit_counts')} c ON h.audit_id = c.audit_id
    GROUP BY h.audit_id, h.store_id, h.store_code, s.store_name, h.audit_date, h.audit_timestamp, h.status
    ORDER BY h.audit_date DESC, h.audit_timestamp DESC
  `;
  return await queryLh(sql);
}

export async function fetchAuditDetails(auditId) {
  const sql = `
    SELECT
        c.ingredient_id,
        COALESCE(i.ingredient_name, c.ingredient_name) AS ingredient_name,
        COALESCE(i.unit, '') AS unit,
        COALESCE(i.product_type, 'other') AS product_type,
        c.count_quantity
    FROM ${T('fact_audit_counts')} c
    LEFT JOIN ${T('dim_ingredients')} i ON c.ingredient_id = i.ingredient_id
    WHERE c.audit_id = '${esc(auditId)}'
    ORDER BY COALESCE(i.ingredient_name, c.ingredient_name) ASC
  `;
  return await queryLh(sql);
}

export async function updateAuditStatus(auditId, status) {
  await pushAuditToLakehouse({ statusUpdates: [{ auditId, status }] });
}

export async function deleteAudit(auditId) {
  await pushAuditToLakehouse({ deletes: [auditId] });
}
