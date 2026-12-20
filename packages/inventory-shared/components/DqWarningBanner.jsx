import { useState } from 'react'

const TYPE_META = {
  unmapped_pos:      { label: 'Unmapped POS',      badge: 'bg-red-100 text-red-700 border-red-200' },
  audit_anomaly:     { label: 'Audit Anomaly',     badge: 'bg-red-100 text-red-700 border-red-200' },
  duplicate_recipe:  { label: 'Duplicate Recipe',  badge: 'bg-amber-100 text-amber-800 border-amber-200' },
  duplicate_product: { label: 'Duplicate Product', badge: 'bg-amber-100 text-amber-800 border-amber-200' },
}

export default function DqWarningBanner({ issues, storeCode = null }) {
  const [open, setOpen] = useState(false)
  if (!issues || issues.length === 0) return null

  // Show store-relevant items first (matching storeCode or 'ALL'), plus any global unmapped POS
  const visible = storeCode
    ? issues.filter(i => !i.store_code || i.store_code === 'ALL' || i.store_code === storeCode || i.issue_type === 'unmapped_pos')
    : issues
  if (visible.length === 0) return null

  const counts = {}
  for (const i of visible) counts[i.issue_type] = (counts[i.issue_type] || 0) + 1
  const hasHigh = visible.some(i => i.severity === 'high')

  return (
    <div className={`mb-4 rounded-xl border px-4 py-3 text-xs ${hasHigh ? 'bg-amber-50 border-amber-300 text-amber-950' : 'bg-yellow-50 border-yellow-200 text-yellow-900'}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold">
            Data Quality Alerts ({visible.length}):
          </span>
          {Object.entries(counts).map(([type, cnt]) => {
            const meta = TYPE_META[type] || { label: type, badge: 'bg-gray-100 text-gray-700 border-gray-200' }
            return (
              <span key={type} className={`px-2 py-0.5 rounded-full border font-medium ${meta.badge}`}>
                {meta.label}: {cnt}
              </span>
            )
          })}
        </div>
        <button
          type="button"
          onClick={() => setOpen(v => !v)}
          className="text-amber-800 hover:text-amber-950 font-medium underline cursor-pointer"
        >
          {open ? 'Hide details' : 'Show details'}
        </button>
      </div>

      {open && (
        <div className="mt-3 max-h-56 overflow-y-auto rounded-lg border border-amber-200 bg-white">
          <table className="w-full text-left text-xs">
            <thead className="bg-amber-50/70 text-amber-900 border-b border-amber-100">
              <tr>
                <th className="px-3 py-1.5 font-medium">Type</th>
                <th className="px-3 py-1.5 font-medium">Item</th>
                <th className="px-3 py-1.5 font-medium">Store</th>
                <th className="px-3 py-1.5 font-medium">Detail</th>
                <th className="px-3 py-1.5 font-medium">Date</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100 text-gray-700">
              {visible.map((row, idx) => {
                const meta = TYPE_META[row.issue_type] || { label: row.issue_type, badge: 'bg-gray-100 text-gray-700 border-gray-200' }
                return (
                  <tr key={`${row.issue_type}-${row.entity_name}-${idx}`} className="hover:bg-amber-50/30">
                    <td className="px-3 py-1.5 whitespace-nowrap">
                      <span className={`px-1.5 py-0.5 rounded border text-[11px] font-medium ${meta.badge}`}>{meta.label}</span>
                    </td>
                    <td className="px-3 py-1.5 font-medium text-gray-900">{row.entity_name}</td>
                    <td className="px-3 py-1.5 text-gray-500 whitespace-nowrap">{row.store_code || '—'}</td>
                    <td className="px-3 py-1.5 text-gray-600">{row.detail}</td>
                    <td className="px-3 py-1.5 text-gray-400 whitespace-nowrap">{row.last_seen_date || '—'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  )
}
