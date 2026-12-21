import { useState, useEffect, useMemo, useRef } from 'react';
import { useLanguage } from './context/LanguageContext';
import { 
  fetchStores, 
  fetchIngredients, 
  fetchStoreExpectedStock,
  fetchLatestStoreAuditDate,
  fetchLatestAuditDates,
  fetchAuditForStoreAndDate,
  saveAudit, 
  fetchAuditHistory, 
  fetchAuditDetails, 
  updateAuditStatus, 
  deleteAudit
} from './services/d1';
import { parseAuditCsv, buildTemplateCsv } from './utils/auditCsv';
import { evaluateAuditRisks } from './utils/auditGuardrails';
import { PRODUCT_TYPE_MAP, getProductType } from '../../../packages/inventory-shared/utils/productTypes';

const PIN_BARISTA = '1234';
const PIN_MANAGER = '7530';

const PRODUCT_TYPE_ICONS = {
  syrup: '🍓',
  topping: '🧋',
  coffee: '☕',
  tea: '🍵',
  milk: '🥛',
  cream: '🍦',
  mochi: '🍡',
  pancakes: '🧇',
  corndogs: '🌭',
  cups_plastic_500: '🥤',
  cups_plastic_320: '🥤',
  cups_paper: '☕',
  sparkling_water: '🫧',
  powder: '🥄',
  patoka: '🍯',
  juice_balls: '🫧',
  puree: '🥭',
  cocoa: '🍫',
  juice: '🧃',
  sugar: '🧂',
  lids: '🔘',
  straws: '🥢',
  marshmallow: '☁️',
  cheese_powder: '🧀',
  other: '📦',
};

function resolveProductType(ing) {
  return getProductType({
    name: ing.ingredient_name,
    unit: ing.unit,
    productType: ing.product_type,
  });
}

function formatNumber(num) {
  if (num === null || num === undefined || isNaN(num)) return '—';
  return Number(num).toLocaleString('ru-RU');
}

