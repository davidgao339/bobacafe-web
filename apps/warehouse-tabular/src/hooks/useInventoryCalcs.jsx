import { useMemo } from 'react'
import { useConfig } from '../context/ConfigContext'
import { roundOrderQty } from '@inventory/utils/productTypes'

// Thin adapter over Databricks views (view_whs_stock + view_stock_stats).
// All factual accounting (WHS production consumption, store POS sales,
// audits, POs, transfers, variance) lives in SQL; the client only applies
// interactive PO horizon/buffer sliders and pack-size rounding.
export function useCalcs() {
  const { config, data, stores, lhBalancesByStore, lhStats } = useConfig()

  return useMemo(() => {
    const { ingredients, recipes } = config
    const r1 = n => Math.round(n * 10) / 10
    const num = v => (v != null && Number.isFinite(Number(v)) ? Number(v) : 0)

    const lastAudits = {}
    const storeVarWindows = {}
    for (const store of stores) {
      const sorted = [...data.audits]
        .filter(a => a.store === store)
        .sort((a, b) => b.date.localeCompare(a.date))
      lastAudits[store] = sorted[0] ?? null
      storeVarWindows[store] = sorted.length >= 2 ? { opening: sorted[1], closing: sorted[0] } : null
    }

    const stats = (store, id) => lhStats?.[store]?.[id] ?? null

    // Downstream store daily demand across all non-Warehouse stores in view_stock_stats
    const sumStoreDailyAvg = (id) => {
      if (!lhStats) return 0
      let total = 0
      for (const [stName, stRows] of Object.entries(lhStats)) {
        if (stName === 'Warehouse') continue
        const row = stRows?.[id]
        if (row?.consumed_14d != null) total += Math.max(0, num(row.consumed_14d) / 14)
        else if (row?.daily_avg != null) total += Math.max(0, num(row.daily_avg))
      }
      return total
    }

    const getLastAudit = (store) => lastAudits[store] ?? null
    const getVarianceWindow = (store) => storeVarWindows[store] ?? null
    const getIngredientVarianceWindow = (store, id) => {
      const s = stats(store, id)
      if (!s || s.prev_audit_count == null) return null
      return {
        opening: { date: s.prev_audit_date, counts: { [id]: num(s.prev_audit_count) } },
        closing: { date: s.last_audit_date, counts: { [id]: num(s.last_audit_count) } },
      }
    }

    const estimateCurrentStock = (store, id) => {
      const viewed = lhBalancesByStore?.[store]?.[id]
      if (viewed != null) return r1(num(viewed))
      const s = stats(store, id)
      return s?.current_on_hand != null ? r1(num(s.current_on_hand)) : 0
    }

    const getDailyAvgExact = (store, id) => {
      const s = stats(store, id)
      const direct = s?.consumed_14d != null
        ? Math.max(0, num(s.consumed_14d) / 14)
        : (s?.daily_avg != null ? Math.max(0, num(s.daily_avg)) : 0)
      if (store === 'Warehouse') return Math.max(direct, sumStoreDailyAvg(id))
      return direct
    }

    const getDailyAvg = (store, id) => r1(getDailyAvgExact(store, id))

    const getConsumed7d = (store, id) => r1(getDailyAvgExact(store, id) * 7)
    const getSalesConsumption = (store, id) => r1(num(stats(store, id)?.sales_consumption_window))
    const getDirectConsumption = (store, id) => r1(num(stats(store, id)?.direct_consumption_window))
    const getAdjDelta = (store, id) => r1(num(stats(store, id)?.adj_delta_window))

    const getOrderQty = (store, id, days = 7, bufferPct = 5) => {
      const ing = ingredients.find(i => i.id === id)
      const s = stats(store, id)
      if (store !== 'Warehouse' && days === 14 && bufferPct === 5 && s?.order_qty_raw != null) {
        return roundOrderQty(num(s.order_qty_raw), ing)
      }
      const daily = getDailyAvgExact(store, id)
      const consumedPeriod = (store !== 'Warehouse' && days === 14 && s?.consumed_14d != null)
        ? num(s.consumed_14d)
        : daily * days
      const onHand = (store !== 'Warehouse' && s?.current_on_hand != null)
        ? num(s.current_on_hand)
        : estimateCurrentStock(store, id)
      return roundOrderQty(consumedPeriod * (1 + bufferPct / 100) - onHand, ing)
    }

    const isLowStock = (store, id) => estimateCurrentStock(store, id) < getDailyAvg(store, id) * 3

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
      const recipe = recipes[product]
      if (!recipe) return []
      return Object.entries(recipe).map(([id, amt]) => ({ ingredientId: Number(id), amount: r1(quantity * amt) }))
    }

    const getOpeningStock = (store, id) => num(stats(store, id)?.prev_audit_count)
    const getClosingStock = (store, id) => num(stats(store, id)?.last_audit_count)
    const getActualConsumed = (store, id) => {
      const v = stats(store, id)?.actual_consumed
      return v != null ? r1(num(v)) : null
    }
    const getUnexplainedVariance = (store, id) => {
      const v = stats(store, id)?.unexplained_variance
      return v != null ? r1(num(v)) : null
    }
    const getVariancePct = (store, id) => num(stats(store, id)?.variance_pct)

    return {
      getSalesConsumption, getDirectConsumption, getConsumed7d, getAdjDelta,
      getOrderQty, estimateCurrentStock, getDailyAvg, isLowStock, getLowStockAlerts,
      getSaleIngredientImpact, getOpeningStock, getClosingStock,
      getActualConsumed, getUnexplainedVariance, getVariancePct,
      getVarianceWindow, getIngredientVarianceWindow, getLastAudit,
    }
  }, [config, data.audits, stores, lhBalancesByStore, lhStats])
}
