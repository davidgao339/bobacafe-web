import { createContext, useContext, useMemo, useState, useCallback, useEffect, useRef } from 'react'
import { stores as STORES } from '../data/fakeData'
import { fetchDatabricksSales, queryD1 } from '../services/api'
import { runLhSql, fetchRetailRecipesLh, lhRecipeReplaceRetail, lhRecipeDeleteRetail } from '../services/databricks'
import { useCalcs } from '../hooks/useInventoryCalcs'
import SyncErrorToast from '../components/SyncErrorToast'

const SALES_CACHE_KEY       = 'bobacafe_sales_cache_v2'
const SETTINGS_KEY          = 'bobacafe_settings'
const SUPPRESSED_STORES_KEY = 'bobacafe_suppressed_stores'

// ─── Config defaults ──────────────────────────────────────────────────────────

export const DEFAULT_INGREDIENTS = []
export const DEFAULT_RECIPES = {}

// Fire-and-forget lakehouse push. Failures raise the in-app SyncErrorToast
// alarm (channel 'lakehouse') with a Retry button.
function lhPush(settings, sqls) {
  if (!settings?.token || !settings?.warehouseId || !sqls?.length) return
  const run = () => sqls.reduce((p, s) => p.then(() => runLhSql(settings.token, settings.warehouseId, s)), Promise.resolve())
  run().catch(err => {
    console.error('LH push failed:', err)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('d1-sync-error', {
        detail: {
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          channel: 'lakehouse',
          sql: sqls.join(';\n'),
          message: err?.message || String(err),
          timestamp: new Date().toLocaleTimeString(),
          retry: run,
        },
      }))
    }
  })
}

// Group raw LH retail recipe rows into the app's {recipes, hiddenRecipes} shape.
function groupRetailRecipes(rows) {
  const recipes = {}
  const hiddenRecipes = {}
  for (const r of rows) {
    const key = r.recipe_product_name
    if (!recipes[key]) recipes[key] = {}
    recipes[key][r.ingredient_id] = Number(r.amount_per_serving) || 0
    if (r.is_hidden) hiddenRecipes[key] = true
  }
  return { recipes, hiddenRecipes }
}

// ─── Operational data defaults ────────────────────────────────────────────────

export const DEFAULT_DATA = {
  audits: [],
  transactions: [],
  purchaseOrders: [],
  _nextAuditId: 1,
  _nextTxId:    1,
  _nextPoId:    1,
}

// ─── Sales row normaliser ─────────────────────────────────────────────────────

function extractTime(dtStr) {
  if (!dtStr) return ''
  const m = String(dtStr).match(/(\d{1,2}:\d{2}(?::\d{2})?)/)
  return m ? m[1] : ''
}

function extractHour(dtStr) {
  if (!dtStr) return null
  const m = String(dtStr).match(/(?:[T\s]|^)(\d{1,2}):/)
  return m ? parseInt(m[1], 10) : null
}

function rowsToSales(rows) {
  return rows
    .map(r => ({ ...r, store: r.store ?? r.store_name }))
    .filter(r => STORES.includes(r.store))
    .map((r, i) => {
      const timeStr = r.time || extractTime(r.datetime)
      const hourVal = r.hour != null ? Number(r.hour) : extractHour(r.datetime || timeStr)
      return {
        id: i + 1,
        store: r.store,
        product: r.product,
        date: r.date,
        datetime: r.datetime || null,
        time: timeStr || null,
        hour: hourVal,
        quantity: Math.round(parseFloat(r.qty ?? r.quantity ?? 0)),
      }
    })
    .sort((a, b) => {
      if (b.date !== a.date) return b.date.localeCompare(a.date)
      if (b.time && a.time) return b.time.localeCompare(a.time)
      return 0
    })
}

// ─── localStorage helpers ─────────────────────────────────────────────────────

function loadFromStorage(key) {
  try { return JSON.parse(localStorage.getItem(key)) } catch { return null }
}
function saveToStorage(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)) } catch {}
}

// ─── IndexedDB helpers (for large data like sales cache) ───────────────

const DB_NAME = 'bobacafe_db'
const STORE_NAME = 'cache'

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE_NAME)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function idbGet(key) {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly')
    const req = tx.objectStore(STORE_NAME).get(key)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function idbSet(key, val) {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const req = tx.objectStore(STORE_NAME).put(val, key)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

async function idbRemove(key) {
  const db = await openDB()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const req = tx.objectStore(STORE_NAME).delete(key)
    req.onsuccess = () => resolve()
    req.onerror = () => reject(req.error)
  })
}

