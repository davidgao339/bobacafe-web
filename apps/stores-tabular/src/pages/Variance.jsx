import { useState, useMemo, Fragment } from 'react'
import { useNavigate } from 'react-router-dom'
import { useConfig } from '../context/ConfigContext'
import { useLanguage } from '../context/LanguageContext'

const WEIGHT_VOL_UNITS = new Set(['мл', 'гр', 'г', 'ml', 'g'])
const num = v => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null)
const r1 = n => Math.round(n * 10) / 10
const fmt = n => (n == null ? '—' : r1(n).toLocaleString('ru-RU'))

// Thresholds: >15% High Short, 5–15% Watch, ±5% OK, >5% Surplus (with noise floor).
// Note: variancePct > 0 means actual disappeared MORE than recipes predicted (SHORT).
function classifyRow(shortOver, variancePct, unit) {
  const isWV = WEIGHT_VOL_UNITS.has(String(unit || '').toLowerCase().trim())
  const minAbs = isWV ? 300 : 3
  const absGap = Math.abs(shortOver ?? 0)
  if (absGap < minAbs) {
    return { key: 'ok', rank: 2, labelRu: 'Норма', labelEn: 'OK', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' }
  }
  if (variancePct > 15) {
    return { key: 'high', rank: 0, labelRu: 'Сильная недостача', labelEn: 'High Short', badge: 'bg-red-100 text-red-700 border-red-200' }
  }
  if (variancePct > 5) {
    return { key: 'watch', rank: 1, labelRu: 'Внимание', labelEn: 'Watch', badge: 'bg-amber-100 text-amber-800 border-amber-200' }
  }
  if (variancePct < -5) {
    return { key: 'surplus', rank: 3, labelRu: 'Излишек', labelEn: 'Surplus', badge: 'bg-blue-50 text-blue-700 border-blue-200' }
  }
  return { key: 'ok', rank: 2, labelRu: 'Норма', labelEn: 'OK', badge: 'bg-emerald-50 text-emerald-700 border-emerald-200' }
}

function BalanceCard({ row, isRu, onOpenLedger }) {
  const u = row.unit
  const Line = ({ label, sub, val, color = 'text-gray-700', bold = false, divider = false }) => (
    <div className={`flex items-start justify-between gap-4 ${divider ? 'border-t border-gray-200 pt-2 mt-1.5' : 'py-0.5'}`}>
      <div>
        <p className={`text-xs ${bold ? 'font-semibold text-gray-900' : 'text-gray-600'}`}>{label}</p>
        {sub && <p className="text-[11px] text-gray-400 font-mono">{sub}</p>}
      </div>
      <p className={`text-xs tabular-nums font-mono whitespace-nowrap ${bold ? 'font-bold' : ''} ${color}`}>{val}</p>
    </div>
  )

  const shortColor = row.shortOver < 0 ? 'text-red-600' : row.shortOver > 0 ? 'text-blue-600' : 'text-gray-500'

  return (
    <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 max-w-lg">
      <div className="flex items-center justify-between gap-2 mb-2.5">
        <p className="text-[11px] font-semibold text-gray-400 uppercase tracking-wide">
          {isRu ? 'Расчёт расхождения' : 'Audit Balance Breakdown'}{' '}
          <span className="font-mono normal-case text-gray-500">{row.prevDate} → {row.lastDate}</span>
        </p>
        {onOpenLedger && (
          <button
            onClick={onOpenLedger}
            className="text-xs text-blue-600 hover:text-blue-800 font-medium cursor-pointer"
          >
            {isRu ? 'Открыть журнал →' : 'Open Ledger →'}
          </button>
        )}
      </div>

      <Line label={isRu ? 'Предыдущая ревизия' : 'Previous Audit'} sub={row.prevDate} val={`+${fmt(row.prevCount)} ${u}`} />
      {row.poIn !== 0 && (
        <Line label={isRu ? 'Поставки (PO)' : 'PO Receipts'} val={`+${fmt(row.poIn)} ${u}`} color="text-emerald-700" />
      )}
      {row.transferNet !== 0 && (
        <Line
          label={isRu ? 'Перемещения (нетто)' : 'Transfers (net)'}
          val={`${row.transferNet > 0 ? '+' : ''}${fmt(row.transferNet)} ${u}`}
          color={row.transferNet > 0 ? 'text-teal-700' : 'text-orange-600'}
        />
      )}
      {row.adjDelta !== 0 && (
        <Line
          label={isRu ? 'Корректировки' : 'Adjustments'}
          val={`${row.adjDelta > 0 ? '+' : ''}${fmt(row.adjDelta)} ${u}`}
        />
      )}
      <Line
        label={isRu ? 'Расход по POS-рецептам' : 'POS Recipe Consumption'}
        val={`−${fmt(row.salesCons)} ${u}`}
        color={row.salesCons > 0 ? 'text-gray-800' : 'text-gray-400'}
      />
      {row.directCons !== 0 && (
        <Line label={isRu ? 'Прямой расход / произв.' : 'Direct / Production Usage'} val={`−${fmt(row.directCons)} ${u}`} />
      )}

      <Line
        label={isRu ? 'Ожидаемый остаток перед ревизией' : 'Expected Live Stock at Audit'}
        val={`${fmt(row.expectedAtAudit)} ${u}`}
        bold
        divider
      />
      <Line
        label={isRu ? 'Факт по ревизии' : 'Actual Audit Count'}
        sub={row.lastDate}
        val={`${fmt(row.lastCount)} ${u}`}
        bold
      />
      <Line
        label={isRu ? 'Разница (Факт − Ожид.)' : 'Stock Variance (Actual − Expected)'}
        sub={row.expectedCons > 0
          ? (isRu
              ? `Факт расход ${fmt(row.actualCons)} vs рецепт ${fmt(row.expectedCons)} ${u} (${row.variancePct > 0 ? '+' : ''}${row.variancePct}%)`
              : `Actual used ${fmt(row.actualCons)} vs recipe ${fmt(row.expectedCons)} ${u} (${row.variancePct > 0 ? '+' : ''}${row.variancePct}%)`)
          : undefined}
        val={`${row.shortOver > 0 ? '+' : ''}${fmt(row.shortOver)} ${u}`}
        color={shortColor}
        bold
        divider
      />
    </div>
  )
}

export default function Variance() {
  const navigate = useNavigate()
  const { config, stores, selectedStore, lhStats, lhStatsLoaded, lhDqIssues } = useConfig()
  const { lang } = useLanguage()
  const isRu = lang === 'ru'

  const [mode, setMode] = useState('store') // 'store' | 'chain'
  const [viewStore, setViewStore] = useState(null)
  const [issuesOnly, setIssuesOnly] = useState(false)
  const [search, setSearch] = useState('')
  const [sortKey, setSortKey] = useState('pct') // 'pct' | 'qty' | 'name'
  const [expandedId, setExpandedId] = useState(null)

  const activeStore = viewStore || selectedStore || stores?.[0] || ''

  // Map DQ audit anomalies by "ingredientName (storeCode)" or entity_name so we flag bogus typos
  const typoKeySet = useMemo(() => {
    const s = new Set()
    for (const d of lhDqIssues || []) {
      if (d.issue_type === 'audit_anomaly' && /typo/i.test(d.detail || '')) {
        s.add(`${d.store_code}::${String(d.entity_name || '').replace(/\s*\([^)]*\)\s*$/, '').trim().toLowerCase()}`)
      }
    }
    return s
  }, [lhDqIssues])

  // Build normalized rows for a single store from cached view_inventory_summary
  const buildStoreRows = (stName) => {
    const stStats = lhStats?.[stName] || {}
    const out = []
    for (const ing of config.ingredients || []) {
      const s = stStats[ing.id]
      if (!s || s.prev_audit_count == null || s.expected_at_audit == null) continue
      const prevCount = num(s.prev_audit_count) ?? 0
      const lastCount = num(s.last_audit_count) ?? 0
      const expectedAtAudit = num(s.expected_at_audit) ?? 0
      const salesCons = num(s.sales_consumption_window) ?? 0
      const directCons = num(s.direct_consumption_window) ?? 0
      const expectedCons = r1(salesCons + directCons)
      const actualCons = num(s.actual_consumed) ?? 0
      const poIn = num(s.po_in_window) ?? 0
      const transferNet = num(s.transfer_net_window) ?? 0
      const adjDelta = num(s.adj_delta_window) ?? 0
      const shortOver = r1(lastCount - expectedAtAudit)
      const variancePct = num(s.variance_pct) ?? 0
      const status = classifyRow(shortOver, variancePct, ing.unit)
      const hasTypo = typoKeySet.has(`${s.store_code}::${ing.name.trim().toLowerCase()}`)
      out.push({
        id: ing.id,
        name: ing.name,
        unit: ing.unit,
        store: stName,
        storeCode: s.store_code,
        prevDate: String(s.prev_audit_date || '').slice(0, 10),
        lastDate: String(s.last_audit_date || '').slice(0, 10),
        prevCount,
        lastCount,
        expectedAtAudit,
        salesCons,
        directCons,
        expectedCons,
        actualCons,
        poIn,
        transferNet,
        adjDelta,
        shortOver,
        variancePct,
        status,
        hasTypo,
      })
    }
    return out
  }

  const storeRows = useMemo(() => buildStoreRows(activeStore), [activeStore, config.ingredients, lhStats, typoKeySet])

  // Chain-wide aggregation across all active retail stores (excludes items flagged as audit typos from distorting chain totals)
  const chainRows = useMemo(() => {
    const byIng = new Map()
    for (const st of stores || []) {
      for (const r of buildStoreRows(st)) {
        if (!byIng.has(r.id)) {
          byIng.set(r.id, {
            id: r.id,
            name: r.name,
            unit: r.unit,
            expectedCons: 0,
            actualCons: 0,
            shortOver: 0,
            storesCount: 0,
            storesShort: 0,
            typoCount: 0,
            perStore: [],
          })
        }
        const agg = byIng.get(r.id)
        agg.perStore.push(r)
        if (r.hasTypo) {
          agg.typoCount += 1
          continue
        }
        agg.expectedCons += r.expectedCons
        agg.actualCons += r.actualCons
        agg.shortOver += r.shortOver
        agg.storesCount += 1
        if (r.status.key === 'high' || r.status.key === 'watch') agg.storesShort += 1
      }
    }
    const out = []
    for (const agg of byIng.values()) {
      if (agg.storesCount === 0) continue
      agg.expectedCons = r1(agg.expectedCons)
      agg.actualCons = r1(agg.actualCons)
      agg.shortOver = r1(agg.shortOver)
      agg.variancePct = agg.expectedCons > 0
        ? Math.round(((agg.actualCons - agg.expectedCons) / agg.expectedCons) * 1000) / 10
        : 0
      agg.status = classifyRow(agg.shortOver, agg.variancePct, agg.unit)
      out.push(agg)
    }
    return out
  }, [stores, config.ingredients, lhStats, typoKeySet])

  const q = search.toLowerCase().trim()
  const rawList = mode === 'store' ? storeRows : chainRows
  const issueCount = rawList.filter(r => r.status.key === 'high' || r.status.key === 'watch').length

  const visibleRows = useMemo(() => {
    return rawList
      .filter(r => !q || r.name.toLowerCase().includes(q))
      .filter(r => !issuesOnly || r.status.key === 'high' || r.status.key === 'watch')
      .sort((a, b) => {
        if (sortKey === 'name') return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
        if (sortKey === 'qty') return a.shortOver - b.shortOver // most negative (short) first
        // Default: worst shortage severity first, then highest % over recipe
        if (a.status.rank !== b.status.rank) return a.status.rank - b.status.rank
        return b.variancePct - a.variancePct
      })
  }, [rawList, q, issuesOnly, sortKey])

  if (!lhStatsLoaded) {
    return (
      <div className="p-8 text-sm text-gray-400">
        {isRu ? 'Загрузка расхождений из Lakehouse…' : 'Loading audit variance from Lakehouse…'}
      </div>
    )
  }

  return (
    <div className="p-4 md:p-8 max-w-5xl">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-5">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">
            {isRu ? 'Расхождения после ревизии' : 'Post-Audit Variance'}
          </h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {isRu
              ? 'Сравнение фактической ревизии с расчётным остатком — выявляет недооценённый расход и потери'
              : 'Actual audit count vs. live expected stock — spots underestimated consumption & shrinkage'}
          </p>
        </div>

        {/* Store vs Chain mode switch */}
        <div className="flex bg-gray-100 rounded-lg p-1 text-xs font-medium">
          <button
            onClick={() => { setMode('store'); setExpandedId(null) }}
            className={`px-3 py-1.5 rounded-md transition-colors cursor-pointer ${
              mode === 'store' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-800'
            }`}
          >
            {isRu ? 'По точке' : 'Single Store'}
          </button>
          <button
            onClick={() => { setMode('chain'); setExpandedId(null) }}
            className={`px-3 py-1.5 rounded-md transition-colors cursor-pointer ${
              mode === 'chain' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-800'
            }`}
          >
            {isRu ? 'Вся сеть (паттерны)' : 'All Stores (Chain)'}
          </button>
        </div>
      </div>

      {/* Filter bar */}
      <div className="flex flex-wrap items-center gap-2 mb-4">
        {mode === 'store' && stores?.length > 0 && (
          <select
            value={activeStore}
            onChange={e => { setViewStore(e.target.value); setExpandedId(null) }}
            className="border border-gray-300 rounded-lg px-3 py-1.5 text-sm bg-white text-gray-800 focus:outline-none focus:ring-2 focus:ring-blue-500"
          >
            {stores.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        )}

        <div className="relative flex-1 min-w-44 max-w-xs">
          <input
            type="text"
            placeholder={isRu ? 'Поиск ингредиента…' : 'Search ingredient…'}
            value={search}
            onChange={e => setSearch(e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-1.5 pr-7 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
          />
          {search && (
            <button onClick={() => setSearch('')} className="absolute right-2.5 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 text-xs">✕</button>
          )}
        </div>

        <button
          onClick={() => setIssuesOnly(v => !v)}
          className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer ${
            issuesOnly
              ? 'bg-red-50 text-red-700 border-red-300'
              : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'
          }`}
        >
          {isRu ? 'Только недостачи' : 'Shortages only'} ({issueCount})
        </button>

        <select
          value={sortKey}
          onChange={e => setSortKey(e.target.value)}
          className="border border-gray-300 rounded-lg px-2.5 py-1.5 text-xs bg-white text-gray-700"
        >
          <option value="pct">{isRu ? 'Сорт: % расхождения' : 'Sort: % Over Recipe'}</option>
          <option value="qty">{isRu ? 'Сорт: макс. недостача' : 'Sort: Largest Shortage'}</option>
          <option value="name">{isRu ? 'Сорт: по названию' : 'Sort: Name'}</option>
        </select>
      </div>

      {/* Main Table */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
        {visibleRows.length === 0 ? (
          <p className="px-6 py-10 text-center text-sm text-gray-400">
            {isRu ? 'Нет позиций с двумя ревизиями для расчёта расхождения.' : 'No audited items with a variance window match this filter.'}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-100 text-left text-xs text-gray-500">
                  <th className="px-4 py-3 font-medium">{isRu ? 'Ингредиент' : 'Ingredient'}</th>
                  {mode === 'store' ? (
                    <>
                      <th className="px-3 py-3 font-medium text-right">{isRu ? 'Ожид. остаток' : 'Expected'}</th>
                      <th className="px-3 py-3 font-medium text-right">{isRu ? 'Факт ревизии' : 'Actual'}</th>
                    </>
                  ) : (
                    <th className="px-3 py-3 font-medium text-center">{isRu ? 'Точек в минусе' : 'Stores Short'}</th>
                  )}
                  <th className="px-3 py-3 font-medium text-right">{isRu ? 'Разница' : 'Short / Over'}</th>
                  <th className="px-3 py-3 font-medium text-right">{isRu ? 'По рецепту' : 'Recipe Used'}</th>
                  <th className="px-3 py-3 font-medium text-right">{isRu ? '% сверх рецепта' : '% Over Recipe'}</th>
                  <th className="px-4 py-3 font-medium text-right">{isRu ? 'Статус' : 'Status'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {visibleRows.map(row => {
                  const isOpen = expandedId === row.id
                  const shortColor = row.shortOver < 0 ? 'text-red-600 font-semibold' : row.shortOver > 0 ? 'text-blue-600' : 'text-gray-500'
                  return (
                    <Fragment key={row.id}>
                      <tr
                        onClick={() => setExpandedId(isOpen ? null : row.id)}
                        className={`cursor-pointer transition-colors ${isOpen ? 'bg-blue-50/50' : 'hover:bg-gray-50'}`}
                      >
                        <td className="px-4 py-2.5">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="font-medium text-gray-900">{row.name}</span>
                            <span className="text-[11px] text-gray-400">{row.unit}</span>
                            {row.hasTypo && (
                              <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-red-100 text-red-700 border border-red-200">
                                ⚠️ {isRu ? 'Опечатка ревизии?' : 'Audit typo?'}
                              </span>
                            )}
                            {mode === 'chain' && row.typoCount > 0 && (
                              <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200" title={isRu ? 'Точки с опечаткой исключены из суммы' : 'Stores with audit typos excluded from chain total'}>
                                {isRu ? `исключено опечаток: ${row.typoCount}` : `${row.typoCount} typo excl.`}
                              </span>
                            )}
                          </div>
                          {mode === 'store' && (
                            <p className="text-[11px] text-gray-400 font-mono">{row.prevDate} → {row.lastDate}</p>
                          )}
                        </td>

                        {mode === 'store' ? (
                          <>
                            <td className="px-3 py-2.5 text-right tabular-nums text-gray-600">{fmt(row.expectedAtAudit)}</td>
                            <td className="px-3 py-2.5 text-right tabular-nums font-medium text-gray-900">{fmt(row.lastCount)}</td>
                          </>
                        ) : (
                          <td className="px-3 py-2.5 text-center tabular-nums">
                            <span className={`px-2 py-0.5 rounded-full text-xs font-semibold ${row.storesShort >= 2 ? 'bg-red-100 text-red-700' : 'bg-gray-100 text-gray-600'}`}>
                              {row.storesShort} / {row.storesCount}
                            </span>
                          </td>
                        )}

                        <td className={`px-3 py-2.5 text-right tabular-nums ${shortColor}`}>
                          {row.shortOver > 0 ? '+' : ''}{fmt(row.shortOver)}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums text-gray-500">
                          {fmt(row.expectedCons)}
                        </td>
                        <td className={`px-3 py-2.5 text-right tabular-nums font-medium ${row.variancePct > 15 ? 'text-red-600' : row.variancePct > 5 ? 'text-amber-700' : row.variancePct < -5 ? 'text-blue-600' : 'text-gray-500'}`}>
                          {row.expectedCons > 0 ? `${row.variancePct > 0 ? '+' : ''}${row.variancePct}%` : '—'}
                        </td>
                        <td className="px-4 py-2.5 text-right">
                          <span className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-medium border ${row.status.badge}`}>
                            {isRu ? row.status.labelRu : row.status.labelEn}
                          </span>
                        </td>
                      </tr>

                      {isOpen && (
                        <tr className="bg-white">
                          <td colSpan={mode === 'store' ? 7 : 6} className="px-4 py-3 border-b border-gray-100">
                            {mode === 'store' ? (
                              <BalanceCard
                                row={row}
                                isRu={isRu}
                                onOpenLedger={() => navigate(`/ledger?ingredientId=${row.id}`)}
                              />
                            ) : (
                              <div className="bg-gray-50 border border-gray-200 rounded-xl p-3">
                                <p className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide mb-2">
                                  {isRu ? 'Разбивка по точкам' : 'Per-Store Breakdown'}
                                </p>
                                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                                  {row.perStore.map(sr => (
                                    <div key={sr.store} className="bg-white border border-gray-200 rounded-lg p-2.5 text-xs flex items-center justify-between gap-2">
                                      <div>
                                        <p className="font-semibold text-gray-900">
                                          {sr.store}
                                          {sr.hasTypo && <span className="ml-1.5 text-[10px] text-red-600">⚠️ typo</span>}
                                        </p>
                                        <p className="text-[11px] text-gray-400 font-mono">{sr.prevDate} → {sr.lastDate}</p>
                                        <p className="text-[11px] text-gray-500 mt-0.5">
                                          {isRu ? 'Ожид.' : 'Exp'}: {fmt(sr.expectedAtAudit)} · {isRu ? 'Факт' : 'Act'}: {fmt(sr.lastCount)} {sr.unit}
                                        </p>
                                      </div>
                                      <div className="text-right tabular-nums">
                                        <p className={`font-bold ${sr.shortOver < 0 ? 'text-red-600' : sr.shortOver > 0 ? 'text-blue-600' : 'text-gray-500'}`}>
                                          {sr.shortOver > 0 ? '+' : ''}{fmt(sr.shortOver)} {sr.unit}
                                        </p>
                                        {sr.expectedCons > 0 && (
                                          <p className="text-[11px] text-gray-500">
                                            {sr.variancePct > 0 ? '+' : ''}{sr.variancePct}%
                                          </p>
                                        )}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
