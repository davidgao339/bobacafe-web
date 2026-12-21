import { useState, useMemo, Fragment, useEffect } from 'react'
import { useSearchParams } from 'react-router-dom'
import { useConfig, useCalcs } from '../context/ConfigContext'
import { useLanguage } from '../context/LanguageContext'
import { getProductType } from '@inventory/utils/productTypes'
const r1 = n => Math.round(n * 10) / 10
const todayStr = () => new Date().toISOString().slice(0, 10)

export default function DailyLedger({ initialIngredientId }) {
  const { config, reportFrom, selectedStore, selectedStoreCode, lhBalances, lhLedgerCache, refreshLedgerStore } = useConfig()
  const calcs = useCalcs()
  const { t, lang } = useLanguage()
  const [searchParams, setSearchParams] = useSearchParams()

  const thirtyDaysAgo = () => {
    const d = new Date()
    d.setDate(d.getDate() - 30)
    return d.toISOString().slice(0, 10)
  }
  const [from,          setFrom]          = useState(() => (reportFrom && reportFrom !== todayStr()) ? reportFrom : thirtyDaysAgo())
  const [to,            setTo]            = useState(todayStr())
  const [selectedIdState, setSelectedIdState] = useState(() => {
    const id = searchParams.get('ingredientId')
    return id ? Number(id) : (initialIngredientId ?? null)
  })
  const [search,        setSearch]        = useState('')
  const [expandedDate,  setExpandedDate]  = useState(null)

  // ── Lakehouse daily ledger (store-wide cached view_ledger_daily) ───────────
  const storeLedger = selectedStoreCode ? lhLedgerCache?.[selectedStoreCode] : null
  const lhDailyLoading = Boolean(storeLedger?.loading)
  const lhDailyError = storeLedger?.error || null
  const lhDailyRows = (storeLedger?.byIngredient && selectedIdState != null)
    ? (storeLedger.byIngredient[String(selectedIdState)] ?? [])
    : null
  useEffect(() => {
    if (selectedStoreCode) refreshLedgerStore(selectedStoreCode)
  }, [selectedStoreCode, refreshLedgerStore])

  // Sync state to URL
  useEffect(() => {
    const urlId = searchParams.get('ingredientId')
    if (selectedIdState && String(selectedIdState) !== urlId) {
      setSearchParams({ ingredientId: selectedIdState }, { replace: true })
    } else if (!selectedIdState && urlId) {
      const newParams = new URLSearchParams(searchParams)
      newParams.delete('ingredientId')
      setSearchParams(newParams, { replace: true })
    }
  }, [selectedIdState, searchParams, setSearchParams])

  const selectedId = selectedIdState
  const setSelectedId = setSelectedIdState

  const today       = todayStr()

  // ── Left panel: current estimate per ingredient ───────────────────────────
  const listItems = useMemo(() => {
    const q = search.toLowerCase()
    const filtered = config.ingredients
      .filter(ing => !q || ing.name.toLowerCase().includes(q))
      .map(ing => {
        const lhRow = lhBalances?.[String(ing.id)]
        const estimate = lhRow ? Number(lhRow.current_on_hand) : calcs.estimateCurrentStock(selectedStore, ing.id)
        const ptObj = getProductType(ing)
        return {
          id: ing.id,
          name: ing.name,
          unit: ing.unit,
          estimate,
          productType: ptObj?.id || 'other',
          productTypeLabel: ptObj?.nameRu || ptObj?.name || 'Прочее',
        }
      })
    
    const groups = {}
    filtered.forEach(ing => {
      if (!groups[ing.productType]) groups[ing.productType] = []
      groups[ing.productType].push(ing)
    })
    return groups
  }, [config.ingredients, calcs, selectedStore, search, lhBalances])

  // ── Daily ledger rows (single store only) ─────────────────────────────────
  const { auditInfo, ledgerRows } = useMemo(() => {
    if (!selectedId) return { auditInfo: null, ledgerRows: [] }

    // ── Lakehouse path (authoritative): day rows from view_ledger_daily ──────
    if (lhDailyRows) {
      const lhRows = lhDailyRows
      if (lhRows.length === 0) return { auditInfo: null, ledgerRows: [] }

      // Reshape the view's rows to the renderer shape; details_json holds the
      // day's event lines exactly as the old client-side bucketing produced them.
      const allRows = lhRows.map(r => {
        let details = []
        try { details = JSON.parse(r.details_json || '[]') } catch { /* empty day */ }
        details = details.map(d => ({
          kind: d.kind,
          time: d.time,
          product: d.product,
          soldQty: d.sold_qty,
          consumed: d.consumed,
          qty: d.qty,
          poId: d.po_id,
          prodId: d.po_id,
          adjId: d.po_id,
          count: d.audit_count,
          adj: d.adj,
          baseline: d.is_anchor,
        }))
        const hasAudit    = details.some(d => d.kind === 'audit')
        const isAnchorDay = details.some(d => d.kind === 'audit' && d.baseline)
        return {
          date: r.date,
          usage: Number(r.day_usage) || 0,
          received: Number(r.day_received) || 0,
          transferOut: Number(r.day_transfer_out) || 0,
          transferIn: Number(r.day_transfer_in) || 0,
          // The view emits 0.0 on audit-free days; the UI distinguishes
          // "no audit that day" (null) from a real zero adjustment.
          auditAdj: hasAudit && !isAnchorDay ? Number(r.audit_adj) : null,
          baselineAudit: isAnchorDay,
          ending: Number(r.ending_balance) || 0,
          details,
          anchorDate: r.anchor_date,
          anchorCount: Number(r.anchor_count) || 0,
        }
      })

      // The view emits no row for event-less days; the UI always shows today.
      const todayRow = allRows.find(r => r.date === today)
      if (!todayRow && today >= allRows[0].anchorDate) {
        const lastRow = allRows[allRows.length - 1]
        allRows.push({
          date: today, usage: 0, received: 0, transferOut: 0, transferIn: 0,
          auditAdj: null, baselineAudit: false,
          ending: lastRow ? lastRow.ending : 0, details: [],
          anchorDate: lastRow?.anchorDate, anchorCount: lastRow?.anchorCount ?? 0,
        })
      }

      const anchor = allRows[0]
      const displayRows = allRows
        .filter(r =>
          r.date >= from && r.date <= to &&
          (r.usage !== 0 || r.details.length > 0 || r.received !== 0 || r.transferOut > 0 || r.transferIn > 0 || r.auditAdj !== null || r.baselineAudit || r.date === today)
        )
        .reverse()

      return {
        auditInfo: { date: anchor.anchorDate, base: anchor.anchorCount, isAssumed: false },
        ledgerRows: displayRows,
      }
    }

    return { auditInfo: null, ledgerRows: [] }
  }, [selectedId, from, to, today, lhDailyRows])

  const selectedIng = config.ingredients.find(i => i.id === selectedId)

  return (
    <div className="flex flex-col h-full overflow-hidden">

      {/* ── Header + filters ────────────────────────────────────────────────── */}
      <div className="px-4 md:px-8 pt-4 md:pt-8 pb-4 flex items-start justify-between flex-wrap gap-4 flex-shrink-0">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">{t('ledger.title')}</h1>
          <p className="text-sm text-gray-500 mt-0.5">{t('ledger.subtitle')}</p>
          <div className="mt-1 flex items-center gap-2">
            <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-xs font-medium w-fit ${lhDailyError ? 'bg-red-50 text-red-700 border border-red-200' : lhDailyLoading ? 'bg-blue-50 text-blue-700 border border-blue-200' : 'bg-emerald-50 text-emerald-700 border border-emerald-200'}`} title={lhDailyError || 'view_ledger_daily'}>
              <span className={`w-1.5 h-1.5 rounded-full ${lhDailyError ? 'bg-red-500' : lhDailyLoading ? 'bg-blue-500 animate-pulse' : 'bg-emerald-500'}`} />
              {lhDailyError ? 'Ошибка Lakehouse' : lhDailyLoading ? 'Загрузка…' : 'Lakehouse'}
            </span>
            {lhDailyError && (
              <button onClick={() => refreshLedgerStore(selectedStoreCode, true)} className="text-xs text-blue-600 hover:underline cursor-pointer">
                Повторить
              </button>
            )}
          </div>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <div className="flex items-center gap-2">
            <label className="text-xs font-medium text-gray-600">{t('common.from')}</label>
            <input type="date" value={from} onChange={e => setFrom(e.target.value)}
              className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
          <div className="flex items-center gap-2">
            <label className="text-xs font-medium text-gray-600">{t('common.to')}</label>
            <input type="date" value={to} onChange={e => setTo(e.target.value)}
              className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
        </div>
      </div>

      {/* ── Body ─────────────────────────────────────────────────────────────── */}
      <div className="flex flex-col md:flex-row flex-1 overflow-hidden px-4 md:px-8 pb-4 md:pb-8 gap-5 min-h-0">

        {/* Ingredient list */}
        <div className={`w-full md:w-60 flex-shrink-0 flex-col bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden h-64 md:h-auto ${selectedId ? 'hidden md:flex' : 'flex'}`}>
          <div className="p-2.5 border-b border-gray-100">
            <div className="relative">
              <svg className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-gray-400 pointer-events-none"
                fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z"/>
              </svg>
              <input type="text" placeholder={t('audit.filterPlaceholder')} value={search}
                onChange={e => setSearch(e.target.value)}
                className="w-full border border-gray-200 rounded-lg pl-8 pr-7 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500" />
              {search && (
                <button onClick={() => setSearch('')}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 text-xs">✕</button>
              )}
            </div>
          </div>
          <div className="flex px-3 py-1.5 border-b border-gray-100 text-xs text-gray-400 justify-between">
            <span>{t('common.ingredient')}</span>
            <span>{t('ledger.colCurrent')}</span>
          </div>
          <div className="flex-1 overflow-y-auto">
            {Object.entries(listItems).map(([pt, items]) => (
              <div key={pt}>
                <div className="bg-gray-100 px-3 py-1.5 border-y border-gray-200 sticky top-0 z-10 flex justify-between items-center">
                  <h3 className="text-[10px] font-bold text-gray-700 uppercase tracking-wider">
                    {items[0]?.productTypeLabel || pt}
                  </h3>
                </div>
                {items.map(ing => (
                  <button key={ing.id}
                    onClick={() => { setSelectedId(ing.id); setExpandedDate(null) }}
                    className={`w-full flex items-center justify-between px-3 py-2 border-b border-gray-50 last:border-0 transition-colors ${
                      selectedId === ing.id ? 'bg-blue-50' : 'hover:bg-gray-50'
                    }`}>
                    <span className={`text-left font-medium truncate flex-1 mr-2 text-xs ${selectedId === ing.id ? 'text-blue-700' : 'text-gray-700'}`}>
                      {ing.name}
                    </span>
                    <span className={`tabular-nums text-xs flex-shrink-0 ${selectedId === ing.id ? 'text-blue-500' : 'text-gray-400'}`}>
                      {ing.estimate !== 0 ? `${ing.estimate} ${ing.unit}` : '—'}
                    </span>
                  </button>
                ))}
              </div>
            ))}
          </div>
        </div>

        {/* Daily ledger */}
        <div className={`flex-1 overflow-y-auto min-w-0 ${selectedId ? 'flex' : 'hidden md:flex'} flex-col`}>
          {selectedId && (
            <button onClick={() => setSelectedId(null)} className="md:hidden mb-4 self-start text-gray-500 hover:text-gray-700 flex items-center gap-1 text-sm font-medium">
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7"/></svg>
              Back to List
            </button>
          )}
          {selectedId == null ? (
            <div className="h-full flex items-center justify-center">
              <p className="text-sm text-gray-400">{t('usage.selectIngredient')}</p>
            </div>
          ) : !storeLedger?.byIngredient && lhDailyLoading ? (
            <div className="bg-white rounded-xl border border-gray-200 shadow-sm px-6 py-10 text-center text-sm text-blue-600 flex items-center justify-center gap-2">
              <span className="w-2 h-2 rounded-full bg-blue-500 animate-pulse" />
              {lang === 'en' ? 'Loading ledger…' : 'Загрузка журнала…'}
            </div>
          ) : !auditInfo ? (
            <div className="bg-white rounded-xl border border-gray-200 shadow-sm px-6 py-10 text-center text-sm text-gray-400">
              {t('ledger.noAudit')}
            </div>
          ) : (
            <>
              <div className="flex items-baseline gap-3 mb-3">
                <h2 className="text-lg font-semibold text-gray-900">{selectedIng?.name}</h2>
                <span className="text-sm text-gray-400">{selectedIng?.unit}</span>
                <span className="text-xs text-gray-400 ml-auto">
                  {auditInfo.isAssumed ? t('ledger.noAudit') : t('ledger.auditBase', { date: auditInfo.date, base: auditInfo.base })}
                </span>
              </div>

              {ledgerRows.length === 0 ? (
                <div className="bg-white rounded-xl border border-gray-200 shadow-sm px-6 py-10 text-center text-sm text-gray-400 flex-shrink-0">
                  {t('ledger.noActivity')}
                </div>
              ) : (
                <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto flex-shrink-0">
                  <table className="w-full text-sm min-w-[600px]">
                    <thead>
                      <tr className="text-left text-xs text-gray-500 border-b border-gray-200 bg-gray-50">
                        <th className="px-5 py-3 font-medium">{t('common.date')}</th>
                        <th className="px-4 py-3 font-medium text-right">{t('ledger.colUsage')}</th>
                        <th className="px-4 py-3 font-medium text-right">{t('ledger.colTransferOut')}</th>
                        <th className="px-4 py-3 font-medium text-right">{t('ledger.colReceived')}</th>
                        <th className="px-4 py-3 font-medium text-right">{t('ledger.colAuditAdj')}</th>
                        <th className="px-4 py-3 font-medium text-right">{t('ledger.colEnding')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ledgerRows.map((row, i) => (
                        <Fragment key={row.date}>
                          <tr
                            onClick={() => row.details.length > 0 && setExpandedDate(d => d === row.date ? null : row.date)}
                            className={`border-b border-gray-50 transition-colors select-none ${
                              row.details.length > 0 ? 'cursor-pointer' : ''
                            } ${
                              expandedDate === row.date ? 'bg-blue-50' :
                              row.auditAdj !== null || row.baselineAudit ? 'bg-purple-50/40' :
                              row.date === today       ? 'bg-amber-50/50' :
                                                        'hover:bg-gray-50'
                            }`}>
                            <td className="px-5 py-3 font-medium text-gray-900">
                              <div className="flex items-center gap-2">
                                {row.details.length > 0 && (
                                  <svg className={`w-3 h-3 text-gray-400 transition-transform flex-shrink-0 ${expandedDate === row.date ? 'rotate-90' : ''}`}
                                    fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7"/>
                                  </svg>
                                )}
                                <span className={row.date === today ? 'text-amber-700 font-semibold' : ''}>
                                  {row.date}
                                </span>
                                {row.date === today && (
                                  <span className="text-xs bg-amber-100 text-amber-600 px-1.5 py-0.5 rounded font-medium">
                                    {t('ledger.today')}
                                  </span>
                                )}
                                {row.auditAdj !== null && (
                                  <span className="text-xs bg-purple-100 text-purple-600 px-1.5 py-0.5 rounded font-medium">
                                    {t('ledger.auditTag')}
                                  </span>
                                )}
                                {row.transferIn > 0 && (
                                  <span className="text-xs bg-teal-100 text-teal-700 px-1.5 py-0.5 rounded font-medium">
                                    {t('ledger.transferInTag')}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="px-4 py-3 text-right tabular-nums">
                              {row.usage > 0
                                ? <span className="text-red-600">−{row.usage} <span className="text-gray-400 text-xs">{selectedIng?.unit}</span></span>
                                : row.usage < 0
                                ? <span className="text-green-600">+{Math.abs(row.usage)} <span className="text-gray-400 text-xs">{selectedIng?.unit}</span></span>
                                : <span className="text-gray-300">—</span>}
                            </td>
                            <td className="px-4 py-3 text-right tabular-nums text-orange-600">
                              {row.transferOut > 0
                                ? <span>−{row.transferOut} <span className="text-gray-400 text-xs">{selectedIng?.unit}</span></span>
                                : <span className="text-gray-300">—</span>}
                            </td>
                            <td className="px-4 py-3 text-right tabular-nums">
                              {row.received > 0
                                ? <span className="text-green-600">+{row.received} <span className="text-gray-400 text-xs">{selectedIng?.unit}</span></span>
                                : row.received < 0
                                ? <span className="text-red-600">−{Math.abs(row.received)} <span className="text-gray-400 text-xs">{selectedIng?.unit}</span></span>
                                : <span className="text-gray-300">—</span>}
                            </td>
                            <td className="px-4 py-3 text-right tabular-nums">
                              {row.auditAdj !== null
                                ? <span className={row.auditAdj >= 0 ? 'text-green-600' : 'text-red-500'}>
                                    {row.auditAdj >= 0 ? '+' : ''}{row.auditAdj}{' '}
                                    <span className="text-gray-400 text-xs">{selectedIng?.unit}</span>
                                  </span>
                                : <span className="text-gray-300">—</span>}
                            </td>
                            <td className={`px-4 py-3 text-right tabular-nums font-semibold ${
                              i === 0 ? 'text-blue-700' : 'text-gray-800'
                            }`}>
                              {row.ending} <span className="text-gray-400 text-xs font-normal">{selectedIng?.unit}</span>
                            </td>
                          </tr>

                          {expandedDate === row.date && (
                            <tr className="bg-blue-50/60 border-b border-blue-100">
                              <td colSpan={6} className="px-8 py-3">
                                <div className="space-y-1.5">
                                  {row.details.map((d, j) => (
                                    <div key={j} className="flex items-center gap-3 text-xs">
                                      <span className={`px-1.5 py-0.5 rounded font-medium flex-shrink-0 ${
                                        d.kind === 'sale'         ? 'bg-blue-100 text-blue-700' :
                                        d.kind === 'return'       ? 'bg-emerald-100 text-emerald-700' :
                                        d.kind === 'waste'        ? 'bg-amber-100 text-amber-700' :
                                        d.kind === 'po'           ? 'bg-green-100 text-green-700' :
                                        d.kind === 'adjustment'   ? 'bg-purple-100 text-purple-700' :
                                        d.kind === 'production-yield' ? 'bg-green-100 text-green-700' :
                                        d.kind === 'production-usage' ? 'bg-amber-100 text-amber-700' :
                                        d.kind === 'audit'        ? 'bg-purple-100 text-purple-700' :
                                        d.kind === 'transfer-out' ? 'bg-orange-100 text-orange-700' :
                                        d.kind === 'transfer-in'  ? 'bg-teal-100 text-teal-700' :
                                                                    'bg-gray-100 text-gray-600'
                                      }`}>
                                        {d.kind === 'sale'         ? t('ledger.kindSale') :
                                         d.kind === 'return'       ? t('ledger.kindReturn') :
                                         d.kind === 'waste'        ? t('ledger.kindWaste') :
                                         d.kind === 'po'           ? `PO-${d.poId}` :
                                         d.kind === 'production-yield' ? `YIELD (${d.prodId})` :
                                         d.kind === 'production-usage' ? `USAGE (${d.prodId})` :
                                         d.kind === 'adjustment'   ? (d.adjId ? `ADJ (${d.adjId})` : t('ledger.kindAdj')) :
                                         d.kind === 'audit'        ? t('ledger.kindAudit') :
                                         d.kind === 'transfer-out' ? (d.poId ? `${t('ledger.kindTransferOut')} (${d.poId})` : t('ledger.kindTransferOut')) :
                                         d.kind === 'transfer-in'  ? (d.poId ? `${t('ledger.kindTransferIn')} (${d.poId})` : t('ledger.kindTransferIn')) :
                                                                     d.kind}
                                      </span>
                                      {d.product && (
                                        <span className="font-medium text-gray-800 flex-1 truncate">{d.product}</span>
                                      )}
                                      {d.soldQty != null && (
                                        <span className="text-gray-400 flex-shrink-0">×{d.soldQty}</span>
                                      )}
                                      {d.kind === 'audit'
                                        ? <span className="text-purple-700 font-semibold flex-shrink-0">
                                            {t('ledger.auditCounted', { count: d.count, unit: selectedIng?.unit })}
                                            {d.baseline
                                              ? <span className="ml-1.5 text-purple-400 font-normal">· {t('ledger.auditBaseline')}</span>
                                              : d.adj !== 0 && (
                                              <span className={`ml-1.5 ${d.adj > 0 ? 'text-green-600' : 'text-red-500'}`}>
                                                ({d.adj > 0 ? '+' : ''}{d.adj})
                                              </span>
                                            )}
                                          </span>
                                        : (() => {
                                            const isPositive = d.kind === 'po' || d.kind === 'transfer-in' || d.kind === 'production-yield' || d.kind === 'return'
                                              || (d.kind === 'adjustment' && d.qty >= 0)
                                            return (
                                              <span className={`font-semibold flex-shrink-0 ${
                                                d.kind === 'transfer-out'                          ? 'text-orange-600' :
                                                d.kind === 'production-usage'                      ? 'text-red-600' :
                                                d.kind === 'transfer-in'                           ? 'text-teal-700' :
                                                d.kind === 'adjustment' && d.qty < 0              ? 'text-red-600' :
                                                isPositive                                         ? 'text-green-700' :
                                                                                                    'text-red-600'
                                              }`}>
                                                {isPositive ? '+' : '−'}
                                                {d.kind === 'adjustment' || d.kind === 'return' ? Math.abs(d.qty ?? d.consumed ?? 0) : (d.consumed ?? d.qty)} {selectedIng?.unit}
                                              </span>
                                            )
                                          })()}
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  )
}
