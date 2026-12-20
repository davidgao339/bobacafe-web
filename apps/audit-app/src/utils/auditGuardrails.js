// Audit input guardrails (blind-count safe for baristas, full delta detail for managers).
// Thresholds:
//   HIGH risk:
//     - unit_typo:   ml/g item entered 0 < val < 50 when expected >= 500
//     - spike_typo:  val > 3x expected (and delta >= 1000 ml/g or >= 10 pcs), OR >= 100,000 ml/g / >= 2,000 pcs
//     - zero_drop:   val === 0 when expected >= 2,000 ml/g or >= 15 pcs
//   MEDIUM risk:
//     - variance_30: |val - expected| / expected >= 30% (and delta >= 300 ml/g or >= 3 pcs)

const WEIGHT_VOL_UNITS = new Set(['мл', 'гр', 'г', 'ml', 'g']);

export function parseAuditNumber(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const cleaned = String(raw).trim().replace(',', '.');
  if (!cleaned) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function fmt(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '—';
  return Math.round(n * 100) / 100 === Math.trunc(n)
    ? Math.trunc(n).toLocaleString('ru-RU')
    : (Math.round(n * 10) / 10).toLocaleString('ru-RU');
}

export function evaluateItemRisk({ ingredient, rawValue, expected, lastAudit, lang = 'ru' }) {
  const val = parseAuditNumber(rawValue);
  if (val === null) return null;

  const unit = String(ingredient?.unit || '').trim();
  const isWeightVol = WEIGHT_VOL_UNITS.has(unit.toLowerCase());
  const expNum = expected != null && Number.isFinite(Number(expected)) ? Number(expected) : null;
  const lastNum = lastAudit != null && Number.isFinite(Number(lastAudit)) ? Number(lastAudit) : null;
  // Prefer positive live expected stock; fall back to last approved audit count.
  const ref = (expNum != null && expNum > 0)
    ? expNum
    : ((lastNum != null && lastNum > 0) ? lastNum : null);
  const refSource = (expNum != null && expNum > 0) ? 'expected' : (ref != null ? 'lastAudit' : null);

  const isRu = lang === 'ru';
  const pct = (ref != null && ref > 0) ? Math.round(((val - ref) / ref) * 100) : null;
  const pctStr = pct == null ? '' : (pct > 0 ? `+${pct}%` : `${pct}%`);
  const diff = ref != null ? Math.abs(val - ref) : null;

  // 1. Unit-scale typo (e.g. 3 L entered as 3 ml when expected >= 500 ml)
  if (isWeightVol && val > 0 && val < 50 && ref != null && ref >= 500) {
    return {
      code: 'unit_typo',
      severity: 'high',
      ingredientId: ingredient.ingredient_id,
      ingredientName: ingredient.ingredient_name,
      unit,
      entered: val,
      ref,
      refSource,
      pct,
      pctStr,
      baristaMsg: isRu
        ? `Вы ввели ${fmt(val)} ${unit} — точно не в литрах/кг? Укажите в ${unit}.`
        : `You entered ${fmt(val)} ${unit} — did you enter L/kg instead of ${unit}?`,
      managerMsg: isRu
        ? `Ошибка единиц? Введено ${fmt(val)} ${unit} при ожид. ~${fmt(ref)} ${unit} (${pctStr})`
        : `Unit typo? Counted ${fmt(val)} ${unit} vs expected ~${fmt(ref)} ${unit} (${pctStr})`,
    };
  }

  // 2. Fat-finger spike (extra digit, e.g. 222,662 ml milk)
  const minSpikeDelta = isWeightVol ? 1000 : 10;
  const absCeiling = isWeightVol ? 100000 : 2000;
  const isRelSpike = ref != null && val > ref * 3 && (val - ref) >= minSpikeDelta;
  const isAbsSpike = val >= absCeiling && (ref == null || val > ref * 1.5);
  if (isRelSpike || isAbsSpike) {
    return {
      code: 'spike_typo',
      severity: 'high',
      ingredientId: ingredient.ingredient_id,
      ingredientName: ingredient.ingredient_name,
      unit,
      entered: val,
      ref,
      refSource,
      pct,
      pctStr,
      baristaMsg: isRu
        ? `Очень большое число (${fmt(val)} ${unit}) — проверьте, нет ли лишней цифры.`
        : `Very large count (${fmt(val)} ${unit}) — check for an extra digit.`,
      managerMsg: ref != null
        ? (isRu
            ? `Скачок ${pctStr}: введено ${fmt(val)} ${unit} при ожид. ~${fmt(ref)} ${unit}`
            : `Spike ${pctStr}: counted ${fmt(val)} ${unit} vs expected ~${fmt(ref)} ${unit}`)
        : (isRu
            ? `Очень большое число: ${fmt(val)} ${unit}`
            : `Very large count: ${fmt(val)} ${unit}`),
    };
  }

  // 3. Unexpected zero when substantial stock is expected
  const minZeroRef = isWeightVol ? 2000 : 15;
  if (val === 0 && ref != null && ref >= minZeroRef) {
    return {
      code: 'zero_drop',
      severity: 'high',
      ingredientId: ingredient.ingredient_id,
      ingredientName: ingredient.ingredient_name,
      unit,
      entered: val,
      ref,
      refSource,
      pct: -100,
      pctStr: '-100%',
      baristaMsg: isRu
        ? `Указан 0 ${unit} — подтвердите, что позиция действительно закончилась.`
        : `Entered 0 ${unit} — confirm this item is completely out of stock.`,
      managerMsg: isRu
        ? `Обнуление (-100%): введено 0 ${unit} при ожид. ~${fmt(ref)} ${unit}`
        : `Zero drop (-100%): counted 0 ${unit} vs expected ~${fmt(ref)} ${unit}`,
    };
  }

  // 4. General >= 30% variance vs expected stock (with noise floor)
  const minVarDelta = isWeightVol ? 300 : 3;
  if (ref != null && ref > 0 && diff >= minVarDelta && Math.abs(val - ref) / ref >= 0.30) {
    return {
      code: 'variance_30',
      severity: 'medium',
      ingredientId: ingredient.ingredient_id,
      ingredientName: ingredient.ingredient_name,
      unit,
      entered: val,
      ref,
      refSource,
      pct,
      pctStr,
      baristaMsg: isRu
        ? `Проверьте цифру (${fmt(val)} ${unit}) — большое отличие от расчётного остатка.`
        : `Double-check (${fmt(val)} ${unit}) — large difference from estimated stock.`,
      managerMsg: isRu
        ? `Расхождение ${pctStr}: введено ${fmt(val)} ${unit} при ожид. ~${fmt(ref)} ${unit}`
        : `Variance ${pctStr}: counted ${fmt(val)} ${unit} vs expected ~${fmt(ref)} ${unit}`,
    };
  }

  return null;
}

export function evaluateAuditRisks({ ingredients, counts, expectedMap = {}, lastAuditMap = {}, lang = 'ru' }) {
  const flaggedItems = [];
  const byIngredientId = {};

  for (const ing of ingredients || []) {
    const id = ing.ingredient_id;
    const rawValue = counts?.[id];
    const risk = evaluateItemRisk({
      ingredient: ing,
      rawValue,
      expected: expectedMap[id],
      lastAudit: lastAuditMap[id],
      lang,
    });
    if (risk) {
      flaggedItems.push(risk);
      byIngredientId[id] = risk;
    }
  }

  flaggedItems.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'high' ? -1 : 1;
    return Math.abs(b.pct ?? 0) - Math.abs(a.pct ?? 0);
  });

  const highCount = flaggedItems.filter(i => i.severity === 'high').length;
  const mediumCount = flaggedItems.filter(i => i.severity === 'medium').length;
  return { flaggedItems, highCount, mediumCount, byIngredientId };
}
