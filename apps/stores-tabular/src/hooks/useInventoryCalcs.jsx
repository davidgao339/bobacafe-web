import { useMemo } from 'react'
import { useConfig } from '../context/ConfigContext'
import { roundOrderQty } from '@inventory/utils/productTypes'

// POS history keeps old spellings (case, double spaces) that dim_product
// dedup folds away — resolve the sales recipe key case/format-insensitively
// so folded names still consume sales.
function normProductKey(name) {
  return String(name ?? '').toLowerCase().replace(/\s+/g, ' ').trim()
}

function salesRecipeFor(salesRecipes, product) {
  if (!product) return null
  const exact = salesRecipes[product]
  if (exact) return exact
  const key = normProductKey(product)
  for (const k of Object.keys(salesRecipes)) {
    if (normProductKey(k) === key) return salesRecipes[k]
  }
  return null
}

export function useCalcs() {
  const { config, sales, posWaste, data, stores, lhBalancesByStore, lhStats } = useConfig()

  return useMemo(() => {
    const { ingredients, recipes } = config
    // Retail (drink) recipes map POS product names → ingredient usage for
    // sales-based consumption. config.recipes holds only production (WHS-made)
    // recipes — used by getSaleIngredientImpact below, NOT by sales loops.
    const salesRecipes = config.salesRecipes ?? recipes
    const r1 = n => Math.round(n * 10) / 10

    // PRECOMPUTATION
    const ingVarWindows = {} 
    const storeVarWindows = {}
    const lastAudits = {}

    // Map product identity to finished ingredient for Path B (1 шт depletion per sale)
    const finishedIngByProduct = {}
    for (const ing of ingredients) {
      if (ing.itemClass === 'finished' || ing.item_class === 'finished') {
        // Match by ingredient id or ingredient name normalized
        finishedIngByProduct[normProductKey(ing.name)] = ing.id
      }
    }
    // Also match via dimProducts if available
    for (const dp of config.dimProducts || []) {
      const ing = ingredients.find(i => (i.itemClass === 'finished' || i.item_class === 'finished') && (
        (i.productId != null && Number(i.productId) === Number(dp.productId)) ||
        normProductKey(i.name) === normProductKey(dp.productRu)
      ))
      if (ing) {
        finishedIngByProduct[normProductKey(dp.productRu)] = ing.id
      }
    }
    
    const sortedAuditsByStore = {}
    for (const store of stores) {
      sortedAuditsByStore[store] = [...data.audits].filter(a => a.store === store).sort((a, b) => b.date.localeCompare(a.date))
      storeVarWindows[store] = sortedAuditsByStore[store].length >= 2 ? { opening: sortedAuditsByStore[store][1], closing: sortedAuditsByStore[store][0] } : null
      lastAudits[store] = sortedAuditsByStore[store][0] ?? null
      
      ingVarWindows[store] = {}
      for (const ing of ingredients) {
        const sorted = sortedAuditsByStore[store].filter(a => a.counts[ing.id] != null)
        ingVarWindows[store][ing.id] = sorted.length >= 2 ? { opening: sorted[1], closing: sorted[0] } : null
      }
    }

    const to7d = sales.length > 0 ? sales[0].date : new Date().toISOString().slice(0, 10)
    const cut = new Date(to7d + 'T12:00:00'); cut.setDate(cut.getDate() - 7)
    const from7d = cut.toISOString().slice(0, 10)

    const salesConsumption = {}
    const consumed7d = {}
    const salesSinceLastAudit = {}
    
    for (const store of stores) {
      salesConsumption[store] = {}
      consumed7d[store] = {}
      salesSinceLastAudit[store] = {}
      for (const ing of ingredients) {
        salesConsumption[store][ing.id] = 0
        consumed7d[store][ing.id] = 0
        salesSinceLastAudit[store][ing.id] = 0
      }
    }

    for (const s of [...sales, ...posWaste]) {
      const store = s.store
      const date = s.date
      const qty = s.quantity
      if (!stores.includes(store)) continue

      const recipe = salesRecipeFor(salesRecipes, s.product)
      // Path A: retail recipe expansion
      // Path B: finished good direct 1:1 depletion if no retail recipe
      let impacts = null
      if (recipe) {
        impacts = Object.entries(recipe).map(([ingId, amt]) => ({ ingId, amt: qty * amt }))
      } else {
        const finIngId = finishedIngByProduct[normProductKey(s.product)]
        if (finIngId) {
          impacts = [{ ingId: finIngId, amt: qty }]
        }
      }
      if (!impacts) continue

      for (const { ingId, amt } of impacts) {
        if (!salesConsumption[store] || salesConsumption[store][ingId] === undefined) continue

        const win = ingVarWindows[store]?.[ingId]
        const fromVar = win?.opening.date ?? ''
        const toVar = win?.closing.date ?? '9999-12-31'
        
        if (date > fromVar && date <= toVar) {
          salesConsumption[store][ingId] += amt
        }

        if (date > from7d && date <= to7d) {
          consumed7d[store][ingId] += amt
        }
        
        const lastIngAudit = sortedAuditsByStore[store]?.filter(a => a.counts[ingId] != null)[0]
        const cutAudit = lastIngAudit?.date ?? '0000-00-00'
        const cutTime = (lastIngAudit?.timestamp && lastIngAudit.timestamp.startsWith(cutAudit)) ? lastIngAudit.timestamp : `${cutAudit}T23:59:59`
        if (date >= cutAudit && `${date}T23:59:58` > cutTime) {
           salesSinceLastAudit[store][ingId] += amt
        }
      }
    }

    const directConsumption = {}
    const adjDelta = {}
    const txSinceLastAudit = {}
    const txConsumed7d = {}
    const transferNet = {}
    
    for (const store of stores) {
      directConsumption[store] = {}
      adjDelta[store] = {}
      txSinceLastAudit[store] = {}
      txConsumed7d[store] = {}
      transferNet[store] = {}
      for (const ing of ingredients) {
        directConsumption[store][ing.id] = 0
        adjDelta[store][ing.id] = 0
        txSinceLastAudit[store][ing.id] = 0
        txConsumed7d[store][ing.id] = 0
        transferNet[store][ing.id] = 0
      }
    }

    const getPoTime = (poId) => {
      const po = data.purchaseOrders.find(p => p.id === poId)
      return po?.receivedAt ?? (po?.receivedDate ? `${po.receivedDate}T12:00:00` : '2000-01-01T00:00:00')
    }

    for (const t of data.transactions) {
      const store = t.store
      const date = t.date
      const ingId = t.ingredientId
      const qty = t.quantity
      if (!stores.includes(store) || directConsumption[store][ingId] === undefined) continue
      
      const win = ingVarWindows[store]?.[ingId]
      const fromVar = win?.opening.date ?? ''
      const toVar = win?.closing.date ?? '9999-12-31'
      
      if (t.type !== 'adjustment') {
        if (date > fromVar && date <= toVar) {
          directConsumption[store][ingId] += qty
        }
        if (date > from7d && date <= to7d) {
          txConsumed7d[store][ingId] += qty
        }
      } else {
        if (!(qty < 0 && t.poId)) {
          if (date > fromVar && date <= toVar) {
            adjDelta[store][ingId] += qty
          }
        }
        if (t.poId) {
          if (date > fromVar && date <= toVar) {
            transferNet[store][ingId] += qty
          }
        }
      }
      
      const lastIngAudit = sortedAuditsByStore[store]?.filter(a => a.counts[ingId] != null)[0]
      const cutAudit = lastIngAudit?.date ?? '0000-00-00'
      const cutTime = (lastIngAudit?.timestamp && lastIngAudit.timestamp.startsWith(cutAudit)) ? lastIngAudit.timestamp : `${cutAudit}T23:59:59`
      if (date >= cutAudit) {
        let time = t.timestamp ? t.timestamp.replace(' ', 'T') : `${date}T12:00:00`
        if (t.type === 'adjustment' && t.poId) time = getPoTime(t.poId)
        if (time > cutTime) {
          txSinceLastAudit[store][ingId] += ((t.type === 'adjustment' || t.type === 'production') ? qty : -qty)
        }
      }
    }
    
    const poSinceLastAudit = {}
    const poInWindow = {}
    for (const store of stores) {
      poSinceLastAudit[store] = {}
      poInWindow[store] = {}
      for (const ing of ingredients) {
        poSinceLastAudit[store][ing.id] = 0
        poInWindow[store][ing.id] = 0
      }
    }
    
    for (const po of data.purchaseOrders) {
      if (po.status !== 'received' || (po.fromLocation && po.toLocation)) continue
      const store = po.store
      if (!stores.includes(store)) continue
      const poTime = po.receivedAt ?? (po.receivedDate ? `${po.receivedDate}T12:00:00` : '2000-01-01T00:00:00')
      
      const hasTx = data.transactions.some(t => t.poId === po.id)
      
      for (const l of po.lines) {
        const ingId = l.ingredientId
        if (poInWindow[store][ingId] === undefined) continue

        const win = ingVarWindows[store]?.[ingId]
        if (win && (po.receivedDate ?? '') > win.opening.date && (po.receivedDate ?? '') <= win.closing.date) {
          poInWindow[store][ingId] += (l.received ?? l.ordered ?? 0)
        }
        
        const lastIngAudit = sortedAuditsByStore[store]?.filter(a => a.counts[ingId] != null)[0]
        const cutAudit = lastIngAudit?.date ?? '0000-00-00'
        const cutTime = (lastIngAudit?.timestamp && lastIngAudit.timestamp.startsWith(cutAudit)) ? lastIngAudit.timestamp : `${cutAudit}T23:59:59`
        if (poTime > cutTime && !hasTx) {
          poSinceLastAudit[store][ingId] += (l.received ?? l.ordered ?? 0)
        }
      }
    }

    for (const store of stores) {
      for (const ing of ingredients) {
        salesConsumption[store][ing.id] = r1(salesConsumption[store][ing.id])
        consumed7d[store][ing.id] = r1(consumed7d[store][ing.id] + txConsumed7d[store][ing.id])
        salesSinceLastAudit[store][ing.id] = r1(salesSinceLastAudit[store][ing.id])
        directConsumption[store][ing.id] = r1(directConsumption[store][ing.id])
        adjDelta[store][ing.id] = r1(adjDelta[store][ing.id])
        txSinceLastAudit[store][ing.id] = r1(txSinceLastAudit[store][ing.id])
        poSinceLastAudit[store][ing.id] = r1(poSinceLastAudit[store][ing.id])
        poInWindow[store][ing.id] = r1(poInWindow[store][ing.id])
        transferNet[store][ing.id] = r1(transferNet[store][ing.id])
      }
    }

    // GETTERS (O(1))
    const getVarianceWindow = (store) => storeVarWindows[store]
    const getIngredientVarianceWindow = (store, ingredientId) => ingVarWindows[store]?.[ingredientId]
    const getLastAudit = (store) => lastAudits[store]
    
    const getSalesConsumption = (store, ingredientId) => salesConsumption[store]?.[ingredientId] || 0
    const getDirectConsumption = (store, ingredientId) => directConsumption[store]?.[ingredientId] || 0
    const getConsumed7d = (store, ingredientId) => consumed7d[store]?.[ingredientId] || 0
    const getAdjDelta = (store, ingredientId) => adjDelta[store]?.[ingredientId] || 0
    
    const estimateCurrentStock = (store, ingredientId) => {
      // View-prioritized: view_current_inventory (via lhBalancesByStore) is
      // the authoritative current on-hand (audit + movements - consumption,
      // maintained in the lakehouse). The local audit+tx+po calc below is
      // only a fallback for pairs the view doesn't cover.
      const viewed = lhBalancesByStore?.[store]?.[ingredientId]
      if (viewed != null) return r1(viewed)
      const lastIngAudit = sortedAuditsByStore[store]?.filter(a => a.counts[ingredientId] != null)[0]
      const base = lastIngAudit?.counts[ingredientId] ?? 0
      return r1(base - (salesSinceLastAudit[store]?.[ingredientId] || 0) + (txSinceLastAudit[store]?.[ingredientId] || 0) + (poSinceLastAudit[store]?.[ingredientId] || 0))
    }
    const getConsumedForDays = (store, ingredientId, days) => {
      // If we have lakehouse daily_avg for this pair, use it directly (validated product_id bridge)
      const statsRow = lhStats?.[store]?.[ingredientId]
      if (statsRow?.daily_avg != null) {
        return Math.max(0, r1(Number(statsRow.daily_avg) * days))
      }

      let total = 0
      const toDate = sales.length > 0 ? sales[0].date : new Date().toISOString().slice(0, 10)
      const cut = new Date(toDate + 'T12:00:00')
      cut.setDate(cut.getDate() - days)
      const fromDate = cut.toISOString().slice(0, 10)
      
      for (const s of [...sales, ...posWaste]) {
        if (s.store === store && s.date > fromDate && s.date <= toDate) {
          const recipe = salesRecipeFor(salesRecipes, s.product)
          if (recipe && recipe[ingredientId]) {
            total += s.quantity * recipe[ingredientId]
          } else {
            const finIngId = finishedIngByProduct[normProductKey(s.product)]
            if (finIngId === ingredientId) {
              total += s.quantity
            }
          }
        }
      }
      
      for (const t of data.transactions) {
        if (t.store === store && t.ingredientId === ingredientId && t.date > fromDate && t.date <= toDate && t.type !== 'adjustment') {
          total += t.quantity
        }
      }
      return Math.max(0, total)
    }

    const getDailyAvg = (store, ingredientId, days = 14) => {
      // View-prioritized: view_stock_stats serves daily_avg (validated
      // product_id sale bridge — catches spellings the name-keyed recipes map
      // drops). Local loop only for pairs the view doesn't cover / other spans.
      const statsRow = lhStats?.[store]?.[ingredientId]
      if (statsRow?.daily_avg != null) return Math.max(0, r1(Number(statsRow.daily_avg)))
      return Math.max(0, r1(getConsumedForDays(store, ingredientId, days) / days))
    }

    const isLowStock  = (store, ingredientId) => estimateCurrentStock(store, ingredientId) < getDailyAvg(store, ingredientId) * 3

    const getOrderQty = (store, ingredientId, days = 14, bufferPct = 5) => {
      const ing = ingredients.find(i => i.id === ingredientId)
      // View-prioritized: view_stock_stats.order_qty_raw (consumed_14d × 1.05 −
      // on-hand); the app keeps only the per-unit-type rounding.
      const statsRow = lhStats?.[store]?.[ingredientId]
      if (days === 14 && bufferPct === 5 && statsRow?.order_qty_raw != null) {
        return roundOrderQty(Number(statsRow.order_qty_raw), ing)
      }
      const consumedPeriod = (days === 14 && statsRow?.consumed_14d != null)
        ? Number(statsRow.consumed_14d)
        : (statsRow?.daily_avg != null
            ? Number(statsRow.daily_avg) * days
            : getConsumedForDays(store, ingredientId, days))
      const rawNeeded = consumedPeriod * (1 + bufferPct / 100) - estimateCurrentStock(store, ingredientId)
      return roundOrderQty(rawNeeded, ing)
    }

    const getLowStockAlerts = () => {
      const alerts = []
      for (const store of stores) {
        for (const p of ingredients) {
          if (isLowStock(store, p.id)) {
            const current = Math.max(0, estimateCurrentStock(store, p.id))
            const dailyAvg = getDailyAvg(store, p.id)
            alerts.push({ store, productId: p.id, product: p.name, unit: p.unit, current, daysLeft: dailyAvg > 0 ? r1(current / dailyAvg) : 0 })
          }
        }
      }
      return alerts
    }

    const getSaleIngredientImpact = (product, quantity) => {
      const recipe = recipes[product] ?? {}
      return ingredients.map(p => ({ ...p, consumed: r1(quantity * (recipe[p.id] ?? 0)) })).filter(p => p.consumed !== 0)
    }

    const getOpeningStock = (store, ingredientId) => { const win = getIngredientVarianceWindow(store, ingredientId); return win ? (win.opening.counts[ingredientId] ?? 0) : 0 }
    const getClosingStock = (store, ingredientId) => { const win = getIngredientVarianceWindow(store, ingredientId); return win ? (win.closing.counts[ingredientId] ?? 0) : 0 }
    
    const getActualConsumed = (store, ingredientId) => {
      const win = getIngredientVarianceWindow(store, ingredientId)
      if (!win) return null
      const opening = win.opening.counts[ingredientId]
      const closing = win.closing.counts[ingredientId]
      return r1(opening - closing + (poInWindow[store]?.[ingredientId] || 0) + (transferNet[store]?.[ingredientId] || 0))
    }
    
    const getUnexplainedVariance = (store, ingredientId) => {
      const actual = getActualConsumed(store, ingredientId)
      if (actual === null) return null
      return r1(actual - getSalesConsumption(store, ingredientId) - getDirectConsumption(store, ingredientId))
    }
    
    const getVariancePct = (store, ingredientId) => {
      const t = getSalesConsumption(store, ingredientId)
      return t <= 0 ? 0 : Math.round(getUnexplainedVariance(store, ingredientId) / t * 1000) / 10
    }

    return {
      getSalesConsumption, getDirectConsumption, getConsumed7d, getAdjDelta,
      getOrderQty, estimateCurrentStock, getDailyAvg, isLowStock, getLowStockAlerts,
      getSaleIngredientImpact, getOpeningStock, getClosingStock,
      getActualConsumed, getUnexplainedVariance, getVariancePct,
      getVarianceWindow, getIngredientVarianceWindow, getLastAudit,
    }
  }, [config, sales, data, lhBalancesByStore, lhStats])
}