// ─── Context ──────────────────────────────────────────────────────────────────

const ConfigContext = createContext(null)

export function ConfigProvider({ children }) {
  // Initialize with empty defaults, will populate from D1
  const [config, setConfigState] = useState({ ingredients: DEFAULT_INGREDIENTS, recipes: DEFAULT_RECIPES, hiddenRecipes: {}, suppliers: [], _nextIngId: 1, _nextSupplierId: 1 })
  const [data, setDataState] = useState(DEFAULT_DATA)
  
  const [isD1Loaded, setIsD1Loaded] = useState(false)
  const [salesCache, setSalesCacheState] = useState(null)
  const [settings, setSettingsState] = useState(() => {
    const stored = loadFromStorage(SETTINGS_KEY) ?? {}
    return { token: '', warehouseId: '', ozonMappings: {}, ...stored }
  })
  const [stores, setStoresState] = useState(() => STORES)
  const [suppressedStores, setSuppressedStores] = useState(() => loadFromStorage(SUPPRESSED_STORES_KEY) ?? [])

  // ─── D1 Data Loading ────────────────────────────────────────────────────────
  useEffect(() => {
    async function loadFromD1() {
      try {
        const [ingRes, suppRes, txRes, poRes, audRes] = await Promise.all([
          queryD1('SELECT * FROM ingredients'),
          queryD1('SELECT * FROM suppliers'),
          queryD1('SELECT * FROM transactions'),
          queryD1('SELECT * FROM purchase_orders'),
          queryD1('SELECT * FROM audits')
        ])

        // Recipes are LH-only: read fact_recipe_ingredients (retail) straight
        // from the lakehouse. No LH credentials yet → start with an empty book.
        let recRows = []
        if (settings?.token && settings?.warehouseId) {
          try {
            recRows = await fetchRetailRecipesLh(settings.token, settings.warehouseId)
          } catch (e) {
            console.error('LH recipe load failed:', e)
          }
        }
        const { recipes: groupedRecipes, hiddenRecipes: groupedHidden } = groupRetailRecipes(recRows)

        setConfigState({
          ingredients: ingRes.map(i => ({ ...i, hidden: Boolean(i.hidden), warehouseOnly: Boolean(i.warehouseOnly) })),
          recipes: groupedRecipes,
          hiddenRecipes: groupedHidden,
          suppliers: suppRes,
          _nextIngId: Math.max(0, ...ingRes.map(i => i.id)) + 1,
          _nextSupplierId: Math.max(0, ...suppRes.map(s => s.id)) + 1,
        })
        
        setDataState({
          transactions: txRes,
          purchaseOrders: poRes.map(po => {
            let parsedLines = [];
            let parsedCustomLines = [];
            try {
              const parsed = JSON.parse(po.lines || '[]');
              if (Array.isArray(parsed)) {
                parsedLines = parsed;
              } else if (parsed && typeof parsed === 'object') {
                parsedLines = parsed.regular || [];
                parsedCustomLines = parsed.custom || [];
              }
            } catch (e) {
              console.error(e);
            }
            return {
              ...po, 
              lines: parsedLines,
              customLines: parsedCustomLines,
              receivedDate: po.receivedAt ? po.receivedAt.split('T')[0] : null,
              isOzon: po.id.startsWith('OZON-')
            };
          }),
          audits: audRes.map(a => ({...a, status: a.status || 'approved', counts: JSON.parse(a.counts)})),
          _nextTxId: Math.max(0, ...txRes.map(t => parseInt(t.id.replace('T-', '')) || 0)) + 1,
          _nextPoId: Math.max(0, ...poRes.map(p => parseInt(p.id.replace('PO-', '').replace('TR-', '').replace('OZON-', '')) || 0)) + 1,
          _nextAuditId: Math.max(0, ...audRes.map(a => parseInt(a.id.replace('A-', '')) || 0)) + 1,
        })
        
        setIsD1Loaded(true)
      } catch (err) {
        console.error("Failed to load from D1:", err)
        alert(`Could not load database. Running empty. Error: ${err.message}`)
        setIsD1Loaded(true)
      }
    }
    loadFromD1()
  }, [])

  // Async load sales cache from IDB
  useEffect(() => {
    async function initSalesCache() {
      try {
        let cache = await idbGet(SALES_CACHE_KEY)
        if (!cache) {
          cache = loadFromStorage(SALES_CACHE_KEY)
          if (cache) {
            await idbSet(SALES_CACHE_KEY, cache)
            localStorage.removeItem(SALES_CACHE_KEY)
          }
        }
        if (cache) setSalesCacheState(cache)
      } catch (err) {
        console.error('Failed to load sales cache from IDB', err)
      }
    }
    initSalesCache()
  }, [])

  const saveSettings = useCallback((s) => {
    setSettingsState(prev => {
      const next = { ...prev, ...s }
      saveToStorage(SETTINGS_KEY, next)
      return next
    })
  }, [])

  const updateOzonMapping = useCallback((rawName, ingredientId, multiplier = null) => {
    setSettingsState(prev => {
      const next = { ...prev, ozonMappings: { ...(prev.ozonMappings || {}) } }
      if (multiplier !== null) {
        next.ozonMappings[rawName] = { id: ingredientId, multiplier }
      } else {
        next.ozonMappings[rawName] = ingredientId
      }
      saveToStorage(SETTINGS_KEY, next)
      return next
    })
  }, [])

  const clearSalesCache = useCallback(() => {
    setSalesCacheState(null)
    idbRemove(SALES_CACHE_KEY).catch(console.error)
  }, [])

  const toggleStoreVisibility = useCallback((store) => {
    setSuppressedStores(prev => {
      const next = prev.includes(store) ? prev.filter(s => s !== store) : [...prev, store]
      saveToStorage(SUPPRESSED_STORES_KEY, next)
      return next
    })
  }, [])

  const visibleStores = useMemo(() => {
    if (!stores || !suppressedStores) return stores || []
    return stores.filter(s => !suppressedStores.includes(s))
  }, [stores, suppressedStores])

  // ─── Operational data mutations (Optimistic + D1) ───────────────────────────

  const addAudit = useCallback((store, date, counts, timestamp, status = 'approved') => {
    return new Promise((resolve, reject) => {
      let dbPromise;
      setDataState(prev => {
        const existing = prev.audits.find(a => a.store === store && a.date === date)
        if (existing) {
          const mergedCounts = { ...existing.counts, ...counts };
          if (!dbPromise) {
            dbPromise = queryD1(`UPDATE audits SET counts = ?, timestamp = ?, status = ? WHERE id = ?`, [JSON.stringify(mergedCounts), timestamp || new Date().toISOString(), status, existing.id])
          }
          return {
            ...prev,
            audits: prev.audits.map(a => a.id === existing.id ? { ...a, status, counts: mergedCounts, ...(timestamp && { timestamp }) } : a),
          }
        }
        const id = `A-${String(prev._nextAuditId).padStart(3, '0')}`
        if (!dbPromise) {
          dbPromise = queryD1(`INSERT INTO audits (id, store, date, counts, timestamp, status) VALUES (?, ?, ?, ?, ?, ?)`, [id, store, date, JSON.stringify(counts), timestamp || new Date().toISOString(), status])
        }
        return { ...prev, audits: [...prev.audits, { id, store, date, counts, status, ...(timestamp && { timestamp }) }], _nextAuditId: prev._nextAuditId + 1 }
      })
      dbPromise.then(resolve).catch(reject)
    })
  }, [])

  const deleteAudit = useCallback((id) => {
    queryD1(`DELETE FROM audits WHERE id = ?`, [id]).catch(console.error)
    setDataState(prev => ({ ...prev, audits: prev.audits.filter(a => a.id !== id) }))
  }, [])

  const updateAudit = useCallback((id, counts) => {
    queryD1(`UPDATE audits SET counts = ? WHERE id = ?`, [JSON.stringify(counts), id]).catch(console.error)
    setDataState(prev => ({
      ...prev,
      audits: prev.audits.map(a => a.id === id ? { ...a, counts } : a),
    }))
  }, [])

  const updateAuditStatus = useCallback((id, status) => {
    queryD1(`UPDATE audits SET status = ? WHERE id = ?`, [status, id]).catch(console.error)
    setDataState(prev => ({
      ...prev,
      audits: prev.audits.map(a => a.id === id ? { ...a, status } : a),
    }))
  }, [])

  const addTransaction = useCallback((tx) => {
    setDataState(prev => {
      const id = `T-${String(prev._nextTxId).padStart(3, '0')}`
      const newTx = { id, ...tx, timestamp: tx.timestamp || new Date().toISOString() }
      queryD1(
        `INSERT INTO transactions (id, store, date, type, ingredientId, quantity, poId, reason, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [newTx.id, newTx.store, newTx.date, newTx.type, newTx.ingredientId, newTx.quantity, newTx.poId || null, newTx.reason || null, newTx.timestamp]
      ).catch(console.error)
      return { ...prev, transactions: [...prev.transactions, newTx], _nextTxId: prev._nextTxId + 1 }
    })
  }, [])

  const deleteTransaction = useCallback((id) => {
    setDataState(prev => {
      const tx = prev.transactions.find(t => t.id === id)
      const isPairedLeg = t => tx?.poId != null && t.poId === tx.poId && t.ingredientId === tx.ingredientId
      
      const toDelete = prev.transactions.filter(t => t.id === id || isPairedLeg(t))
      toDelete.forEach(d => queryD1(`DELETE FROM transactions WHERE id = ?`, [d.id]).catch(console.error))
      
      return { ...prev, transactions: prev.transactions.filter(t => t.id !== id && !isPairedLeg(t)) }
    })
  }, [])

  const addPurchaseOrder = useCallback((po) => {
    setDataState(prev => {
      queryD1(
        `INSERT INTO purchase_orders (id, store, status, receivedAt, createdDate, sentDate, fromLocation, toLocation, lines) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [po.id, po.store, po.status, po.receivedAt || null, po.createdDate || null, po.sentDate || null, po.fromLocation || null, po.toLocation || null, JSON.stringify({ regular: po.lines || [], custom: po.customLines || [] })]
      ).catch(console.error)
      return { ...prev, purchaseOrders: [po, ...prev.purchaseOrders], _nextPoId: prev._nextPoId + 1 }
    })
  }, [])

  const updatePurchaseOrder = useCallback((id, changes, logMsg) => {
    setDataState(prev => {
      const po = prev.purchaseOrders.find(p => p.id === id)
      if (!po) return prev

      const editHistory = logMsg 
        ? [...(po.editHistory || []), { date: new Date().toISOString(), msg: logMsg }]
        : po.editHistory

      const updatedPo = { ...po, ...changes, editHistory }
      
      queryD1(`UPDATE purchase_orders SET status = ?, receivedAt = ?, createdDate = ?, sentDate = ?, fromLocation = ?, toLocation = ?, lines = ? WHERE id = ?`, 
        [updatedPo.status, updatedPo.receivedAt || null, updatedPo.createdDate || null, updatedPo.sentDate || null, updatedPo.fromLocation || null, updatedPo.toLocation || null, JSON.stringify({ regular: updatedPo.lines || [], custom: updatedPo.customLines || [] }), id]).catch(console.error)

      let newTxns = prev.transactions
      let nextTxId = prev._nextTxId

      if (po.status === 'received') {
        const wasTransfer = po.fromLocation && po.toLocation
        const isTransfer = updatedPo.fromLocation && updatedPo.toLocation

        if (wasTransfer || isTransfer) {
          // Delete old transfer txns
          const oldTxns = newTxns.filter(t => t.poId === id)
          oldTxns.forEach(t => queryD1(`DELETE FROM transactions WHERE id = ?`, [t.id]).catch(console.error))
          
          newTxns = newTxns.filter(t => t.poId !== id)

          if (isTransfer) {
            updatedPo.lines.forEach(l => {
              const qty = l.received ?? l.ordered
              if (qty > 0) {
                const tx1 = { id: `T-${String(nextTxId++).padStart(3, '0')}`, ingredientId: l.ingredientId, store: updatedPo.fromLocation, date: updatedPo.receivedDate, type: 'adjustment', quantity: -qty, poId: id, timestamp: new Date().toISOString() }
                const tx2 = { id: `T-${String(nextTxId++).padStart(3, '0')}`, ingredientId: l.ingredientId, store: updatedPo.toLocation, date: updatedPo.receivedDate, type: 'adjustment', quantity: qty, poId: id, timestamp: new Date().toISOString() }
                
                queryD1(`INSERT INTO transactions (id, store, date, type, ingredientId, quantity, poId, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [tx1.id, tx1.store, tx1.date, tx1.type, tx1.ingredientId, tx1.quantity, tx1.poId, tx1.timestamp]).catch(console.error)
                queryD1(`INSERT INTO transactions (id, store, date, type, ingredientId, quantity, poId, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [tx2.id, tx2.store, tx2.date, tx2.type, tx2.ingredientId, tx2.quantity, tx2.poId, tx2.timestamp]).catch(console.error)
                
                newTxns.push(tx1, tx2)
              }
            })
          }
        }
      }

      return {
        ...prev,
        purchaseOrders: prev.purchaseOrders.map(p => p.id === id ? updatedPo : p),
        transactions: newTxns,
        _nextTxId: nextTxId,
      }
    })
  }, [])

  const deletePurchaseOrder = useCallback((id) => {
    queryD1(`DELETE FROM purchase_orders WHERE id = ?`, [id]).catch(console.error)
    queryD1(`DELETE FROM transactions WHERE poId = ?`, [id]).catch(console.error)
    
    setDataState(prev => ({
      ...prev,
      purchaseOrders: prev.purchaseOrders.filter(po => po.id !== id),
      transactions:   prev.transactions.filter(t => t.poId !== id),
    }))
  }, [])

  const updatePoReceivedDate = useCallback((id, receivedDate, receivedAt) => {
    queryD1(`UPDATE purchase_orders SET receivedAt = ? WHERE id = ?`, [receivedAt, id]).catch(console.error)
    queryD1(`UPDATE transactions SET date = ? WHERE poId = ?`, [receivedDate, id]).catch(console.error)
    
    setDataState(prev => ({
      ...prev,
      purchaseOrders: prev.purchaseOrders.map(po =>
        po.id === id ? { ...po, receivedDate, receivedAt } : po
      ),
      transactions: prev.transactions.map(t =>
        t.poId === id ? { ...t, date: receivedDate } : t
      ),
    }))
  }, [])

  const revertPoToSent = useCallback((id) => {
    queryD1(`UPDATE purchase_orders SET status = 'sent', receivedAt = NULL WHERE id = ?`, [id]).catch(console.error)
    queryD1(`DELETE FROM transactions WHERE poId = ?`, [id]).catch(console.error)
    
    setDataState(prev => ({
      ...prev,
      purchaseOrders: prev.purchaseOrders.map(po =>
        po.id === id ? { ...po, status: 'sent', receivedDate: null, receivedAt: undefined } : po
      ),
      transactions: prev.transactions.filter(t => t.poId !== id),
    }))
  }, [])
  
  // ─── Config mutations ───────────────────────────────────────────────────────
  
  const setConfig = useCallback((updater) => {
    setConfigState(prev => {
      const next = typeof updater === 'function' ? updater(prev) : updater
      
      // Compute delta for recipes — LH-only writes (retail facts, hidden flag
      // preserved). No D1 legacy `recipes` rows are maintained.
      if (next.recipes !== prev.recipes || next.hiddenRecipes !== prev.hiddenRecipes) {
        const nextProducts = new Set([...Object.keys(next.recipes || {}), ...Object.keys(next.hiddenRecipes || {})])
        const ingName = (ingId) => {
          const ing = next.ingredients?.find(i => String(i.id) === String(ingId))
          return ing?.name || `Item #${ingId}`
        }
        for (const product of nextProducts) {
          const mapping = next.recipes[product] || {}
          const hidden = next.hiddenRecipes?.[product] ? 1 : 0

          if (JSON.stringify(mapping) !== JSON.stringify(prev.recipes[product] || {}) || hidden !== (prev.hiddenRecipes?.[product] ? 1 : 0)) {
            lhPush(settings, lhRecipeReplaceRetail(product, Object.entries(mapping).map(([ingId, amt]) => ({ id: Number(ingId), name: ingName(ingId), amt: Number(amt) })), null, hidden))
          }
        }
        for (const product of Object.keys(prev.recipes)) {
          if (!nextProducts.has(product)) {
            lhPush(settings, [lhRecipeDeleteRetail(product)])
          }
        }
      }

      // Compute delta for ingredients
      if (next.ingredients !== prev.ingredients) {
        for (const ing of next.ingredients) {
          const oldIng = prev.ingredients.find(i => i.id === ing.id)
          if (!oldIng || JSON.stringify(oldIng) !== JSON.stringify(ing)) {
            queryD1(`INSERT OR REPLACE INTO ingredients (id, name, unit, productType, supplierId, hidden, warehouseOnly) VALUES (?, ?, ?, ?, ?, ?, ?)`, 
              [ing.id, ing.name, ing.unit, ing.productType || null, ing.supplierId || null, ing.hidden ? 1 : 0, ing.warehouseOnly ? 1 : 0]).catch(console.error)
          }
        }
        const nextIds = new Set(next.ingredients.map(i => i.id))
        for (const oldIng of prev.ingredients) {
          if (!nextIds.has(oldIng.id)) {
            queryD1(`DELETE FROM ingredients WHERE id = ?`, [oldIng.id]).catch(console.error)
          }
        }
      }
      
      return next
    })
  }, [])

  const refreshRecipes = useCallback(async () => {
    // Recipes are LH-only: refresh reads fact_recipe_ingredients (retail).
    if (!(settings?.token && settings?.warehouseId)) return
    try {
      const recRows = await fetchRetailRecipesLh(settings.token, settings.warehouseId)
      const { recipes, hiddenRecipes } = groupRetailRecipes(recRows)
      setConfigState(prev => ({ ...prev, recipes, hiddenRecipes }))
    } catch (err) {
      console.error('LH recipe refresh failed:', err)
    }
  }, [settings?.token, settings?.warehouseId])

  const addSupplier = useCallback((name) => {
    setConfigState(prev => {
      const id = prev._nextSupplierId ?? 1
      queryD1(`INSERT INTO suppliers (id, name) VALUES (?, ?)`, [id, name]).catch(console.error)
      return {
        ...prev,
        suppliers: [...(prev.suppliers ?? []), { id, name }],
        _nextSupplierId: id + 1,
      }
    })
  }, [])

  const updateSupplier = useCallback((id, name) => {
    queryD1(`UPDATE suppliers SET name = ? WHERE id = ?`, [name, id]).catch(console.error)
    setConfigState(prev => ({ ...prev, suppliers: (prev.suppliers ?? []).map(s => s.id === id ? { ...s, name } : s) }))
  }, [])

  const deleteSupplier = useCallback((id) => {
    queryD1(`DELETE FROM suppliers WHERE id = ?`, [id]).catch(console.error)
    queryD1(`UPDATE ingredients SET supplierId = NULL WHERE supplierId = ?`, [id]).catch(console.error)
    setConfigState(prev => ({
      ...prev,
      suppliers: (prev.suppliers ?? []).filter(s => s.id !== id),
      ingredients: prev.ingredients.map(i => i.supplierId === id ? { ...i, supplierId: null } : i),
    }))
  }, [])
  
  const setData = useCallback((updater) => {
    setDataState(updater)
  }, [])

  // ─── Sales — reactive to cache (set by refresh) ──────────────────────────────

  const { sales, posWaste, usingLiveData } = useMemo(() => {
    const rows = salesCache?.rows ?? null
    if (!rows || rows.length === 0) return { sales: [], posWaste: [], usingLiveData: false }
    const fiscalRows    = rows.filter(r => r.transaction_type !== 'Non-Fiscal')
    const nonFiscalRows = rows.filter(r => r.transaction_type === 'Non-Fiscal')
    return { sales: rowsToSales(fiscalRows), posWaste: rowsToSales(nonFiscalRows), usingLiveData: true }
  }, [salesCache])

  const today      = new Date().toISOString().slice(0, 10)
  const reportFrom = sales.length > 0 ? sales[sales.length - 1].date : today
  const reportTo   = sales.length > 0 ? sales[0].date               : today

  // ─── Databricks refresh ──────────────────────────────────────────────────────

  const refreshSales = useCallback(async (token, warehouseId, fromDate, toDate) => {
    const currentRows = salesCache?.rows ?? []

    if (!fromDate || !toDate) return { upToDate: true, throughDate: null }

    const newRows = await fetchDatabricksSales(token, warehouseId, fromDate, toDate)

    const uniqueStores = [...new Set(newRows.map(r => r.store))]
    if (uniqueStores.length > 0) {
      setStoresState(prev => {
        const merged = Array.from(new Set([...prev, ...uniqueStores]))
        return merged
      })
    }

    const keyOf = r => `${r.date}|${r.datetime ?? r.hour ?? ''}|${r.store}|${r.product}|${r.transaction_type}|${r.is_topping}`
    const map = new Map(currentRows.map(r => [keyOf(r), r]))
    newRows.forEach(r => map.set(keyOf(r), r))
    const merged = [...map.values()].sort((a, b) => (b.date > a.date ? 1 : -1))

    const newCache = { rows: merged, lastRefreshDate: toDate }
    setSalesCacheState(newCache)
    idbSet(SALES_CACHE_KEY, newCache).catch(console.error)

    return { upToDate: false, newRows: newRows.length, fromDate, toDate }
  }, [salesCache])

  const recalculateUsage = useCallback(async (fromDate, toDate, store = 'All') => {
    // 1. Refresh retail recipes from the lakehouse so current formulas are
    // fresh (recipes are LH-only; skipped when no credentials are set).
    if (settings?.token && settings?.warehouseId) {
      try {
        const recRows = await fetchRetailRecipesLh(settings.token, settings.warehouseId)
        const grouped = groupRetailRecipes(recRows)
        setConfigState(prev => ({ ...prev, recipes: grouped.recipes, hiddenRecipes: grouped.hiddenRecipes }))
      } catch (e) {
        console.error('LH recipe refresh failed:', e)
      }
    }

    // 2. Fetch fresh transactions from Databricks if token/warehouseId available
    let syncedDatabricks = false
    let newRowsCount = 0
    const token = settings.token?.trim()
    let warehouseId = settings.warehouseId?.trim()
    if (warehouseId) {
      const match = warehouseId.match(/(?:warehouses|endpoints)\/([a-zA-Z0-9]+)/) || warehouseId.match(/([a-fA-F0-9]{16})/)
      if (match) warehouseId = match[1]
    }

    let latestRows = salesCache?.rows ?? []
    if (token && warehouseId && fromDate && toDate) {
      try {
        const result = await refreshSales(token, warehouseId, fromDate, toDate)
        syncedDatabricks = true
        newRowsCount = result.newRows || 0
        const updatedCache = await idbGet(SALES_CACHE_KEY)
        if (updatedCache?.rows) {
          latestRows = updatedCache.rows
        }
      } catch (err) {
        console.warn('Databricks sync failed during recalculation, using cached data:', err)
      }
    }

    // 3. Filter target transactions within range
    const matchingRows = latestRows.filter(r => {
      if (store !== 'All' && (r.store ?? r.store_name) !== store) return false
      return r.date >= fromDate && r.date <= toDate
    })

    return {
      success: true,
      count: matchingRows.length,
      fromDate,
      toDate,
      syncedDatabricks,
      newRowsCount,
    }
  }, [settings, refreshSales, salesCache])

  // Removed cloud backups logic, D1 is now the source of truth
  const exportConfig = useCallback(() => {
    const blob = new Blob([JSON.stringify(config, null, 2)], { type: 'application/json' })
    const url  = URL.createObjectURL(blob)
    const a    = document.createElement('a')
    a.href = url; a.download = `inventory-config-${new Date().toISOString().slice(0, 10)}.json`
    a.click(); URL.revokeObjectURL(url)
  }, [config, settings])

  const importConfig = useCallback((file) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.onload = async (e) => {
        try {
          const parsed = JSON.parse(e.target.result)
          let nextConfig, nextData
          
          if (parsed.config && parsed.data) {
            nextConfig = parsed.config
            nextData = parsed.data
          } else if (parsed.ingredients && parsed.recipes) {
            nextConfig = parsed
            nextData = null
          } else {
            return reject(new Error('Invalid config file'))
          }

          // Generate next IDs
          const conf = {
            ingredients: nextConfig.ingredients || [],
            recipes: nextConfig.recipes || {},
            hiddenRecipes: nextConfig.hiddenRecipes || {},
            suppliers: nextConfig.suppliers || [],
            _nextIngId: Math.max(0, ...(nextConfig.ingredients || []).map(i => i.id)) + 1,
            _nextSupplierId: Math.max(0, ...(nextConfig.suppliers || []).map(s => s.id)) + 1,
          }

          // Sync Config to D1
          await queryD1(`DELETE FROM ingredients`)
          for (const ing of conf.ingredients) {
            await queryD1(`INSERT INTO ingredients (id, name, unit, productType, supplierId, hidden, warehouseOnly) VALUES (?, ?, ?, ?, ?, ?, ?)`, [ing.id, ing.name, ing.unit, ing.productType || null, ing.supplierId || null, ing.hidden ? 1 : 0, ing.warehouseOnly ? 1 : 0])
          }
          
          // Recipes are LH-only: push the imported retail book straight to the
          // lakehouse (idempotent replace per product). No D1 legacy writes.
          const importedIngName = (ingId) => {
            const ing = conf.ingredients.find(i => String(i.id) === String(ingId))
            return ing?.name || `Item #${ingId}`
          }
          const allProds = new Set([...Object.keys(conf.recipes || {}), ...Object.keys(conf.hiddenRecipes || {})])
          for (const product of allProds) {
            const mapping = conf.recipes[product] || {}
            const hidden = conf.hiddenRecipes[product] ? 1 : 0
            lhPush(settings, lhRecipeReplaceRetail(product, Object.entries(mapping).map(([ingId, amt]) => ({ id: Number(ingId), name: importedIngName(ingId), amt: Number(amt) })), null, hidden))
          }
          
          await queryD1(`DELETE FROM suppliers`)
          for (const supp of conf.suppliers) {
            await queryD1(`INSERT INTO suppliers (id, name) VALUES (?, ?)`, [supp.id, supp.name])
          }

          setConfigState(conf)

          // Sync Data to D1 if present
          if (nextData) {
            const d = {
              transactions: nextData.transactions || [],
              purchaseOrders: nextData.purchaseOrders || [],
              audits: nextData.audits || [],
            }
            d._nextTxId = Math.max(0, ...d.transactions.map(t => parseInt(t.id.replace('T-', '')) || 0)) + 1
            d._nextPoId = Math.max(0, ...d.purchaseOrders.map(p => parseInt(p.id.replace('PO-', '').replace('TR-', '').replace('OZON-', '')) || 0)) + 1
            d._nextAuditId = Math.max(0, ...d.audits.map(a => parseInt(a.id.replace('A-', '')) || 0)) + 1

            await queryD1(`DELETE FROM transactions`)
            for (const tx of d.transactions) {
              await queryD1(`INSERT INTO transactions (id, store, date, type, ingredientId, quantity, poId, reason, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, 
                [tx.id, tx.store, tx.date, tx.type, tx.ingredientId, tx.quantity, tx.poId || null, tx.reason || null, tx.timestamp || new Date().toISOString()])
            }

            await queryD1(`DELETE FROM purchase_orders`)
            for (const po of d.purchaseOrders) {
              await queryD1(`INSERT INTO purchase_orders (id, store, status, receivedAt, createdDate, sentDate, fromLocation, toLocation, lines) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, 
                [po.id, po.store, po.status, po.receivedAt || null, po.createdDate || null, po.sentDate || null, po.fromLocation || null, po.toLocation || null, JSON.stringify({ regular: po.lines || [], custom: po.customLines || [] })])
            }

            await queryD1(`DELETE FROM audits`)
            for (const audit of d.audits) {
              await queryD1(`INSERT INTO audits (id, store, date, counts, timestamp, status) VALUES (?, ?, ?, ?, ?, ?)`, 
                [audit.id, audit.store, audit.date, JSON.stringify(audit.counts || {}), audit.timestamp || new Date().toISOString(), audit.status || 'approved'])
            }

            setDataState(d)
          }
          
          // Import sales cache if present
          if (parsed.salesCache) {
            setSalesCacheState(parsed.salesCache)
            idbSet(SALES_CACHE_KEY, parsed.salesCache).catch(console.error)
          }

          resolve()
        } catch (err) { reject(err) }
      }
      reader.readAsText(file)
    })
  , [])

  // If not loaded, we can return null to avoid crashing child components that expect full data,
  // or return the context. For now, children expect data to be defined. It starts as DEFAULT_DATA.
  
  if (!isD1Loaded) {
    return <div className="flex h-screen items-center justify-center bg-gray-50"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600"></div></div>
  }

  return (
    <ConfigContext.Provider value={{
      config, setConfig, refreshRecipes,
      data, setData,
      addAudit, deleteAudit, updateAudit, updateAuditStatus, addTransaction, deleteTransaction,
      addPurchaseOrder, updatePurchaseOrder, deletePurchaseOrder, revertPoToSent, updatePoReceivedDate,
      sales, posWaste, usingLiveData, salesCache, clearSalesCache,
      stores, visibleStores, suppressedStores, toggleStoreVisibility,
      settings, saveSettings, updateOzonMapping, refreshSales, recalculateUsage,
      reportFrom, reportTo,
      exportConfig, importConfig,
      addSupplier, updateSupplier, deleteSupplier,
    }}>
      {children}
      <SyncErrorToast />
    </ConfigContext.Provider>
  )
}

export function useConfig() {
  return useContext(ConfigContext)
}

export { useCalcs }