export default function App() {
  const { t, lang, toggleLang } = useLanguage();

  // Role: null (logged out), 'quick_count' (barista), 'manager' (manager)
  const [role, setRole] = useState(() => {
    // 1. Check URL parameters
    const params = new URLSearchParams(window.location.search);
    const urlRole = params.get('role');
    if (urlRole === 'quick_count' || urlRole === 'manager') return urlRole;

    // 2. Session storage FIRST — it is always the freshest login signal (the
    //    portal keypad sets it right before navigating here). A stale 30-day
    //    manager TTL in localStorage must never override an explicit barista
    //    session (bug: entering 1234 opened the manager suite).
    const sessionRole = sessionStorage.getItem('audit_role');
    if (sessionRole === 'quick_count' || sessionRole === 'manager') return sessionRole;

    // 3. Local storage (manager 30-day convenience session)
    try {
      const stored = localStorage.getItem('audit_role_info');
      if (stored) {
        const { role: r, expires } = JSON.parse(stored);
        if (expires > Date.now()) return r;
        localStorage.removeItem('audit_role_info');
      }
    } catch {}
    return null;
  });

  const [activeTab, setActiveTab] = useState('count'); // 'count' | 'history'

  // Global Data
  const [stores, setStores] = useState([]);
  const [ingredients, setIngredients] = useState([]);
  const [loadingInitial, setLoadingInitial] = useState(true);

  // Selected Store & Date (uses local device calendar date YYYY-MM-DD)
  const [selectedStoreId, setSelectedStoreId] = useState(null);
  const [auditDate, setAuditDate] = useState(() => new Date().toLocaleDateString('en-CA'));
  // Fool-proofing: submit is gated behind an explicit confirmation modal that
  // restates store / date / item count, so a mis-picked store can't slip through.
  const [confirmOpen, setConfirmOpen] = useState(false);
  // Two-strike recount gate (for baristas):
  //   - recountedIds: items already cleared once for recount in this session
  //   - mustRecountIds: cleared items still awaiting a recounted number (prevents skipping blank)
  //   - recountPopupItems: Strike-1 modal list (hard block: no push-through, clears entries on close)
  const [recountedIds, setRecountedIds] = useState({});
  const [mustRecountIds, setMustRecountIds] = useState({});
  const [recountPopupItems, setRecountPopupItems] = useState(null);
  // Date guardrails: latest approved audit DATE for the selected store
  // (dates only — baristas never see counts, blind count stays blind).
  const [lastAuditDate, setLastAuditDate] = useState(null);

  // Current Counts & Baseline (expected stock fetched silently for blind guardrails)
  const [counts, setCounts] = useState({});
  const [editingAuditId, setEditingAuditId] = useState(null);
  const [existingDateAudit, setExistingDateAudit] = useState(null);
  const [expectedBaseline, setExpectedBaseline] = useState({ lastDate: null, expected: {}, lastAudit: {} });
  const [loadingBaseline, setLoadingBaseline] = useState(false);

  // UI State
  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('all');
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState(null);
  const inputRefs = useRef({});
  const skipNextDateFetchRef = useRef(false);
  const [showScrollTop, setShowScrollTop] = useState(false);

  useEffect(() => {
    const handleScroll = () => {
      setShowScrollTop(window.scrollY > 350);
    };
    window.addEventListener('scroll', handleScroll, { passive: true });
    return () => window.removeEventListener('scroll', handleScroll);
  }, []);

  // History State
  const [historyList, setHistoryList] = useState([]);
  const [historyFilterStore, setHistoryFilterStore] = useState('all');
  const [historyFilterStatus, setHistoryFilterStatus] = useState('all');
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [expandedAuditId, setExpandedAuditId] = useState(null);
  const [auditDetailsMap, setAuditDetailsMap] = useState({});
  const [historyExpectedMap, setHistoryExpectedMap] = useState({});

  // Network Connectivity State (Safe Cold/Offline Counting)
  const [isOnline, setIsOnline] = useState(() => typeof navigator !== 'undefined' ? navigator.onLine : true);

  useEffect(() => {
    const handleOnline = () => {
      setIsOnline(true);
      showToast('🟢 Интернет восстановлен (Internet connected)', 'success');
    };
    const handleOffline = () => {
      setIsOnline(false);
      showToast('📶 Нет связи. Подсчет надежно сохраняется на телефоне.', 'warning');
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // ─── LOGIN HANDLER ──────────────────────────────────────────────────────────

  const handleLogin = (enteredPin) => {
    const p = enteredPin.trim();
    if (p === PIN_BARISTA) {
      setRole('quick_count');
      setActiveTab('count');  // baristas never see the manager-only Import tab
      sessionStorage.setItem('audit_role', 'quick_count');
      // A barista session must clear any stale 30-day manager TTL
      localStorage.removeItem('audit_role_info');
      return true;
    }
    if (p === PIN_MANAGER || (window.BC_PINS && (p === window.BC_PINS.master || p === window.BC_PINS.manager || p === window.BC_PINS.inv_manager || p === window.BC_PINS.inv_admin))) {
      setRole('manager');
      // Store 30 days for managers
      const expires = Date.now() + 30 * 24 * 60 * 60 * 1000;
      localStorage.setItem('audit_role_info', JSON.stringify({ role: 'manager', expires }));
      sessionStorage.setItem('audit_role', 'manager');
      return true;
    }
    return false;
  };

  const handleLogout = () => {
    setRole(null);
    localStorage.removeItem('audit_role_info');
    sessionStorage.removeItem('audit_role');
  };

  // ─── LOAD INITIAL STORES & INGREDIENTS ─────────────────────────────────────

  useEffect(() => {
    async function loadData() {
      try {
        const [storesData, ingData] = await Promise.all([fetchStores(), fetchIngredients()]);
        setStores(storesData);
        setIngredients(ingData);
        // Fool-proofing: NO default store. The store used to be auto-set to
        // storesData[0] (RSQ), so employees could submit a count booked to the
        // wrong location without ever looking at the picker. Now every audit
        // starts with an explicit store choice, re-confirmed at submit.
      } catch (err) {
        showToast('Error loading database: ' + err.message, 'error');
      } finally {
        setLoadingInitial(false);
      }
    }
    loadData();
  }, []);

  // ─── LOAD STORE BASELINE, EXISTING SAME-DAY AUDIT & DRAFTS ─────────────────

  useEffect(() => {
    if (!selectedStoreId) return;

    let active = true;
    setLoadingBaseline(true);

    // Reset recount tracking when store or date changes
    setRecountedIds({});
    setMustRecountIds({});
    setRecountPopupItems(null);

    // Fetch live expected stock & last approved audit silently for BOTH roles.
    // Baristas NEVER see baseline numbers (blind count preserved) — used solely
    // to power unit-typo / spike / >=30% guardrails and risk-gated approval.
    fetchStoreExpectedStock(selectedStoreId)
      .then(baseline => {
        if (!active) return;
        setExpectedBaseline(baseline);
      })
      .catch(console.error)
      .finally(() => {
        if (active) setLoadingBaseline(false);
      });

    // Strictly 1 audit per store per day (BOTH barista & manager):
    // If a non-rejected audit already exists for (store, date), load it in edit mode
    // so corrections update the single daily audit instead of creating #2/#3.
    const draftKey = `audit_draft_${selectedStoreId}_${auditDate}`;
    let savedDraft = null;
    try {
      const raw = localStorage.getItem(draftKey);
      if (raw) savedDraft = JSON.parse(raw);
    } catch {}

    if (skipNextDateFetchRef.current) {
      skipNextDateFetchRef.current = false;
    } else {
    fetchAuditForStoreAndDate(selectedStoreId, auditDate)
      .then(found => {
        if (!active) return;
        if (found) {
          setExistingDateAudit(found);
          setEditingAuditId(found.header.audit_id);
          if (savedDraft) {
            setCounts({ ...found.counts, ...savedDraft });
            showToast(t('draftRestored'), 'info');
          } else {
            setCounts(found.counts);
          }
        } else {
          setExistingDateAudit(null);
          setEditingAuditId(prev => (prev && prev.startsWith('A-') ? prev : null));
          if (savedDraft) {
            setCounts(savedDraft);
            showToast(t('draftRestored'), 'info');
          } else {
            setCounts({});
          }
        }
      })
      .catch(err => {
        console.error(err);
        if (!active) return;
        if (savedDraft) setCounts(savedDraft);
      });
    }

    // Date guardrail (both roles): latest approved audit DATE
    fetchLatestStoreAuditDate(selectedStoreId)
      .then(d => { if (active) setLastAuditDate(d); })
      .catch(console.error);

    return () => { active = false; };
  }, [selectedStoreId, auditDate, role]);

  // ─── COUNT INPUT HANDLERS ──────────────────────────────────────────────────

  const handleCountChange = (ingId, val) => {
    setCounts(prev => {
      const next = { ...prev, [ingId]: val };
      // Auto-save draft
      if (selectedStoreId) {
        localStorage.setItem(`audit_draft_${selectedStoreId}_${auditDate}`, JSON.stringify(next));
      }
      return next;
    });
    if (val !== '' && val !== null && val !== undefined) {
      setMustRecountIds(prev => {
        if (!prev[ingId]) return prev;
        const next = { ...prev };
        delete next[ingId];
        return next;
      });
    }
  };

  const handleClearDraft = () => {
    if (confirm(t('confirmDelete'))) {
      setCounts({});
      if (selectedStoreId) {
        localStorage.removeItem(`audit_draft_${selectedStoreId}_${auditDate}`);
      }
    }
  };

  // Fool-proofing: switching the store mid-count discards the typed counts —
  // they were most likely entered for the wrong store, and carrying them over
  // would book one store's numbers to another. While EDITING an audit, a
  // manual store switch cancels the edit entirely — otherwise the submit
  // would re-book the old audit (editingAuditId) to the newly picked store.
  const changeStore = (id) => {
    if (id === selectedStoreId) return
    if (editingAuditId) {
      setEditingAuditId(null);
      showToast(t('cancelEdit'), 'info');
    }
    setCounts({});
    setSelectedStoreId(id);
  };

  // ─── SUBMIT AUDIT ──────────────────────────────────────────────────────────

  const handleSubmitAudit = () => {
    const selectedStore = stores.find(s => s.store_id === selectedStoreId);
    if (!selectedStore) {
      showToast(t('noStoreChosen'), 'warning');
      return;
    }

    // Date guardrails (defense in depth — the modal also blocks these)
    if (isFutureDate) {
      showToast(t('futureDateBlock'), 'warning');
      return;
    }
    if (isBackdated && role !== 'manager') {
      showToast(t('backdateBlock'), 'warning');
      return;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      showToast('📶 Нет подключения к интернету. Данные в безопасности на телефоне. Подключитесь к Wi-Fi и нажмите "Отправить".', 'warning');
      return;
    }

    // Two-strike recount gate (for employees/baristas):
    // 1) Block if any previously cleared recount item was left blank.
    if (role !== 'manager') {
      const stillBlankIds = Object.keys(mustRecountIds).map(Number).filter(id => {
        const v = counts[id];
        return v === undefined || v === null || v === '';
      });
      if (stillBlankIds.length > 0) {
        const names = stillBlankIds
          .map(id => ingredients.find(i => i.ingredient_id === id))
          .filter(Boolean)
          .map(i => `${i.ingredient_name} (${i.unit})`);
        showToast(`${t('recountUnfilledBlock')} ${names.slice(0, 3).join(', ')}${names.length > 3 ? '…' : ''}`, 'warning');
        setSelectedCategory('all');
        setSearch('');
        setTimeout(() => {
          const el = inputRefs.current[stillBlankIds[0]];
          if (el) { el.focus(); el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }
        }, 50);
        return;
      }

      // 2) Strike 1: any flagged item NOT yet recounted -> hard popup, NO push-through, clears those entries.
      const firstTimeFlagged = auditRisks.flaggedItems.filter(r => !recountedIds[r.ingredientId]);
      if (firstTimeFlagged.length > 0) {
        setRecountPopupItems(firstTimeFlagged);
        return;
      }
    }

    // Strike 2 (all flagged items already recounted once) or all clean -> confirmation modal
    setConfirmOpen(true);
  };

  const handleConfirmRecountClear = () => {
    if (!recountPopupItems || recountPopupItems.length === 0) {
      setRecountPopupItems(null);
      return;
    }
    const clearedIds = recountPopupItems.map(r => r.ingredientId);
    setCounts(prev => {
      const next = { ...prev };
      for (const id of clearedIds) next[id] = '';
      if (selectedStoreId) {
        localStorage.setItem(`audit_draft_${selectedStoreId}_${auditDate}`, JSON.stringify(next));
      }
      return next;
    });
    setRecountedIds(prev => {
      const next = { ...prev };
      for (const id of clearedIds) next[id] = true;
      return next;
    });
    setMustRecountIds(prev => {
      const next = { ...prev };
      for (const id of clearedIds) next[id] = true;
      return next;
    });
    setRecountPopupItems(null);
    setSelectedCategory('all');
    setSearch('');
    setTimeout(() => {
      const firstEl = inputRefs.current[clearedIds[0]];
      if (firstEl) {
        firstEl.focus();
        firstEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }, 80);
  };

  const confirmSubmitAudit = async () => {
    const selectedStore = stores.find(s => s.store_id === selectedStoreId);
    if (!selectedStore) {
      setConfirmOpen(false);
      return;
    }

    // Risk-gated approval:
    //   - Manager submissions always save as 'approved'
    //   - Barista submissions with 0 flagged items auto-approve ('approved')
    //   - Barista submissions with >= 1 flagged item enter as 'pending' for manager review
    const targetStatus = role === 'manager'
      ? 'approved'
      : (auditRisks.flaggedItems.length > 0 ? 'pending' : 'approved');

    setSaving(true);
    try {
      const ingredientNames = Object.fromEntries(ingredients.map(i => [i.ingredient_id, i.ingredient_name]));
      const saved = await saveAudit({
        auditId: editingAuditId || existingDateAudit?.header?.audit_id || undefined,
        storeId: selectedStore.store_id,
        storeCode: selectedStore.store_code,
        storeName: selectedStore.store_name,
        auditDate,
        auditTimestamp: existingDateAudit?.header?.audit_timestamp || undefined,
        counts,
        status: targetStatus,
        ingredientNames
      });

      localStorage.removeItem(`audit_draft_${selectedStoreId}_${auditDate}`);
      setRecountedIds({});
      setMustRecountIds({});
      setEditingAuditId(saved.id);
      setExistingDateAudit({
        header: {
          audit_id: saved.id,
          store_id: selectedStore.store_id,
          store_code: selectedStore.store_code,
          audit_date: saved.auditDate || auditDate,
          audit_timestamp: saved.auditTimestamp,
          status: targetStatus,
        },
        counts: { ...counts },
      });
      showToast(targetStatus === 'pending' ? t('savedPendingSuccess') : t('saveSuccess'), targetStatus === 'pending' ? 'warning' : 'success');

      // Reload baseline
      const newBaseline = await fetchStoreExpectedStock(selectedStoreId);
      setExpectedBaseline(newBaseline);

      if (role === 'manager') {
        loadHistory();
      }
    } catch (err) {
      const isNetErr = (typeof navigator !== 'undefined' && !navigator.onLine) || 
                       (err.message && (err.message.includes('fetch') || err.message.includes('Network') || err.message.includes('Failed')));
      if (isNetErr) {
        showToast('📶 Связь прервалась: ваши цифры сохранены на этом телефоне. Подойдите к зоне Wi-Fi и повторите отправку.', 'warning');
      } else {
        showToast('Error saving audit: ' + err.message, 'error');
      }
    } finally {
      setSaving(false);
      setConfirmOpen(false);
    }
  };

  const handleStartEdit = async (audit) => {
    try {
      setSaving(true);
      const details = await fetchAuditDetails(audit.audit_id);
      const loadedCounts = {};
      for (const d of details) {
        loadedCounts[d.ingredient_id] = d.count_quantity;
      }
      skipNextDateFetchRef.current = true;
      setEditingAuditId(audit.audit_id);
      setExistingDateAudit({ header: audit, counts: loadedCounts });
      setSelectedStoreId(audit.store_id);
      setAuditDate(audit.audit_date);
      setCounts(loadedCounts);
      setActiveTab('count');
      showToast(`${t('editingNotice')}: ${audit.audit_id}`, 'info');
    } catch (err) {
      showToast('Error loading audit for edit: ' + err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleCancelEdit = () => {
    setEditingAuditId(null);
    setCounts({});
  };

  // ─── HISTORY HANDLERS (MANAGER) ───────────────────────────────────────────

  const loadHistory = async () => {
    setLoadingHistory(true);
    try {
      const sId = historyFilterStore === 'all' ? null : parseInt(historyFilterStore, 10);
      const rows = await fetchAuditHistory(sId, 100);
      setHistoryList(rows);
    } catch (err) {
      showToast('Error loading history: ' + err.message, 'error');
    } finally {
      setLoadingHistory(false);
    }
  };

  useEffect(() => {
    if (role === 'manager') {
      loadHistory();
    }
  }, [role, activeTab, historyFilterStore]);

  const toggleExpandAudit = async (audit) => {
    const auditId = typeof audit === 'string' ? audit : audit.audit_id;
    const storeId = typeof audit === 'string' ? null : audit.store_id;
    if (expandedAuditId === auditId) {
      setExpandedAuditId(null);
      return;
    }
    setExpandedAuditId(auditId);
    try {
      const tasks = [];
      if (!auditDetailsMap[auditId]) {
        tasks.push(
          fetchAuditDetails(auditId).then(details => {
            setAuditDetailsMap(prev => ({ ...prev, [auditId]: details }));
          })
        );
      }
      if (storeId && !historyExpectedMap[storeId]) {
        tasks.push(
          fetchStoreExpectedStock(storeId).then(base => {
            setHistoryExpectedMap(prev => ({ ...prev, [storeId]: base }));
          })
        );
      }
      await Promise.all(tasks);
    } catch (err) {
      showToast('Error loading audit details: ' + err.message, 'error');
    }
  };

  const handleStatusChange = async (auditId, newStatus) => {
    try {
      await updateAuditStatus(auditId, newStatus);
      setHistoryList(prev => prev.map(a => a.audit_id === auditId ? { ...a, status: newStatus } : a));
      showToast(`Audit ${auditId} marked as ${newStatus}`, 'success');
    } catch (err) {
      showToast('Status update error: ' + err.message, 'error');
    }
  };

  const handleDeleteAudit = async (auditId) => {
    if (!confirm(t('confirmDelete'))) return;
    try {
      await deleteAudit(auditId);
      setHistoryList(prev => prev.filter(a => a.audit_id !== auditId));
      showToast(`Audit ${auditId} deleted`, 'info');
    } catch (err) {
      showToast('Delete error: ' + err.message, 'error');
    }
  };

  const handleExportCsv = (audit, details) => {
    if (!details || details.length === 0) return;
    let csv = '\uFEFFIngredient,Type,Quantity,Unit\n';
    for (const d of details) {
      csv += `"${d.ingredient_name}","${d.product_type}",${d.count_quantity},"${d.unit}"\n`;
    }
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `audit_${audit.store_code}_${audit.audit_date}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // ─── TOAST ─────────────────────────────────────────────────────────────────

  const showToast = (message, type = 'info') => {
    setToast({ message, type });
    setTimeout(() => setToast(null), 3500);
  };

  // ─── COMPUTED STATS & CATEGORIES ──────────────────────────────────────────

  const categoryList = useMemo(() => {
    const countsPerCat = {};
    ingredients.forEach(i => {
      const pt = resolveProductType(i);
      const cat = pt?.id || 'other';
      countsPerCat[cat] = (countsPerCat[cat] || 0) + 1;
    });
    const keys = Object.keys(countsPerCat).sort((a, b) => {
      if (a === 'other') return 1;
      if (b === 'other') return -1;
      return countsPerCat[b] - countsPerCat[a];
    });
    return [
      { key: 'all', label: t('allCategories'), icon: '✨', count: ingredients.length },
      ...keys.map(k => {
        const pt = PRODUCT_TYPE_MAP[k] || PRODUCT_TYPE_MAP['other'];
        return {
          key: k,
          label: lang === 'ru' ? pt.nameRu : pt.nameEn,
          icon: PRODUCT_TYPE_ICONS[k] || '📦',
          count: countsPerCat[k]
        };
      })
    ];
  }, [ingredients, lang, t]);

  const groupedIngredients = useMemo(() => {
    const q = search.toLowerCase().trim();
    const groups = [];
    const catMap = new Map();

    categoryList.forEach(c => {
      if (c.key !== 'all') {
        catMap.set(c.key, { ...c, items: [] });
      }
    });

    ingredients.forEach(ing => {
      const catKey = resolveProductType(ing)?.id || 'other';
      const matchCat = selectedCategory === 'all' || catKey === selectedCategory;
      const matchSearch = !q || ing.ingredient_name.toLowerCase().includes(q);

      if (matchCat && matchSearch) {
        if (!catMap.has(catKey)) {
          catMap.set(catKey, {
            key: catKey,
            label: catKey,
            icon: '📦',
            count: 0,
            items: []
          });
        }
        catMap.get(catKey).items.push(ing);
      }
    });

    catMap.forEach(group => {
      if (group.items.length > 0) {
        groups.push(group);
      }
    });

    return groups;
  }, [categoryList, ingredients, search, selectedCategory]);

  const visibleIngredientIds = useMemo(() => {
    const ids = [];
    groupedIngredients.forEach(g => {
      g.items.forEach(i => ids.push(i.ingredient_id));
    });
    return ids;
  }, [groupedIngredients]);

  const handleInputKeyDown = (e, ingId) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const currentIndex = visibleIngredientIds.indexOf(ingId);
      if (currentIndex !== -1 && currentIndex < visibleIngredientIds.length - 1) {
        const nextId = visibleIngredientIds[currentIndex + 1];
        const nextInput = inputRefs.current[nextId];
        if (nextInput) {
          nextInput.focus();
          nextInput.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      } else {
        e.target.blur();
      }
    }
  };

  const filledCount = useMemo(() => {
    return ingredients.filter(i => counts[i.ingredient_id] !== undefined && counts[i.ingredient_id] !== '').length;
  }, [ingredients, counts]);

  const auditRisks = useMemo(() => evaluateAuditRisks({
    ingredients,
    counts,
    expectedMap: expectedBaseline.expected,
    lastAuditMap: expectedBaseline.lastAudit,
    lang,
  }), [ingredients, counts, expectedBaseline, lang]);

  const pendingHistoryCount = useMemo(
    () => historyList.filter(a => a.status === 'pending').length,
    [historyList]
  );

  const visibleHistoryList = useMemo(() => {
    const base = historyFilterStatus === 'pending'
      ? historyList.filter(a => a.status === 'pending')
      : historyList;
    return [...base].sort((a, b) => {
      const ap = a.status === 'pending' ? 0 : 1;
      const bp = b.status === 'pending' ? 0 : 1;
      if (ap !== bp) return ap - bp;
      return String(b.audit_date).localeCompare(String(a.audit_date));
    });
  }, [historyList, historyFilterStatus]);

  // ─── RENDER LOGIN SCREEN IF NO ROLE ────────────────────────────────────────

  if (!role) {
    return <LoginScreen onLogin={handleLogin} t={t} lang={lang} onToggleLang={toggleLang} />;
  }

  const selectedStore = stores.find(s => s.store_id === selectedStoreId);

  // ─── DATE GUARDRAILS ─────────────────────────────────────────────────────
  // Future-dated audits are never legitimate (device clock drift or fat-finger)
  // — blocked for everyone. Backdated audits corrupt the ledger's event order,
  // so baristas are hard-blocked; managers may override (legit corrections).
  const todayStr = new Date().toLocaleDateString('en-CA');
  const isFutureDate = auditDate > todayStr;
  const isBackdated = Boolean(lastAuditDate) && auditDate < lastAuditDate;
  const dateBlocked = isFutureDate || (isBackdated && role !== 'manager');

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 text-slate-800">
      {/* ── Top App Bar (Mobile-first, Uncrammed) ────────────────────────── */}
      <header className="bg-white border-b border-slate-200 sticky top-0 z-30 shadow-xs">
        <div className="max-w-xl mx-auto px-4 h-13 sm:h-14 flex items-center justify-between gap-2">
          {/* Left: Brand & Store Title */}
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="text-xl sm:text-2xl shrink-0">📝</span>
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                <span className="font-extrabold text-slate-900 tracking-tight text-sm sm:text-base whitespace-nowrap">
                  {t('appTitle')}
                </span>
                <span className={`text-[9px] sm:text-[10px] uppercase font-extrabold px-1.5 py-0.5 rounded-full shrink-0 ${
                  role === 'manager' 
                    ? 'bg-purple-100 text-purple-700 border border-purple-200/60' 
                    : 'bg-blue-100 text-blue-700 border border-blue-200/60'
                }`}>
                  {role === 'manager' ? (lang === 'ru' ? 'Менеджер' : 'Manager') : (lang === 'ru' ? 'Бариста' : 'Barista')}
                </span>
              </div>
              <p className="text-[11px] text-slate-500 font-medium truncate leading-tight mt-0.5 flex items-center gap-1">
                <span>📍</span> <span>{selectedStore ? selectedStore.store_name : t('noStoreChosen')}</span>
              </p>
            </div>
          </div>

          {/* Right: Controls (Language + Sign out) */}
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {/* Language Switcher */}
            <button
              onClick={toggleLang}
              className="px-2.5 py-1 text-xs font-bold rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 transition-colors"
            >
              {lang.toUpperCase()}
            </button>

            {/* Logout Button */}
            <button
              onClick={handleLogout}
              className="text-xs text-slate-500 hover:text-red-600 px-2 py-1 rounded-lg border border-transparent hover:border-slate-200 transition-colors flex items-center gap-1 whitespace-nowrap"
              title={t('signOut')}
            >
              <span className="text-sm">🚪</span>
              <span className="hidden sm:inline font-medium">{t('signOut')}</span>
            </button>
          </div>
        </div>

        {/* Manager Mode: Dedicated Segmented Control Bar */}
        {role === 'manager' && (
          <div className="bg-slate-100/70 border-t border-slate-200/70 px-3 py-1.5">
            <div className="max-w-md mx-auto grid grid-cols-3 bg-slate-200/80 p-0.5 rounded-xl text-xs font-bold">
              <button
                onClick={() => setActiveTab('count')}
                className={`py-1.5 rounded-lg transition-all flex items-center justify-center gap-1.5 ${
                  activeTab === 'count'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <span>📝</span>
                <span>{t('countTab')}</span>
              </button>
              <button
                onClick={() => setActiveTab('history')}
                className={`py-1.5 rounded-lg transition-all flex items-center justify-center gap-1.5 ${
                  activeTab === 'history'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <span>🕒</span>
                <span>{t('historyTab')}</span>
                {pendingHistoryCount > 0 && (
                  <span className="ml-0.5 px-1.5 py-0.2 rounded-full bg-red-600 text-white text-[10px] font-extrabold leading-4">
                    {pendingHistoryCount}
                  </span>
                )}
              </button>
              <button
                onClick={() => setActiveTab('import')}
                className={`py-1.5 rounded-lg transition-all flex items-center justify-center gap-1.5 ${
                  activeTab === 'import'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <span>📎</span>
                <span>{t('importTab')}</span>
              </button>
            </div>
          </div>
        )}

        {/* Count View: Sticky Category Selector + Search Bar (Always 1-Tap Accessible) */}
        {activeTab === 'count' && !loadingInitial && selectedStoreId && (
          <div className="bg-slate-50/95 border-t border-slate-200/80 px-3 sm:px-4 py-1.5 sm:py-2">
            <div className="max-w-xl mx-auto flex items-center gap-2">
              {/* Category Dropdown (Primary thumb control) */}
              <div className="relative flex-1 min-w-0">
                <select
                  value={selectedCategory}
                  onChange={e => {
                    setSelectedCategory(e.target.value);
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                  className="w-full bg-white border border-slate-200 text-slate-800 text-xs sm:text-sm font-bold rounded-xl px-2.5 sm:px-3 py-1.5 sm:py-2 pr-7 focus:outline-none focus:ring-2 focus:ring-blue-500 shadow-xs appearance-none cursor-pointer truncate"
                >
                  {categoryList.map(cat => (
                    <option key={cat.key} value={cat.key}>
                      {cat.icon} {cat.label} ({cat.count})
                    </option>
                  ))}
                </select>
                <span className="absolute right-2.5 top-2 sm:top-2.5 text-slate-400 pointer-events-none text-xs">▼</span>
              </div>

              {/* Search Bar (Compact on mobile) */}
              <div className="relative w-32 sm:w-44 shrink-0">
                <input
                  type="text"
                  placeholder={t('searchPlaceholder')}
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  className="w-full bg-white border border-slate-200 rounded-xl px-2.5 py-1.5 sm:py-2 pl-7 pr-6 text-xs sm:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 shadow-xs truncate"
                />
                <span className="absolute left-2 top-2 sm:top-2.5 text-slate-400 text-xs">🔍</span>
                {search && (
                  <button onClick={() => setSearch('')} className="absolute right-2 top-1.5 sm:top-2 text-slate-400 text-xs font-bold">✕</button>
                )}
              </div>
            </div>
          </div>
        )}
      </header>

      {/* ── Main View Container ─────────────────────────────────────────── */}
      <main className="max-w-xl mx-auto w-full px-3 sm:px-4 py-3 sm:py-4 flex-1 pb-24">
        {loadingInitial ? (
          <div className="flex items-center justify-center py-20 text-slate-400">
            <span className="animate-spin text-2xl mr-2">⏳</span> Loading catalog...
          </div>
        ) : activeTab === 'count' ? (
          /* ── COUNT VIEW ────────────────────────────────────────────────── */
          <div className="space-y-3 sm:space-y-4">
            {/* Offline Notice Banner */}
            {!isOnline && (
              <div className="bg-amber-500 text-white px-3.5 py-2.5 rounded-2xl flex items-center justify-between text-xs font-bold shadow-xs">
                <div className="flex items-center gap-2">
                  <span className="text-sm">📶</span>
                  <span>Режим офлайн: ваши данные надежно сохраняются на телефоне</span>
                </div>
                <span className="text-[10px] bg-amber-600 px-2 py-0.5 rounded-full font-mono uppercase tracking-wide">Offline</span>
              </div>
            )}

            {/* Editing / 1-per-day Same-Day Audit Notice Banner */}
            {editingAuditId && (
              <div className="bg-amber-50 border border-amber-200 text-amber-900 px-3.5 py-2.5 rounded-2xl flex items-center justify-between text-xs font-medium shadow-xs">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-base shrink-0">✏️</span>
                  <div className="min-w-0">
                    <span className="block truncate">
                      <strong>{t('editingNotice')}:</strong> <span className="font-mono font-bold">{editingAuditId}</span> ({selectedStore?.store_name})
                    </span>
                    {existingDateAudit && (
                      <span className="block text-[11px] text-amber-800/90 mt-0.5">
                        {t('existingAuditNotice')}
                      </span>
                    )}
                  </div>
                </div>
                {(!existingDateAudit || role === 'manager') && (
                  <button
                    onClick={handleCancelEdit}
                    className="bg-amber-200/70 hover:bg-amber-200 text-amber-900 px-2 py-1 rounded-lg font-bold transition-colors shrink-0 ml-2"
                  >
                    ✕ {t('cancelEdit')}
                  </button>
                )}
              </div>
            )}

            {!selectedStore ? (
              /* Fool-proofing: no store chosen yet — block counting entirely
                 so typed numbers can never leak across stores. */
              <div className="bg-white rounded-2xl border-2 border-dashed border-blue-300 p-6 text-center">
                <div className="text-3xl mb-2">📍</div>
                <h3 className="text-base font-bold text-slate-900">{t('chooseStorePrompt')}</h3>
                <p className="text-xs text-slate-500 mt-1 mb-4">{t('chooseStoreHint')}</p>
                <div className="grid grid-cols-2 gap-2 text-left">
                  {stores.map(s => (
                    <button
                      key={s.store_id}
                      onClick={() => changeStore(s.store_id)}
                      className="px-3 py-3 rounded-xl border border-slate-200 bg-white hover:border-blue-500 hover:bg-blue-50 active:bg-blue-100 text-xs sm:text-sm font-bold text-slate-800 transition-colors truncate"
                    >
                      📍 {s.store_name} <span className="text-slate-400 font-semibold">({s.store_code})</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
            <>
            {/* Header Control Panel (Store Selector, Date & Progress) */}
            <div className="bg-white rounded-2xl border border-slate-200 p-3 sm:p-4 shadow-xs space-y-3">
              <div className="grid grid-cols-2 gap-2 sm:gap-3">
                {/* Store Picker */}
                <div>
                  <label className="block text-[11px] font-bold text-slate-500 mb-1 flex items-center gap-1">
                    <span>📍</span> <span>{t('selectStore')}</span>
                  </label>
                  <div className="relative">
                    <select
                      value={selectedStoreId || ''}
                      onChange={e => changeStore(e.target.value ? Number(e.target.value) : null)}
                      className="w-full bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-800 text-xs sm:text-sm font-bold rounded-xl px-2.5 sm:px-3 py-2 pr-7 focus:ring-2 focus:ring-blue-500 focus:outline-none transition-colors appearance-none cursor-pointer truncate"
                    >
                      <option value="" disabled>— {t('selectStore')} —</option>
                      {stores.map(s => (
                        <option key={s.store_id} value={s.store_id}>
                          {s.store_name} ({s.store_code})
                        </option>
                      ))}
                    </select>
                    <span className="absolute right-2.5 top-2.5 text-slate-400 pointer-events-none text-xs">▼</span>
                  </div>
                </div>

                {/* Date Picker */}
                <div>
                  <label className="block text-[11px] font-bold text-slate-500 mb-1 flex items-center gap-1">
                    <span>📅</span> <span>{t('auditDate')}</span>
                  </label>
                  <input
                    type="date"
                    value={auditDate}
                    onChange={e => setAuditDate(e.target.value)}
                    className="w-full bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-800 text-xs sm:text-sm font-semibold rounded-xl px-2 sm:px-3 py-1.5 focus:ring-2 focus:ring-blue-500 focus:outline-none transition-colors"
                  />
                </div>
              </div>

              {/* Progress Tracker */}
              <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-xs">
                <div className="flex items-center gap-2">
                  <span className="font-semibold text-slate-600">
                    {t('fillProgress')}: <span className="font-black text-blue-600">{filledCount}</span> / {ingredients.length}
                  </span>
                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200/50">
                    {Math.round((filledCount / (ingredients.length || 1)) * 100)}%
                  </span>
                  {auditRisks.flaggedItems.length > 0 && (
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                      auditRisks.highCount > 0
                        ? 'bg-red-100 text-red-800 border-red-200'
                        : 'bg-amber-100 text-amber-900 border-amber-200'
                    }`}>
                      ⚠️ {auditRisks.flaggedItems.length} {t('flaggedCount')}
                    </span>
                  )}
                </div>

                {filledCount > 0 && (
                  <button
                    onClick={handleClearDraft}
                    className="text-[11px] font-medium text-slate-400 hover:text-red-500 transition-colors"
                  >
                    {t('clearDraft')}
                  </button>
                )}
              </div>

              {/* Progress Bar Track */}
              <div className="w-full bg-slate-100 rounded-full h-1.5 overflow-hidden -mt-1">
                <div 
                  className="bg-gradient-to-r from-blue-500 to-indigo-600 h-1.5 rounded-full transition-all duration-300"
                  style={{ width: `${(filledCount / (ingredients.length || 1)) * 100}%` }}
                />
              </div>
            </div>

            {/* ── Ingredients List Grouped by Vertical Sections ("Walk the Store" Flow) ── */}
            <div className="space-y-4">
              {groupedIngredients.length === 0 ? (
                <div className="text-center py-12 bg-white rounded-2xl border border-slate-200 text-slate-400 text-xs sm:text-sm">
                  🔍 {lang === 'ru' ? 'Ингредиенты не найдены' : 'No matching ingredients found'}
                </div>
              ) : (
                groupedIngredients.map(group => {
                  const catFilled = group.items.filter(i => counts[i.ingredient_id] !== undefined && counts[i.ingredient_id] !== '').length;
                  const isComplete = catFilled === group.items.length && group.items.length > 0;

                  return (
                    <div key={group.key} className="space-y-2">
                      {/* Category Section Header */}
                      <div className="bg-slate-100/90 py-2 px-3 rounded-xl flex items-center justify-between border border-slate-200/80 shadow-2xs">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="text-base shrink-0">{group.icon}</span>
                          <span className="font-extrabold text-xs sm:text-sm text-slate-800 tracking-tight truncate">
                            {group.label}
                          </span>
                        </div>
                        <span className={`text-[11px] font-bold px-2 py-0.5 rounded-full shrink-0 flex items-center gap-1 ${
                          isComplete 
                            ? 'bg-emerald-100 text-emerald-800 border border-emerald-300' 
                            : 'bg-white text-slate-600 border border-slate-200'
                        }`}>
                          {isComplete && <span>✓</span>}
                          <span>{catFilled} / {group.items.length}</span>
                        </span>
                      </div>

                      {/* Items in this Category */}
                      <div className="space-y-2">
                        {group.items.map(ing => {
                          const currentVal = counts[ing.ingredient_id] ?? '';
                          const lastVal = expectedBaseline.lastAudit[ing.ingredient_id];
                          const expVal = expectedBaseline.expected[ing.ingredient_id];
                          const hasLast = lastVal !== undefined && lastVal !== null;
                          const hasExp = expVal !== undefined && expVal !== null;
                          const isFilled = currentVal !== '' && currentVal !== null && currentVal !== undefined;
                          const risk = auditRisks.byIngredientId[ing.ingredient_id] || null;
                          const needsRecount = Boolean(mustRecountIds[ing.ingredient_id]);
                          const isHighRisk = risk?.severity === 'high';
                          const isMedRisk = risk?.severity === 'medium';

                          return (
                            <div 
                              key={ing.ingredient_id}
                              onClick={() => inputRefs.current[ing.ingredient_id]?.focus()}
                              className={`rounded-2xl border p-3 flex items-center justify-between gap-3 transition-all cursor-pointer ${
                                needsRecount
                                  ? 'border-red-500 bg-red-50/80 shadow-xs ring-2 ring-red-400/30'
                                  : isHighRisk
                                  ? 'border-red-400 bg-red-50/60 shadow-xs ring-1 ring-red-400/20'
                                  : isMedRisk
                                    ? 'border-amber-300 bg-amber-50/50 shadow-xs'
                                    : isFilled 
                                      ? 'border-blue-300 bg-blue-50/20 shadow-xs ring-1 ring-blue-500/10' 
                                      : 'border-slate-200 bg-white hover:border-slate-300 shadow-2xs'
                              }`}
                            >
                              {/* Item Information */}
                              <div className="flex-1 min-w-0 pr-1">
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  <span className="font-bold text-slate-900 text-sm tracking-tight leading-snug">
                                    {ing.ingredient_name}
                                  </span>
                                  <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-600 border border-slate-200/60 uppercase shrink-0">
                                    {ing.unit}
                                  </span>
                                  {needsRecount && (
                                    <span className="text-[10px] font-extrabold px-1.5 py-0.5 rounded-md bg-red-600 text-white shrink-0">
                                      🔄 {t('recountBadge')} ({ing.unit})
                                    </span>
                                  )}
                                  {isFilled && !risk && !needsRecount && (
                                    <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-md bg-emerald-100 text-emerald-800 shrink-0 flex items-center gap-0.5">
                                      ✓
                                    </span>
                                  )}
                                  {risk && (
                                    <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded-md shrink-0 ${
                                      isHighRisk ? 'bg-red-100 text-red-800' : 'bg-amber-100 text-amber-900'
                                    }`}>
                                      {role === 'manager' && risk.pctStr ? `⚠️ ${risk.pctStr}` : '⚠️'}
                                    </span>
                                  )}
                                </div>

                                {/* Guardrail feedback: blind prompt for baristas, exact delta for managers */}
                                {risk && (
                                  <p className={`text-[11px] font-semibold mt-1 leading-snug ${
                                    isHighRisk ? 'text-red-700' : 'text-amber-800'
                                  }`}>
                                    {role === 'manager' ? risk.managerMsg : risk.baristaMsg}
                                  </p>
                                )}

                                {/* Baseline previous/expected count - STRICTLY for Manager (Blind Count for Baristas) */}
                                {role === 'manager' && (
                                  <div className="text-[11px] text-slate-400 mt-0.5 flex items-center gap-2 flex-wrap">
                                    {hasExp && (
                                      <span>
                                        {lang === 'ru' ? 'Расч.' : 'Est.'}: <strong className="text-slate-600 font-semibold">{formatNumber(Math.round(expVal * 10) / 10)}</strong> {ing.unit}
                                      </span>
                                    )}
                                    {hasLast ? (
                                      <span>
                                        {t('previousCount')}: <strong className="text-slate-500 font-medium">{formatNumber(lastVal)}</strong> {ing.unit}
                                      </span>
                                    ) : (
                                      !hasExp && <span className="italic text-slate-300">{t('previousCount')}: —</span>
                                    )}
                                  </div>
                                )}
                              </div>

                              {/* Numeric Input */}
                              <div className="shrink-0 flex items-center gap-1.5" onClick={e => e.stopPropagation()}>
                                <input
                                  ref={el => inputRefs.current[ing.ingredient_id] = el}
                                  type="text"
                                  inputMode="decimal"
                                  pattern="[0-9]*[.,]?[0-9]*"
                                  placeholder="—"
                                  value={currentVal}
                                  onFocus={e => e.target.select()}
                                  onKeyDown={e => handleInputKeyDown(e, ing.ingredient_id)}
                                  onChange={e => handleCountChange(ing.ingredient_id, e.target.value)}
                                  className={`w-24 sm:w-28 py-2 px-2.5 text-right font-extrabold text-base sm:text-lg rounded-xl border focus:outline-none transition-all ${
                                    isFilled
                                      ? 'bg-blue-50/70 border-blue-400 text-blue-950 focus:ring-2 focus:ring-blue-500 focus:bg-white'
                                      : 'bg-slate-50/80 border-slate-200 text-slate-800 placeholder:text-slate-300 focus:bg-white focus:border-blue-400 focus:ring-2 focus:ring-blue-500'
                                  }`}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Bottom Submit Sticky Bar */}
            <div className="sticky bottom-3 sm:bottom-4 pt-2 z-20 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
              <button
                onClick={handleSubmitAudit}
                disabled={saving}
                className={`w-full py-3.5 font-bold rounded-2xl shadow-lg flex items-center justify-center gap-2 transition-all active:scale-[0.99] disabled:opacity-50 text-white ${
                  editingAuditId
                    ? 'bg-amber-600 hover:bg-amber-700 shadow-amber-500/25 ring-2 ring-amber-400/40'
                    : 'bg-blue-600 hover:bg-blue-700 shadow-blue-500/25'
                }`}
              >
                {saving ? (
                  <span>⏳ {t('saving')}</span>
                ) : (
                  <>
                    <span>{editingAuditId ? '🔄' : '✓'}</span>
                    <span className="text-base tracking-wide">
                      {editingAuditId ? `${t('updateCount')} (${editingAuditId})` : `${t('saveCount')} (${filledCount} ${t('itemsCounted')})`}
                    </span>
                  </>
                )}
              </button>
            </div>
            </>
            )}
          </div>
        ) : activeTab === 'import' && role === 'manager' ? (
          /* ── CSV IMPORT VIEW (MANAGER ONLY) ────────────────────────────── */
          <ImportCsvTab
            t={t}
            lang={lang}
            ingredients={ingredients}
            stores={stores}
            showToast={showToast}
          />
        ) : (
          /* ── HISTORY VIEW (MANAGER) ─────────────────────────────────────── */
          <div className="space-y-4">
            {/* History Filter Bar */}
            <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-xs flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2 flex-wrap">
                <div className="flex bg-slate-100 p-0.5 rounded-xl text-xs font-bold">
                  <button
                    onClick={() => setHistoryFilterStatus('all')}
                    className={`px-2.5 py-1 rounded-lg transition-colors ${historyFilterStatus === 'all' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'}`}
                  >
                    {t('allStatuses')} ({historyList.length})
                  </button>
                  <button
                    onClick={() => setHistoryFilterStatus('pending')}
                    className={`px-2.5 py-1 rounded-lg transition-colors flex items-center gap-1 ${historyFilterStatus === 'pending' ? 'bg-white text-amber-800 shadow-xs' : 'text-slate-600 hover:text-slate-900'}`}
                  >
                    <span>⏳ {t('pendingOnly')}</span>
                    <span className={`px-1.5 rounded-full text-[10px] font-extrabold ${pendingHistoryCount > 0 ? 'bg-red-600 text-white' : 'bg-slate-200 text-slate-600'}`}>
                      {pendingHistoryCount}
                    </span>
                  </button>
                </div>

                <select
                  value={historyFilterStore}
                  onChange={e => setHistoryFilterStore(e.target.value)}
                  className="bg-slate-50 border border-slate-200 text-slate-800 text-xs sm:text-sm font-medium rounded-xl px-3 py-1.5 focus:outline-none"
                >
                  <option value="all">{lang === 'ru' ? 'Все филиалы' : 'All Stores'}</option>
                  {stores.map(s => (
                    <option key={s.store_id} value={s.store_id}>{s.store_name} ({s.store_code})</option>
                  ))}
                </select>
              </div>

              <button
                onClick={loadHistory}
                className="text-xs text-slate-600 hover:text-slate-900 bg-slate-100 hover:bg-slate-200 px-3 py-1.5 rounded-lg transition-colors font-medium"
              >
                ↻ {lang === 'ru' ? 'Обновить' : 'Refresh'}
              </button>
            </div>

            {/* History List */}
            {loadingHistory ? (
              <div className="text-center py-12 text-slate-400">Loading audit history...</div>
            ) : visibleHistoryList.length === 0 ? (
              <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center text-slate-400">
                {t('noAuditsFound')}
              </div>
            ) : (
              <div className="space-y-3">
                {visibleHistoryList.map(audit => {
                  const isExpanded = expandedAuditId === audit.audit_id;
                  const details = auditDetailsMap[audit.audit_id] || [];
                  const storeBase = historyExpectedMap[audit.store_id];
                  const detailCounts = Object.fromEntries(details.map(d => [d.ingredient_id, d.count_quantity]));
                  const detailRisks = (isExpanded && details.length > 0 && storeBase)
                    ? evaluateAuditRisks({
                        ingredients: details,
                        counts: detailCounts,
                        expectedMap: storeBase.expected,
                        lastAuditMap: storeBase.lastAudit,
                        lang,
                      })
                    : { flaggedItems: [], byIngredientId: {}, highCount: 0, mediumCount: 0 };

                  return (
                    <div key={audit.audit_id} className={`bg-white rounded-2xl border shadow-xs overflow-hidden ${audit.status === 'pending' ? 'border-amber-300 ring-1 ring-amber-200' : 'border-slate-200'}`}>
                      <div className="p-3.5 sm:p-4 space-y-2.5">
                        {/* Top Summary Row */}
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <span className="font-mono text-xs px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 font-extrabold shrink-0">
                              {audit.audit_id}
                            </span>
                            <div className="min-w-0">
                              <span className="font-bold text-slate-900 text-sm truncate block">{audit.store_name}</span>
                              <div className="text-[11px] text-slate-400 flex items-center gap-1.5 truncate">
                                <span>📅 {audit.audit_date}</span>
                                <span>• {audit.items_counted} {lang === 'ru' ? 'поз.' : 'items'}</span>
                              </div>
                            </div>
                          </div>

                          <span className={`text-[11px] px-2.5 py-0.5 rounded-full font-bold shrink-0 ${
                            audit.status === 'approved' 
                              ? 'bg-emerald-100 text-emerald-800' 
                              : audit.status === 'rejected'
                                ? 'bg-red-100 text-red-800'
                                : 'bg-amber-100 text-amber-800'
                          }`}>
                            {audit.status === 'approved' ? t('statusApproved') : audit.status === 'rejected' ? t('statusRejected') : t('statusPending')}
                          </span>
                        </div>

                        {/* Action Bar (Clean, uncluttered on mobile) */}
                        <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-1.5 flex-wrap">
                          <div className="flex items-center gap-1.5">
                            {audit.status !== 'approved' && (
                              <button
                                onClick={() => handleStatusChange(audit.audit_id, 'approved')}
                                className="text-xs bg-emerald-50 hover:bg-emerald-100 text-emerald-700 font-bold px-2.5 py-1 rounded-md transition-colors"
                              >
                                ✓ {t('approve')}
                              </button>
                            )}
                            {audit.status !== 'rejected' && (
                              <button
                                onClick={() => handleStatusChange(audit.audit_id, 'rejected')}
                                className="text-xs bg-red-50 hover:bg-red-100 text-red-700 font-bold px-2 py-1 rounded-md transition-colors"
                              >
                                ✕ {t('reject')}
                              </button>
                            )}
                            <button
                              onClick={() => handleStartEdit(audit)}
                              className="text-xs bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200/80 font-bold px-2.5 py-1 rounded-lg transition-colors flex items-center gap-1 shadow-2xs"
                              title={t('updateCount')}
                            >
                              <span>✏️</span>
                              <span>{t('updateCount')}</span>
                            </button>
                          </div>

                          <div className="flex items-center gap-1 ml-auto">
                            <button
                              onClick={() => toggleExpandAudit(audit)}
                              className="text-xs bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold px-2.5 py-1 rounded-lg transition-colors"
                            >
                              {isExpanded ? t('hideDetails') : t('viewDetails')}
                            </button>
                            <button
                              onClick={() => handleDeleteAudit(audit.audit_id)}
                              className="text-xs text-slate-400 hover:text-red-600 p-1 rounded transition-colors"
                              title="Delete"
                            >
                              🗑️
                            </button>
                          </div>
                        </div>
                      </div>

                      {/* Expanded Drilldown */}
                      {isExpanded && (
                        <div className="border-t border-slate-100 bg-slate-50/50 p-4">
                          <div className="flex justify-between items-center mb-3">
                            <span className="text-xs font-semibold text-slate-600">Recorded Counts ({details.length} positions)</span>
                            <div className="flex items-center gap-2">
                              <button
                                onClick={() => handleStartEdit(audit)}
                                className="text-xs bg-amber-600 hover:bg-amber-700 text-white font-bold px-3 py-1.5 rounded-lg transition-colors flex items-center gap-1 shadow-xs"
                              >
                                <span>✏️</span>
                                <span>{t('updateCount')}</span>
                              </button>
                              <button
                                onClick={() => handleExportCsv(audit, details)}
                                className="text-xs text-blue-600 hover:text-blue-800 font-medium px-2 py-1"
                              >
                                📥 {t('exportCsv')}
                              </button>
                            </div>
                          </div>

                          {details.length === 0 ? (
                            <div className="text-xs text-slate-400 py-2">Loading line details...</div>
                          ) : (
                            <div className="space-y-3">
                              {/* At-Risk Items Review Panel (highlighted first for Manager approval) */}
                              {storeBase && (
                                detailRisks.flaggedItems.length > 0 ? (
                                  <div className="rounded-xl border border-red-200 bg-red-50/60 p-3 space-y-2">
                                    <div className="flex items-center justify-between gap-2">
                                      <span className="text-xs font-extrabold text-red-900">
                                        ⚠️ {t('riskSectionTitle')} ({detailRisks.flaggedItems.length})
                                      </span>
                                      <span className="text-[10px] font-bold text-red-700">
                                        🔴 {detailRisks.highCount} · 🟡 {detailRisks.mediumCount}
                                      </span>
                                    </div>
                                    <div className="space-y-1.5">
                                      {detailRisks.flaggedItems.map(r => (
                                        <div key={r.ingredientId} className={`rounded-lg border px-2.5 py-2 text-xs bg-white ${r.severity === 'high' ? 'border-red-300' : 'border-amber-300'}`}>
                                          <div className="flex items-center justify-between gap-2">
                                            <span className="font-bold text-slate-900 truncate">{r.ingredientName}</span>
                                            <span className={`text-[10px] font-extrabold px-1.5 py-0.5 rounded shrink-0 ${r.severity === 'high' ? 'bg-red-100 text-red-800' : 'bg-amber-100 text-amber-900'}`}>
                                              {r.pctStr || 'HIGH'}
                                            </span>
                                          </div>
                                          <p className={`text-[11px] mt-0.5 font-medium ${r.severity === 'high' ? 'text-red-700' : 'text-amber-800'}`}>
                                            {r.managerMsg}
                                          </p>
                                        </div>
                                      ))}
                                    </div>
                                  </div>
                                ) : (
                                  <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 px-3 py-2 text-xs font-semibold text-emerald-800">
                                    ✓ {t('allItemsClean')}
                                  </div>
                                )
                              )}

                              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2 max-h-80 overflow-y-auto pr-1">
                                {details.map(d => {
                                  const dr = detailRisks.byIngredientId[d.ingredient_id];
                                  return (
                                    <div key={d.ingredient_id} className={`rounded-lg border p-2 text-xs flex justify-between items-center ${
                                      dr?.severity === 'high' ? 'bg-red-50 border-red-300'
                                      : dr?.severity === 'medium' ? 'bg-amber-50 border-amber-300'
                                      : 'bg-white border-slate-200'
                                    }`}>
                                      <span className="truncate mr-2 font-medium text-slate-800">
                                        {dr ? '⚠️ ' : ''}{d.ingredient_name}
                                      </span>
                                      <span className="font-mono font-bold text-slate-900 whitespace-nowrap">
                                        {d.count_quantity} <span className="font-normal text-slate-400">{d.unit}</span>
                                      </span>
                                    </div>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </main>

      {/* ── Floating Scroll-to-Top Button ──────────────────────────────── */}
      {showScrollTop && (
        <button
          onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
          className="fixed bottom-24 right-4 z-40 bg-white/95 text-slate-700 hover:text-slate-900 border border-slate-300/80 w-11 h-11 rounded-full shadow-lg hover:shadow-xl active:scale-95 transition-all flex items-center justify-center backdrop-blur-xs font-black text-lg"
          title="Наверх"
          aria-label="Scroll to top"
        >
          ↑
        </button>
      )}

      {/* ── Strike 1: Mandatory Recount Popup (NO push-through; clears flagged entries) ── */}
      {recountPopupItems && recountPopupItems.length > 0 && (
        <div className="fixed inset-0 z-[70] bg-slate-900/70 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-5 space-y-3.5 max-h-[90vh] overflow-y-auto border-2 border-red-300">
            <div className="text-center">
              <div className="text-3xl mb-1">🔄</div>
              <h3 className="text-base font-extrabold text-red-900">{t('recountTitle')}</h3>
              <p className="text-xs text-slate-600 mt-1 leading-snug">{t('recountSubtitle')}</p>
            </div>

            <div className="max-h-56 overflow-y-auto space-y-2 pr-0.5">
              {recountPopupItems.map(r => (
                <div key={r.ingredientId} className="rounded-xl border border-red-200 bg-red-50/70 px-3 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-extrabold text-slate-900">{r.ingredientName}</span>
                    <span className="px-2 py-0.5 rounded-md bg-red-600 text-white font-extrabold text-[11px] uppercase shrink-0">
                      {r.unit}
                    </span>
                  </div>
                  <p className="text-[11px] text-red-800 font-medium mt-1 leading-snug">
                    {r.baristaMsg}
                  </p>
                </div>
              ))}
            </div>

            <button
              onClick={handleConfirmRecountClear}
              className="w-full py-3.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-sm font-extrabold shadow-lg shadow-red-500/25 active:scale-[0.98] transition-all"
            >
              🔄 {t('recountClearBtn')} ({recountPopupItems.length})
            </button>
          </div>
        </div>
      )}

      {/* ── Submit Confirmation Modal (Strike 2 keeps entries + push-through; or All Good) ── */}
      {confirmOpen && (() => {
        const selStore = stores.find(s => s.store_id === selectedStoreId);
        const filledCountNow = ingredients.filter(i => counts[i.ingredient_id] !== undefined && counts[i.ingredient_id] !== '').length;
        const totalCount = ingredients.length;
        const hasFlagged = auditRisks.flaggedItems.length > 0;
        const willBePending = role !== 'manager' && hasFlagged;
        return (
          <div
            className="fixed inset-0 z-[60] bg-slate-900/60 flex items-center justify-center p-4"
            onClick={() => setConfirmOpen(false)}
          >
            <div
              className="bg-white rounded-2xl shadow-2xl w-full max-w-sm p-5 space-y-3 max-h-[90vh] overflow-y-auto"
              onClick={e => e.stopPropagation()}
            >
              <div className="text-center">
                <div className="text-3xl mb-1">{hasFlagged ? '⚠️' : '✅'}</div>
                <h3 className="text-base font-extrabold text-slate-900">
                  {willBePending ? t('recountStillFlaggedTitle') : t('confirmTitle')}
                </h3>
              </div>

              <div className="bg-slate-50 rounded-xl px-4 py-3 space-y-1.5 text-sm">
                <div className="flex justify-between gap-3">
                  <span className="text-slate-500 font-semibold">📍 {t('confirmStore')}</span>
                  <span className="font-extrabold text-slate-900 truncate">{selStore ? `${selStore.store_name} (${selStore.store_code})` : '—'}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-slate-500 font-semibold">📅 {t('confirmDate')}</span>
                  <span className="font-bold text-slate-900 tabular-nums">{auditDate}</span>
                </div>
                <div className="flex justify-between gap-3">
                  <span className="text-slate-500 font-semibold">🔢 {t('confirmItems')}</span>
                  <span className="font-bold text-slate-900 tabular-nums">{filledCountNow} / {totalCount}</span>
                </div>
              </div>

              {hasFlagged && filledCountNow > 0 && !dateBlocked && (
                <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-2">
                  <p className="text-xs font-extrabold text-amber-950">
                    ⚠️ {willBePending ? t('recountStillFlaggedSubtitle') : `${t('confirmFlaggedHint')} (${auditRisks.flaggedItems.length})`}
                  </p>
                  <div className="max-h-40 overflow-y-auto space-y-1.5 pr-0.5">
                    {auditRisks.flaggedItems.map(r => (
                      <div key={r.ingredientId} className={`rounded-lg border px-2.5 py-1.5 text-[11px] bg-white ${r.severity === 'high' ? 'border-red-300 text-red-800' : 'border-amber-200 text-amber-900'}`}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-slate-900">{r.ingredientName}</span>
                          <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-bold text-[10px] uppercase shrink-0">{r.unit}</span>
                        </div>
                        <span className="block mt-0.5">{role === 'manager' ? r.managerMsg : r.baristaMsg}</span>
                      </div>
                    ))}
                  </div>
                  {willBePending && (
                    <p className="text-[11px] font-semibold text-amber-900 pt-1 border-t border-amber-200">
                      ⏳ {t('pendingApprovalNote')}
                    </p>
                  )}
                </div>
              )}

              {!hasFlagged && filledCountNow > 0 && !dateBlocked && role !== 'manager' && (
                <p className="text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2 text-center">
                  ✓ {t('autoApproveNote')}
                </p>
              )}

              {filledCountNow === 0 ? (
                <p className="text-xs font-semibold text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-center">
                  {t('confirmEmpty')}
                </p>
              ) : isFutureDate ? (
                <p className="text-xs font-semibold text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2 text-center">
                  📅 {t('futureDateBlock')}
                </p>
              ) : isBackdated ? (
                <p className={`text-xs font-semibold rounded-lg px-3 py-2 text-center border ${
                  role === 'manager'
                    ? 'text-amber-700 bg-amber-50 border-amber-200'
                    : 'text-red-600 bg-red-50 border-red-200'
                }`}>
                  📅 {t('backdateWarn')} {lastAuditDate ? `(${lastAuditDate})` : ''}
                </p>
              ) : filledCountNow < totalCount && !hasFlagged ? (
                <p className="text-xs font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 text-center">
                  {t('confirmIncomplete')}
                </p>
              ) : null}

              <div className="grid grid-cols-2 gap-2">
                <button
                  onClick={() => setConfirmOpen(false)}
                  className="py-3 rounded-xl border border-slate-300 text-xs sm:text-sm font-bold text-slate-700 hover:bg-slate-50 active:scale-[0.98] transition-all"
                >
                  {hasFlagged ? t('fixValues') : (lang === 'ru' ? 'Отмена' : 'Cancel')}
                </button>
                <button
                  onClick={confirmSubmitAudit}
                  disabled={saving || filledCountNow === 0 || dateBlocked}
                  className={`py-3 rounded-xl disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs sm:text-sm font-extrabold shadow-lg active:scale-[0.98] transition-all ${
                    willBePending
                      ? 'bg-amber-600 hover:bg-amber-700 shadow-amber-500/25'
                      : 'bg-blue-600 hover:bg-blue-700 shadow-blue-500/25'
                  }`}
                >
                  {saving ? t('saving') : (willBePending ? `⏳ ${t('recountPushThroughBtn')}` : `✓ ${t('confirmSubmit')}`)}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── Toast Notification ──────────────────────────────────────────── */}
      {toast && (
        <div className={`fixed bottom-6 right-6 z-50 px-4 py-3 rounded-xl shadow-lg text-sm font-semibold flex items-center gap-2 animate-bounce ${
          toast.type === 'success' 
            ? 'bg-emerald-600 text-white' 
            : toast.type === 'error' 
              ? 'bg-red-600 text-white' 
              : 'bg-slate-800 text-white'
        }`}>
          <span>{toast.type === 'success' ? '✓' : toast.type === 'error' ? '⚠️' : 'ℹ️'}</span>
          <span>{toast.message}</span>
        </div>
      )}
    </div>
  );
}

// ─── CSV IMPORT (MANAGER ONLY) ────────────────────────────────────────────────
// Bulk import of paper/spreadsheet counts. Same CSV format as the old
// stores-tabular import (store, date, time, ingredient, unit, supplier, qty).
// Fool-proofing: store validation against ACTIVE stores, per-row error report,
// date guardrails (future blocked, backdated flagged), preview + explicit
// confirm, and a real-time lakehouse push after the write.

function ImportCsvTab({ t, lang, ingredients, stores, showToast }) {
  const [parsed, setParsed] = useState(null);
  const [importing, setImporting] = useState(false);
  const [importedCount, setImportedCount] = useState(null);
  const [lastDates, setLastDates] = useState({});
  const fileRef = useRef(null);

  const todayStr = new Date().toLocaleDateString('en-CA');

  useEffect(() => {
    let active = true;
    fetchLatestAuditDates()
      .then(m => { if (active) setLastDates(m); })
      .catch(console.error);
    return () => { active = false; };
  }, []);

  const downloadTemplate = () => {
    const csv = '\uFEFF' + buildTemplateCsv(ingredients, stores[0]?.store_name || '', todayStr);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'audit-template.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setParsed(null);
    setImportedCount(null);
    const reader = new FileReader();
    reader.onload = ev => setParsed(parseAuditCsv(ev.target.result, { ingredients, stores }));
    reader.readAsText(file, 'UTF-8');
  };

  const totalItems = parsed?.audits.reduce((n, a) => n + Object.keys(a.counts).length, 0) ?? 0;
  const futureGroups = parsed?.audits.filter(a => a.date > todayStr) ?? [];
  const backdatedGroups = parsed?.audits.filter(a => {
    const ld = lastDates[a.storeId];
    return ld && a.date < ld;
  }) ?? [];
  const canImport = parsed && parsed.audits.length > 0 && futureGroups.length === 0 && !importing;

  const handleImport = async () => {
    if (!canImport) return;
    setImporting(true);
    try {
      const ingredientNames = Object.fromEntries(ingredients.map(i => [i.ingredient_id, i.ingredient_name]));
      for (const a of parsed.audits) {
        await saveAudit({
          storeId: a.storeId,
          storeCode: a.storeCode,
          storeName: a.store,
          auditDate: a.date,
          auditTimestamp: a.time ? `${a.date}T${a.time}:00` : undefined,
          counts: a.counts,
          status: 'approved',
          ingredientNames
        });
      }
      setImportedCount(parsed.audits.length);
      setParsed(null);
      if (fileRef.current) fileRef.current.value = '';
      showToast(lang === 'ru' ? `Импортировано ревизий: ${parsed.audits.length}` : `Imported ${parsed.audits.length} audit(s)`, 'success');
    } catch (err) {
      showToast(lang === 'ru' ? 'Ошибка импорта: ' : 'Import error: ' + err.message, 'error');
    } finally {
      setImporting(false);
    }
  };

  return (
    <div className="space-y-3 sm:space-y-4">
      <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-xs">
        <h2 className="text-sm font-extrabold text-slate-900">{lang === 'ru' ? 'Импорт ревизий из CSV' : 'Import Audits from CSV'}</h2>
        <p className="text-xs text-slate-500 mt-1">
          {lang === 'ru'
            ? 'Файл: store, date, time, ingredient, unit, supplier, qty. Ничего не записывается, пока вы не подтвердите импорт.'
            : 'File: store, date, time, ingredient, unit, supplier, qty. Nothing is written until you confirm the import.'}
        </p>
        <div className="grid grid-cols-2 gap-2 mt-3">
          <button
            onClick={downloadTemplate}
            className="py-2.5 rounded-xl border border-slate-300 text-xs font-bold text-slate-700 bg-white hover:bg-slate-50 active:scale-[0.98] transition-all"
          >
            ⬇️ {lang === 'ru' ? 'Скачать шаблон' : 'Download Template'}
          </button>
          <label className="py-2.5 rounded-xl bg-blue-600 text-white text-xs font-bold hover:bg-blue-700 active:scale-[0.98] transition-all cursor-pointer flex items-center justify-center gap-1.5">
            📄 {lang === 'ru' ? 'Загрузить CSV' : 'Upload CSV'}
            <input ref={fileRef} type="file" accept=".csv" onChange={handleFile} className="hidden" />
          </label>
        </div>
      </div>

      {importedCount != null && (
        <div className="bg-emerald-50 border border-emerald-200 text-emerald-800 px-3.5 py-2.5 rounded-2xl text-xs font-semibold">
          ✓ {lang === 'ru' ? `Импортировано ревизий: ${importedCount}` : `Imported ${importedCount} audit(s)`}
        </div>
      )}

      {parsed && (
        <>
          {parsed.unknownIngredients.length > 0 && (
            <div className="bg-amber-50 border border-amber-200 text-amber-900 px-3.5 py-2.5 rounded-2xl text-xs">
              <p className="font-bold mb-1">
                {lang === 'ru'
                  ? `${parsed.unknownIngredients.length} ингредиент(ов) не найдено — строки пропущены:`
                  : `${parsed.unknownIngredients.length} ingredient(s) not found — rows skipped:`}
              </p>
              <ul className="space-y-0.5 text-amber-700 list-disc list-inside">
                {parsed.unknownIngredients.map(name => <li key={name} className="truncate">"{name}"</li>)}
              </ul>
            </div>
          )}

          {parsed.rowErrors.length > 0 && (
            <div className="bg-red-50 border border-red-200 text-red-800 px-3.5 py-2.5 rounded-2xl text-xs">
              <p className="font-bold mb-1">
                {lang === 'ru'
                  ? `Ошибок в строках: ${parsed.rowErrors.length} — пропущены:`
                  : `${parsed.rowErrors.length} row error(s) — skipped:`}
              </p>
              <ul className="space-y-0.5 text-red-600 list-disc list-inside">
                {parsed.rowErrors.map(e => <li key={e.rowNum}>{lang === 'ru' ? 'Строка' : 'Row'} {e.rowNum}: {e.msg}</li>)}
              </ul>
            </div>
          )}

          {futureGroups.length > 0 && (
            <div className="bg-red-50 border border-red-200 text-red-800 px-3.5 py-2.5 rounded-2xl text-xs font-semibold">
              📅 {lang === 'ru'
                ? `Будущая дата в файле (${futureGroups.map(g => g.date).join(', ')}) — импорт заблокирован. Исправьте дату.`
                : `Future date in file (${futureGroups.map(g => g.date).join(', ')}) — import blocked. Fix the date.`}
            </div>
          )}

          {parsed.audits.length > 0 ? (
            <>
              <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden shadow-xs">
                <div className="bg-slate-50 px-4 py-2.5 border-b border-slate-200 text-xs font-bold text-slate-700">
                  {lang === 'ru'
                    ? `К импорту: ${parsed.audits.length} ревизии, ${totalItems} позиций`
                    : `Ready to import: ${parsed.audits.length} audit(s), ${totalItems} items`}
                </div>
                <div className="divide-y divide-slate-100">
                  {parsed.audits.map((a, idx) => {
                    const ld = lastDates[a.storeId];
                    const isBackdated = ld && a.date < ld;
                    const isFuture = a.date > todayStr;
                    return (
                      <div key={idx} className="px-4 py-2.5 flex items-center justify-between gap-2 text-xs">
                        <div className="min-w-0">
                          <p className="font-bold text-slate-900 truncate">📍 {a.store}</p>
                          <p className="text-slate-500 mt-0.5">📅 {a.date}{a.time ? ` ${a.time}` : ''} · 🔢 {Object.keys(a.counts).length}</p>
                        </div>
                        {isFuture && <span className="shrink-0 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-red-100 text-red-700 border border-red-200">{lang === 'ru' ? 'будущая дата' : 'future'}</span>}
                        {isBackdated && !isFuture && <span className="shrink-0 text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-700 border border-amber-200">{lang === 'ru' ? `позже ${ld}` : `after ${ld}`}</span>}
                      </div>
                    );
                  })}
                </div>
              </div>

              <button
                onClick={handleImport}
                disabled={!canImport}
                className={`w-full py-3.5 font-bold rounded-2xl shadow-lg flex items-center justify-center gap-2 transition-all active:scale-[0.99] text-white ${
                  canImport ? 'bg-blue-600 hover:bg-blue-700 shadow-blue-500/25' : 'bg-slate-300 cursor-not-allowed'
                }`}
              >
                {importing ? (
                  <span>⏳ {t('saving')}</span>
                ) : (
                  <span>✓ {lang === 'ru' ? `Импортировать ${parsed.audits.length} ревизии (${totalItems} позиций)` : `Import ${parsed.audits.length} audit(s) (${totalItems} items)`}</span>
                )}
              </button>
            </>
          ) : (
            <div className="text-center py-8 bg-white rounded-2xl border border-slate-200 text-slate-400 text-xs">
              {lang === 'ru' ? 'Валидных ревизий в файле не найдено' : 'No valid audits found in the file'}
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ─── LOGIN KEYPAD SCREEN ─────────────────────────────────────────────────────

function LoginScreen({ onLogin, t, lang, onToggleLang }) {
  const [pin, setPin] = useState('');
  const [error, setError] = useState(false);

  const handleDigit = (digit) => {
    setError(false);
    if (pin.length < 6) {
      const next = pin + digit;
      setPin(next);
      if (next.length === 4) {
        const ok = onLogin(next);
        if (!ok) {
          setError(true);
          setPin('');
        }
      }
    }
  };

  const handleBackspace = () => {
    setError(false);
    setPin(prev => prev.slice(0, -1));
  };

  const handleClear = () => {
    setError(false);
    setPin('');
  };

  return (
    <div className="min-h-screen bg-slate-900 flex flex-col items-center justify-center p-4 select-none">
      <div className="absolute top-4 right-4">
        <button
          onClick={onToggleLang}
          className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700"
        >
          {lang.toUpperCase()}
        </button>
      </div>

      <div className="bg-slate-800/80 backdrop-blur-md border border-slate-700 rounded-3xl p-8 w-full max-w-sm text-center shadow-2xl">
        <span className="text-4xl block mb-2">📝</span>
        <h1 className="text-xl font-bold text-white tracking-tight">{t('pinTitle')}</h1>
        <p className="text-xs text-slate-400 mt-1 mb-6">{t('pinSubtitle')}</p>

        {/* PIN Dots */}
        <div className="flex justify-center gap-3 mb-6">
          {[0, 1, 2, 3].map(idx => (
            <div
              key={idx}
              className={`w-3.5 h-3.5 rounded-full border border-slate-500 transition-all ${
                pin.length > idx ? 'bg-blue-400 border-blue-400 scale-110' : 'bg-transparent'
              }`}
            />
          ))}
        </div>

        {error && (
          <p className="text-xs text-red-400 mb-4 animate-shake">{t('incorrectPin')}</p>
        )}

        {/* Numeric Keypad */}
        <div className="grid grid-cols-3 gap-3 max-w-[260px] mx-auto">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map(d => (
            <button
              key={d}
              onClick={() => handleDigit(d)}
              className="h-14 rounded-2xl bg-slate-700/60 hover:bg-slate-700 text-white text-xl font-semibold active:scale-95 transition-all shadow-sm"
            >
              {d}
            </button>
          ))}
          <button
            onClick={handleClear}
            className="h-14 rounded-2xl bg-slate-800 hover:bg-slate-700 text-slate-400 text-xs font-medium active:scale-95 transition-all"
          >
            C
          </button>
          <button
            onClick={() => handleDigit('0')}
            className="h-14 rounded-2xl bg-slate-700/60 hover:bg-slate-700 text-white text-xl font-semibold active:scale-95 transition-all shadow-sm"
          >
            0
          </button>
          <button
            onClick={handleBackspace}
            className="h-14 rounded-2xl bg-slate-800 hover:bg-slate-700 text-slate-400 text-base active:scale-95 transition-all"
          >
            ⌫
          </button>
        </div>
      </div>
    </div>
  );
}

