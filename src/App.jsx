import { lazy, Suspense, useState, useMemo, useEffect, useRef, useCallback } from 'react';
import { Plus, Trash2, Edit2, TrendingUp, Loader2, AlertCircle, LogOut, History, Download, Upload, RefreshCw, Calculator, RotateCcw, WifiOff, X } from 'lucide-react';
import { initializeApp } from 'firebase/app';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
import { getAuth, GoogleAuthProvider, signInWithPopup, signInWithCredential, signOut, onAuthStateChanged, connectAuthEmulator } from 'firebase/auth';
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  onSnapshot,
  doc,
  setDoc,
  updateDoc,
  deleteField,
  writeBatch,
  terminate,
  clearIndexedDbPersistence,
  connectFirestoreEmulator,
} from 'firebase/firestore';
import {
  STALE_MARKET_PRICE_DAYS,
  calculateDaysBetween,
  calculateForwardDaysBetween,
  calculateHoldToMaturityQuote,
  calculateTradePricePnl,
  formatDateOnly,
  generateAllCoupons,
  getCurrentAccruedInterestPer100,
  getDirtyPrice,
  getMarketPriceAgeDays,
  getMarketPriceAsOf,
  getMarketYTMFromCurve,
  getPurchaseYTM,
  getTradeYTM,
  isClosePending,
  isCouponTreasury,
  isMarketPriceStale,
  isMatured,
  isSupportedTreasuryType,
  isValidAccruedInterestInput,
  isValidISODate,
  makeTradeId,
  normalizeTradeForStorage,
  solveYTMFromPrice,
  toDateAtMidnight,
  toFiniteNumber,
} from './lib/treasuryMath.js';
import { CASH_FLOW_MONTHS, buildCashFlowForecast } from './lib/cashFlow.js';
import { calculatePortfolioMetrics } from './lib/portfolio.js';
import { describeFirestoreError } from './lib/firestoreErrors.js';
import { waitForWrite } from './lib/pendingWrite.js';
import {
  hasCurrentFredEstimate,
  normalizeYieldCurve,
  withFredEstimate,
  withFredMarketPrice,
} from './lib/yieldCurve.js';
import {
  REMOVED_FIELD,
  TRADE_FORM_FIELDS,
  applyTradeFormEdit,
  assertTradeWithinLimits,
  buildTradeBackup,
  buildTradePatch,
  markTradeDeleted,
  normalizeTradeBackupEntry,
  partitionTradesByLifecycle,
  pickEditedFields,
  restoreDeletedTrade,
  withTreasuryType,
} from './lib/tradeLifecycle.js';
import ChartBoundary from './components/ChartBoundary.jsx';
import MonthlyColumns from './components/MonthlyColumns.jsx';
import {
  buildSecuritiesIndex,
  isValidCusip,
  normalizeCusip,
  securityToTradeTerms,
  validateSecuritiesFeed,
} from './lib/securities.js';

const YieldCurveChart = lazy(() => import('./components/YieldCurveChart.jsx'));

const TREASURY_TYPE_LABELS = {
  't-bill': '短期國庫券',
  't-note': '中期國庫券',
  't-bond': '長期國庫券',
  tips: '通脹保值國債',
};

// 本機開發可連接 Firebase Emulator；Production Build 永遠不會啟用。
const useFirebaseEmulators = import.meta.env.DEV && import.meta.env.VITE_USE_FIREBASE_EMULATORS === 'true';

// --- 真實環境 Firebase 設定 (使用環境變數) ---
const firebaseConfig = useFirebaseEmulators ? {
  apiKey: 'demo-api-key',
  authDomain: '127.0.0.1',
  projectId: 'demo-treasury-dashboard',
  appId: 'demo-app',
} : {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID
};

const app = initializeApp(firebaseConfig);
const appCheckSiteKey = import.meta.env.VITE_FIREBASE_APPCHECK_SITE_KEY;
if (import.meta.env.PROD && appCheckSiteKey) {
  initializeAppCheck(app, {
    provider: new ReCaptchaEnterpriseProvider(appCheckSiteKey),
    isTokenAutoRefreshEnabled: true,
  });
}
const auth = getAuth(app);
// Keep a copy of the ledger in IndexedDB so the app opens offline and writes made
// offline are queued until the connection returns.
const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
});
if (useFirebaseEmulators) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectFirestoreEmulator(db, '127.0.0.1', 8080);
  // End-to-end tests sign in with an emulator credential instead of Google's popup.
  window.__signInForTests = (uid, email = `${uid}@example.com`) => signInWithCredential(
    auth,
    GoogleAuthProvider.credential(JSON.stringify({ sub: uid, email, email_verified: true })),
  );
}
const googleProvider = new GoogleAuthProvider();

const CURVE_REFRESH_INTERVAL_MS = 30 * 60_000;
// Returning to the app re-reads the curve, but switching back and forth does not.
const CURVE_REFRESH_MIN_GAP_MS = 10 * 60_000;

const FOLLOW_FRED_KEY = 'treasury-dashboard:follow-fred-price';
const readFollowFredPrice = () => {
  try { return window.localStorage.getItem(FOLLOW_FRED_KEY) === 'true'; } catch { return false; }
};
const saveFollowFredPrice = (enabled) => {
  try { window.localStorage.setItem(FOLLOW_FRED_KEY, String(enabled)); } catch { /* applies to this visit only */ }
};

// Months listed before the reader asks for the rest.
const CASH_FLOW_PREVIEW_MONTHS = 6;

const MAX_IMPORT_BYTES = 1_000_000;
const MAX_IMPORT_TRADES = 500;

const fetchYieldCurve = async ({ bypassCache = false } = {}) => {
  const base = import.meta.env.BASE_URL || '/';
  const suffix = bypassCache ? `?refresh=${Date.now()}` : '';
  const res = await fetch(`${base}yield-curve.json${suffix}`, { cache: bypassCache ? 'no-store' : 'default' });
  if (!res.ok) throw new Error(`收益率曲線資料請求失敗（HTTP ${res.status}）`);
  return normalizeYieldCurve(await res.json());
};

const fetchTreasurySecurities = async () => {
  const res = await fetch(`${import.meta.env.BASE_URL || '/'}treasury-securities.json`);
  if (!res.ok) throw new Error(`國債資料請求失敗（HTTP ${res.status}）`);
  return buildSecuritiesIndex(validateSecuritiesFeed(await res.json()));
};

const findSecurity = (index, cusip) => (isValidCusip(cusip) ? index?.get(normalizeCusip(cusip)) ?? null : null);

const fillTermsFromIndex = (form, index) => {
  const security = findSecurity(index, form.cusip);
  return security ? { ...form, ...securityToTradeTerms(security) } : form;
};

const AUTO_FILLED_FIELDS = ['type', 'maturityDate', 'couponRate', 'couponFrequency'];

const looksLikeCusip = (value) => /^[0-9A-Z*@#]{9}$/.test(normalizeCusip(value));

const termsMatch = (form, terms) => (
  form.type === terms.type
  && form.maturityDate === terms.maturityDate
  && (terms.type === 't-bill' || (Number(form.couponRate) === terms.couponRate && Number(form.couponFrequency) === 2))
);

// Treasuries trade in fractions of 1/32, so quotes such as 99.265625 (1/64) need six places.
const roundMarketPriceForStorage = (price) => Math.round(price * 1_000_000) / 1_000_000;
const formatPrice = (price) => price.toLocaleString('en-US', {
  minimumFractionDigits: 3, maximumFractionDigits: 6, useGrouping: false,
});

const pickFields = (source, fields) => Object.fromEntries(
  fields.filter((field) => field in source).map((field) => [field, source[field]]),
);

const formatUsd = (value, fractionDigits = 2) => Number(value || 0).toLocaleString(undefined, {
  minimumFractionDigits: fractionDigits,
  maximumFractionDigits: fractionDigits,
});

const formatSignedUsd = (value) => {
  const cents = Math.round(value * 100) / 100;
  return `${cents >= 0 ? '+' : '-'}$${formatUsd(Math.abs(cents))}`;
};

const downloadJson = (data, filename) => {
  const url = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoking synchronously can cancel the download in some browsers.
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
};

export default function App() {
  const [user, setUser] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [trades, setTrades] = useState([]);
  const [deletedTrades, setDeletedTrades] = useState([]);
  const [isDbReady, setIsDbReady] = useState(false);
  const [dbError, setDbError] = useState('');
  const [writeErrors, setWriteErrors] = useState([]);
  const [isOnline, setIsOnline] = useState(() => navigator.onLine);
  const [pendingWriteCount, setPendingWriteCount] = useState(0);
  const [securitiesIndex, setSecuritiesIndex] = useState(null);
  const [securitiesStatus, setSecuritiesStatus] = useState('idle');

  const [activeTab, setActiveTab] = useState('dashboard');
  const [ledgerSubTab, setLedgerSubTab] = useState('active'); 
  
  const [isFormOpen, setIsFormOpen] = useState(false);
  const [editingTradeId, setEditingTradeId] = useState(null);
  
  const [isCloseModalOpen, setIsCloseModalOpen] = useState(false);
  const [closingTradeId, setClosingTradeId] = useState(null);
  const tradeDialogRef = useRef(null);
  const closeDialogRef = useRef(null);
  
  const [priceEdit, setPriceEdit] = useState(null); // { id, value } of the market price being edited

  // One form submission at a time: a second click must not record the trade twice.
  // The dialogs and the calculator are locked separately, as one can open while the other saves.
  const submittingRef = useRef({ dialog: false, calculator: false });
  const [submitting, setSubmitting] = useState({ dialog: false, calculator: false });

  // --- FRED Yield Curve ---
  const [yieldCurve, setYieldCurve] = useState(null);
  const [yieldCurveError, setYieldCurveError] = useState('');
  const [isFetchingCurve, setIsFetchingCurve] = useState(true);
  const [followFredPrice, setFollowFredPrice] = useState(readFollowFredPrice);
  const [todayObj, setTodayObj] = useState(() => toDateAtMidnight(new Date()));

  const defaultForm = { cusip: '', type: 't-note', side: 'buy', tradeDate: formatDateOnly(new Date()), maturityDate: '', faceValue: 1000, cleanPrice: 100, couponRate: 0, commission: 0, couponFrequency: 2, accruedInterestPer100: '' };
  const defaultYtmForm = { cusip: '', type: 't-note', tradeDate: formatDateOnly(new Date()), maturityDate: '', faceValue: 1000, cleanPrice: 100, couponRate: 4, couponFrequency: 2, commission: 0, accruedInterestPer100: '' };
  const [formData, setFormData] = useState(defaultForm);
  const [ytmForm, setYtmForm] = useState(defaultYtmForm);
  const [closeData, setCloseData] = useState({ closeDate: formatDateOnly(new Date()), closePrice: '', closeCommission: 0, closeAccruedInterestPer100: '' });
  const [selectedBenchmark, setSelectedBenchmark] = useState('UST10Y');
  const [showAllCashFlow, setShowAllCashFlow] = useState(false);
  const [importAuditLog, setImportAuditLog] = useState([]);

  // Every way out of the form must also end the edit; otherwise the next new
  // trade would be saved over the one that was being edited.
  const closeTradeForm = useCallback(() => {
    setIsFormOpen(false);
    setEditingTradeId(null);
  }, []);
  // Dismissing waits for a save in progress, which closes the dialog itself.
  const dismissDialog = useCallback(() => {
    if (submittingRef.current.dialog) return;
    setIsCloseModalOpen(false);
    closeTradeForm();
  }, [closeTradeForm]);
  // Forms whose CUSIP was typed before the list arrived; filled once it loads,
  // but only while they still hold the terms they were opened with.
  const pendingCusipFormsRef = useRef(new Set());
  const openedFormsRef = useRef({ trade: defaultForm, ytm: defaultYtmForm });
  const openTradeForm = (form, tradeId = null) => {
    pendingCusipFormsRef.current.delete('trade');
    openedFormsRef.current.trade = form;
    setFormData(form);
    setEditingTradeId(tradeId);
    setIsFormOpen(true);
  };
  const openNewTradeForm = () => {
    openTradeForm(defaultForm);
  };

  useEffect(() => {
    const dialog = isCloseModalOpen ? closeDialogRef.current : isFormOpen ? tradeDialogRef.current : null;
    if (!dialog) return undefined;
    const previouslyFocused = document.activeElement;
    const focusableSelector = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';
    const focusTimer = window.requestAnimationFrame(() => dialog.querySelector(focusableSelector)?.focus());
    const handleDialogKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        dismissDialog();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusableElements = [...dialog.querySelectorAll(focusableSelector)];
      if (focusableElements.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusableElements[0];
      const last = focusableElements[focusableElements.length - 1];
      if (!dialog.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', handleDialogKeyDown);
    return () => {
      window.cancelAnimationFrame(focusTimer);
      document.removeEventListener('keydown', handleDialogKeyDown);
      previouslyFocused?.focus?.();
    };
  }, [isCloseModalOpen, isFormOpen, dismissDialog]);

  useEffect(() => {
    const refreshValuationDate = () => {
      const currentDate = toDateAtMidnight(new Date());
      setTodayObj((previousDate) => previousDate?.getTime() === currentDate?.getTime() ? previousDate : currentDate);
    };
    const timerId = window.setInterval(refreshValuationDate, 60_000);
    return () => window.clearInterval(timerId);
  }, []);

  // Both writers throw at once on invalid data and otherwise return Firestore's
  // promise, so runWrite can tell a rejected entry from a slow server.
  const createTradeInDB = useCallback((tradeData) => {
    if (!user) return Promise.resolve();
    const normalizedTrade = assertTradeWithinLimits(normalizeTradeForStorage(tradeData));
    return setDoc(doc(db, 'users', user.uid, 'trades', normalizedTrade.id), normalizedTrade);
  }, [user]);

  // Writes only the fields an action changed, so edits from another device survive.
  const updateTradeInDB = useCallback((currentTrade, nextTrade) => {
    if (!user) return Promise.resolve();
    assertTradeWithinLimits(normalizeTradeForStorage(nextTrade));
    const patch = buildTradePatch(currentTrade, nextTrade);
    if (Object.keys(patch).length === 0) return Promise.resolve();
    const firestorePatch = Object.fromEntries(Object.entries(patch).map(
      ([field, value]) => [field, value === REMOVED_FIELD ? deleteField() : value],
    ));
    return updateDoc(doc(db, 'users', user.uid, 'trades', currentTrade.id), firestorePatch);
  }, [user]);

  const runWrite = useCallback(async (write, actionLabel) => {
    let pending;
    try {
      pending = write();
    } catch (error) {
      console.error(`${actionLabel}失敗：`, error);
      alert(`${actionLabel}失敗，資料沒有變更。${describeFirestoreError(error)}`);
      return false;
    }
    // Firestore has already applied the change on this device and keeps it queued,
    // so an unreachable server must not leave the form open as if nothing was saved.
    const reportLateFailure = () => pending.catch((error) => {
      console.error(`${actionLabel}未能同步：`, error);
      const message = `較早前的「${actionLabel}」未能同步，伺服器沒有接受這項變更。${describeFirestoreError(error)}`;
      setWriteErrors((current) => [...current, message]);
    });
    if (!navigator.onLine) {
      reportLateFailure();
      return true;
    }
    try {
      if (!await waitForWrite(pending)) reportLateFailure();
      return true;
    } catch (error) {
      console.error(`${actionLabel}失敗：`, error);
      alert(`${actionLabel}失敗，資料沒有變更。${describeFirestoreError(error)}`);
      return false;
    }
  }, []);

  const submitOnce = async (form, write, actionLabel) => {
    if (submittingRef.current[form]) return false;
    const setLocked = (locked) => {
      submittingRef.current[form] = locked;
      setSubmitting((current) => ({ ...current, [form]: locked }));
    };
    setLocked(true);
    try {
      return await runWrite(write, actionLabel);
    } finally {
      setLocked(false);
    }
  };

  // The CUSIP list is only needed while entering a trade, so load it on demand.
  const needsSecurities = isFormOpen || activeTab === 'ytm';
  // Readable by input handlers as soon as the list arrives, before the next render.
  const securitiesIndexRef = useRef(null);
  useEffect(() => {
    if (!needsSecurities || securitiesIndexRef.current) return undefined;
    // Reopening the form or reconnecting starts afresh and drops an earlier
    // request, which may have been left hanging by the lost connection.
    let isCurrent = true;
    setSecuritiesStatus('idle');
    fetchTreasurySecurities()
      .then((index) => {
        if (!isCurrent) return;
        securitiesIndexRef.current = index;
        const pending = pendingCusipFormsRef.current;
        const fillIfUntouched = (opened) => (form) => (
          AUTO_FILLED_FIELDS.every((field) => form[field] === opened[field]) ? fillTermsFromIndex(form, index) : form
        );
        if (pending.has('trade')) setFormData(fillIfUntouched(openedFormsRef.current.trade));
        if (pending.has('ytm')) setYtmForm(fillIfUntouched(openedFormsRef.current.ytm));
        pending.clear();
        setSecuritiesIndex(index);
        setSecuritiesStatus('ready');
      })
      .catch((error) => {
        if (!isCurrent) return;
        console.warn('未能載入國債資料：', error);
        setSecuritiesStatus('unavailable');
      });
    return () => { isCurrent = false; };
  }, [needsSecurities, isOnline]);

  const lookupSecurity = (cusip) => findSecurity(securitiesIndex, cusip);

  // Typing a known CUSIP fills in the bond's official terms.
  const withCusipTerms = (formKey, form) => {
    const index = securitiesIndexRef.current;
    if (!index) pendingCusipFormsRef.current.add(formKey);
    return fillTermsFromIndex(form, index);
  };

  const renderCusipHint = (form, applyTerms) => {
    const cusip = normalizeCusip(form.cusip);
    if (!looksLikeCusip(cusip)) return null;
    if (!isValidCusip(cusip)) return <p className="cusip-hint cusip-hint--warning">CUSIP 檢查碼不正確，請核對號碼；如輸入的是名稱可忽略。</p>;
    if (securitiesStatus === 'idle') return <p className="cusip-hint">正在載入財政部國債資料…</p>;
    if (securitiesStatus === 'unavailable') return <p className="cusip-hint">暫時未能載入財政部國債資料，請手動輸入條款。</p>;
    const security = lookupSecurity(cusip);
    if (!security) return <p className="cusip-hint">財政部資料中找不到此 CUSIP（只包括未到期的定息 T-Bill、T-Note 及 T-Bond，不含 TIPS 及 FRN），請手動輸入條款。</p>;
    const terms = securityToTradeTerms(security);
    const description = `${security.term ? `${security.term} ` : ''}${TREASURY_TYPE_LABELS[security.type]}，${security.maturityDate} 到期${security.type === 't-bill' ? '' : `，票息 ${security.couponRate}%`}`;
    return termsMatch(form, terms)
      ? <p className="cusip-hint cusip-hint--ok">已按財政部資料：{description}</p>
      : (
        <p className="cusip-hint cusip-hint--warning">
          財政部資料：{description}。
          <button type="button" onClick={() => applyTerms(terms)} className="cusip-apply">帶入條款</button>
        </p>
      );
  };

  useEffect(() => {
    const updateOnlineStatus = () => setIsOnline(navigator.onLine);
    window.addEventListener('online', updateOnlineStatus);
    window.addEventListener('offline', updateOnlineStatus);
    return () => {
      window.removeEventListener('online', updateOnlineStatus);
      window.removeEventListener('offline', updateOnlineStatus);
    };
  }, []);

  // --- Firebase Auth 監聽 (改為 Google 登入) ---
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser);
      if (!currentUser) {
        setTrades([]);
        setDeletedTrades([]);
        setIsDbReady(false);
        setDbError('');
        setWriteErrors([]);
        setPendingWriteCount(0);
      }
      setAuthLoading(false);
    });
    return () => unsubscribe();
  }, []);

  // FRED data is generated server-side by GitHub Actions and served as static JSON.
  useEffect(() => {
    let cancelled = false;
    fetchYieldCurve()
      .then(curve => { if (!cancelled) { setYieldCurve(curve); setYieldCurveError(''); } })
      .catch(err => { if (!cancelled) setYieldCurveError(err.message || '無法獲取市場收益率'); })
      .finally(() => { if (!cancelled) setIsFetchingCurve(false); });
    return () => { cancelled = true; };
  }, []);

  // The site republishes the curve daily, so an app left open must re-read it.
  // Background failures stay silent: the curve already on screen is still valid.
  useEffect(() => {
    let cancelled = false;
    let lastAttemptAt = Date.now();
    const refreshCurve = async () => {
      if (document.visibilityState !== 'visible' || !navigator.onLine) return;
      if (Date.now() - lastAttemptAt < CURVE_REFRESH_MIN_GAP_MS) return;
      lastAttemptAt = Date.now();
      try {
        const curve = await fetchYieldCurve({ bypassCache: true });
        if (cancelled) return;
        setYieldCurve((previous) => (previous?.observationDate >= curve.observationDate ? previous : curve));
        setYieldCurveError('');
      } catch (error) {
        console.warn('未能在背景更新收益率曲線：', error);
      }
    };
    const timerId = window.setInterval(refreshCurve, CURVE_REFRESH_INTERVAL_MS);
    document.addEventListener('visibilitychange', refreshCurve);
    window.addEventListener('online', refreshCurve);
    return () => {
      cancelled = true;
      window.clearInterval(timerId);
      document.removeEventListener('visibilitychange', refreshCurve);
      window.removeEventListener('online', refreshCurve);
    };
  }, []);

  const handleRefreshCurve = async () => {
    setIsFetchingCurve(true);
    try {
      const curve = await fetchYieldCurve({ bypassCache: true });
      setYieldCurve(curve);
      setYieldCurveError('');
    } catch (err) {
      setYieldCurveError(err.message || '無法獲取市場收益率');
    } finally {
      setIsFetchingCurve(false);
    }
  };

  useEffect(() => {
    if (!user) return;
    // 使用 user.uid 作為個人專屬路徑 (每個 Google 帳號有獨立空間)
    const tradesRef = collection(db, 'users', user.uid, 'trades');
    const unsubscribe = onSnapshot(tradesRef, { includeMetadataChanges: true }, (snapshot) => {
      setPendingWriteCount(snapshot.docs.filter((tradeDoc) => tradeDoc.metadata.hasPendingWrites).length);
      const fetchedTrades = snapshot.docs.map(doc => ({ ...doc.data(), id: doc.id }));
      setTrades(fetchedTrades.filter((trade) => !trade.deletedAt));
      setDeletedTrades(fetchedTrades.filter((trade) => Boolean(trade.deletedAt)));
      setIsDbReady(true);
      setDbError('');
    }, (error) => {
      console.error("Firestore 錯誤：", error);
      setDbError(error?.code === 'permission-denied'
        ? '此帳號未獲授權讀取帳本，或 Firestore 安全規則拒絕存取。'
        : `無法同步 Firestore。${describeFirestoreError(error)}`);
      setIsDbReady(true);
    });
    return () => unsubscribe();
  }, [user]);


  // --- Google 登入/登出 Function ---
  const handleGoogleLogin = async () => {
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (error) {
      console.error("登入錯誤:", error);
      alert("登入失敗，請重試！");
    }
  };

  const handleLogout = async () => {
    if (pendingWriteCount > 0 && !window.confirm(`仍有 ${pendingWriteCount} 項變更未同步，登出後會被捨棄。確定登出？`)) return;
    try {
      await signOut(auth);
    } catch (error) {
      console.error('登出錯誤：', error);
      alert('登出失敗，請檢查網絡後重試。');
      return;
    }
    // Remove this device's cached copy of the ledger; another open tab can block
    // clearing, in which case the cache is cleared on a later sign-out.
    try {
      await terminate(db);
      await clearIndexedDbPersistence(db);
    } catch (error) {
      console.warn('未能清除本機快取：', error);
    }
    window.location.reload();
  };

  // --- Derived Data ---
  const {
    active: storedActiveTrades,
    matured: maturedTrades,
    closed: closedTrades,
  } = useMemo(() => partitionTradesByLifecycle(trades, todayObj), [trades, todayObj]);
  const activeTrades = useMemo(
    () => storedActiveTrades.map((trade) => withFredEstimate(trade, yieldCurve)),
    [storedActiveTrades, yieldCurve],
  );
  const unsupportedTips = useMemo(() => trades.filter(t => t.type === 'tips'), [trades]);
  const applyPriceSource = useCallback((trade) => (followFredPrice ? withFredMarketPrice(trade) : trade), [followFredPrice]);
  const supportedActiveTrades = useMemo(
    () => activeTrades.filter(isSupportedTreasuryType).map(applyPriceSource),
    [activeTrades, applyPriceSource],
  );
  const supportedMaturedTrades = useMemo(() => maturedTrades.filter(isSupportedTreasuryType), [maturedTrades]);
  const supportedClosedTrades = useMemo(() => closedTrades.filter(isSupportedTreasuryType), [closedTrades]);
  const allCoupons = useMemo(() => trades.filter(isSupportedTreasuryType).flatMap(generateAllCoupons), [trades]);
  const receivedCoupons = useMemo(() => allCoupons.filter(c => c.date <= todayObj), [allCoupons, todayObj]);
  const upcomingCouponsList = useMemo(() => allCoupons.filter(c => c.date > todayObj && c.date.getFullYear() === todayObj.getFullYear()), [allCoupons, todayObj]);

  const cashFlow = useMemo(() => buildCashFlowForecast(trades, todayObj), [trades, todayObj]);

  // --- PnL Calculations ---
  const portfolioMetrics = useMemo(() => calculatePortfolioMetrics({
    activeTrades: supportedActiveTrades,
    maturedTrades: supportedMaturedTrades,
    closedTrades: supportedClosedTrades,
    receivedCoupons,
    valuationDate: todayObj,
  }), [supportedActiveTrades, supportedMaturedTrades, supportedClosedTrades, receivedCoupons, todayObj]);
  const stalePriceTrades = useMemo(
    () => supportedActiveTrades.filter((trade) => isMarketPriceStale(trade, todayObj)),
    [supportedActiveTrades, todayObj],
  );

  // --- Chart Data ---
  const yieldCurveChartData = useMemo(() => {
    if (!yieldCurve?.points?.length) return null;
    const sourceCurvePoints = yieldCurve.points
      .map(p => ({ years: Number(p.years), yield: Number(p.yield) }))
      .filter(p => Number.isFinite(p.years) && Number.isFinite(p.yield))
      .sort((a, b) => a.years - b.years);
    if (!sourceCurvePoints.length) return null;

    const interactiveCurvePoints = [...sourceCurvePoints];
    const firstYear = sourceCurvePoints[0].years;
    const lastYear = sourceCurvePoints[sourceCurvePoints.length - 1].years;
    const firstSampleYear = Math.ceil(firstYear / 0.05) * 0.05;
    for (let years = firstSampleYear; years <= lastYear; years += 0.05) {
      const normalizedYears = Number(years.toFixed(2));
      const interpolatedYield = getMarketYTMFromCurve(yieldCurve, normalizedYears);
      if (Number.isFinite(interpolatedYield)) {
        interactiveCurvePoints.push({ years: normalizedYears, yield: interpolatedYield });
      }
    }
    const curvePoints = Array.from(
      new Map(interactiveCurvePoints.map(point => [point.years, point])).values(),
    ).sort((a, b) => a.years - b.years);
    const twoYearYield = sourceCurvePoints.find(p => p.years === 2)?.yield;
    const tenYearYield = sourceCurvePoints.find(p => p.years === 10)?.yield;
    const bondDots = supportedActiveTrades.map(t => {
      const days = calculateForwardDaysBetween(todayObj, t.maturityDate);
      if (!days || days <= 0) return null;
      const remainingYears = days / 365.25;
      return { id: t.id, cusip: t.cusip || t.type.toUpperCase(), x: remainingYears, y: getPurchaseYTM(t), side: t.side };
    }).filter(d => d?.y != null);
    return {
      curvePoints,
      bondDots,
      spread2s10s: Number.isFinite(twoYearYield) && Number.isFinite(tenYearYield) ? tenYearYield - twoYearYield : null,
    };
  }, [yieldCurve, supportedActiveTrades, todayObj]);

  const couponCalendar = useMemo(() => {
    const year = todayObj.getFullYear();
    const byMonth = Array.from({ length: 12 }, () => 0);
    allCoupons.filter(c => c.date.getFullYear() === year).forEach(c => { byMonth[c.date.getMonth()] += c.amount; });
    return byMonth;
  }, [allCoupons, todayObj]);

  const benchmarkMetrics = useMemo(() => {
    const benchmarkYearsMap = { SGOV: 0.25, SHY: 2, IEF: 7, TLT: 20, UST10Y: 10 };
    const benchmarkYears = benchmarkYearsMap[selectedBenchmark] ?? 10;
    const benchmarkYield = getMarketYTMFromCurve(yieldCurve, benchmarkYears);
    const portfolioYield = Number.isFinite(portfolioMetrics.totalWeightYTM) ? portfolioMetrics.totalWeightYTM : null;
    const spread = benchmarkYield == null || portfolioYield == null ? null : (portfolioYield - benchmarkYield);
    return { benchmarkYears, benchmarkYield, portfolioYield, spread };
  }, [selectedBenchmark, yieldCurve, portfolioMetrics.totalWeightYTM]);

  const ytmQuote = useMemo(() => {
    const faceValue = toFiniteNumber(ytmForm.faceValue);
    const cleanPrice = toFiniteNumber(ytmForm.cleanPrice);
    const commission = toFiniteNumber(ytmForm.commission);
    const couponRate = ytmForm.type === 't-bill' ? 0 : toFiniteNumber(ytmForm.couponRate);
    const couponFrequency = ytmForm.type === 't-bill' ? 0 : toFiniteNumber(ytmForm.couponFrequency, 2);
    const tradeDate = toDateAtMidnight(ytmForm.tradeDate);
    const maturityDate = toDateAtMidnight(ytmForm.maturityDate);

    if (!isSupportedTreasuryType(ytmForm) || !ytmForm.tradeDate || !ytmForm.maturityDate || !tradeDate || !maturityDate || maturityDate <= tradeDate || faceValue <= 0 || cleanPrice <= 0 || (isCouponTreasury(ytmForm) && !isValidAccruedInterestInput(ytmForm.accruedInterestPer100))) {
      return { isValid: false };
    }

    const days = calculateForwardDaysBetween(tradeDate, maturityDate);
    if (!days || days <= 0) return { isValid: false };
    const years = days / 365.25;
    const trade = { type: ytmForm.type, tradeDate: ytmForm.tradeDate, couponRate, couponFrequency, maturityDate: ytmForm.maturityDate, accruedInterestPer100: ytmForm.accruedInterestPer100 };
    const maturityQuote = calculateHoldToMaturityQuote({
      ...trade,
      faceValue,
      cleanPrice,
      commission,
    }, tradeDate);
    if (!maturityQuote) return { isValid: false };
    const grossYtm = solveYTMFromPrice(trade, maturityQuote.dirtyPrice, tradeDate);
    const netYtm = solveYTMFromPrice(trade, maturityQuote.priceWithCommission, tradeDate);
    const marketYield = getMarketYTMFromCurve(yieldCurve, years);

    return {
      isValid: true,
      days,
      years,
      faceValue,
      cleanPrice,
      ...maturityQuote,
      grossYtm,
      netYtm,
      marketYield,
      spreadToCurve: marketYield == null || netYtm == null ? null : netYtm - marketYield,
    };
  }, [ytmForm, yieldCurve]);
  const handleAddYtmToLedger = async () => {
    if (!ytmQuote.isValid) return;
    if (!user) {
      alert('未能加入債券帳本，請先確認已登入。');
      return;
    }
    const tradeData = normalizeTradeForStorage({
      id: makeTradeId(),
      cusip: normalizeCusip(ytmForm.cusip) || `${ytmForm.type.toUpperCase()} ${ytmForm.maturityDate}`,
      type: ytmForm.type,
      side: 'buy',
      tradeDate: ytmForm.tradeDate,
      maturityDate: ytmForm.maturityDate,
      faceValue: ytmForm.faceValue,
      cleanPrice: ytmForm.cleanPrice,
      couponRate: ytmForm.type === 't-bill' ? 0 : ytmForm.couponRate,
      couponFrequency: ytmForm.type === 't-bill' ? 0 : ytmForm.couponFrequency,
      commission: ytmForm.commission,
      accruedInterestPer100: ytmForm.accruedInterestPer100,
      currentMarketPrice: ytmForm.cleanPrice,
      priceUpdatedAt: ytmForm.tradeDate,
      status: 'active',
    });
    setLedgerSubTab('active');
    if (!await submitOnce('calculator', () => createTradeInDB(tradeData), `加入帳本（${tradeData.cusip}）`)) return;
    // The save may finish after the user has moved on to another tab.
    setActiveTab((tab) => (tab === 'ytm' ? 'trades' : tab));
  };

  const handleDeleteTrade = async (trade) => {
    if (!user || !window.confirm(`將 ${trade.cusip || '這筆交易'} 移至回收桶？之後仍可復原。`)) return;
    await runWrite(() => updateTradeInDB(trade, markTradeDeleted(trade)), `移至回收桶（${trade.cusip}）`);
  };

  const handleRestoreTrade = async (trade) => {
    await runWrite(() => updateTradeInDB(trade, restoreDeletedTrade(trade)), `復原交易（${trade.cusip}）`);
  };

  const handleSaveTrade = async (e) => {
    e.preventDefault();
    const existingTrade = editingTradeId ? trades.find(t => t.id === editingTradeId) : null;
    if (editingTradeId && !existingTrade) {
      alert('這筆交易已不在帳本（可能已在其他裝置移至回收桶），資料沒有變更。');
      return;
    }
    // An edit writes only what the user changed in the form, on top of the trade as
    // it is stored now, and it is that combination which has to be valid.
    const formFields = existingTrade
      ? pickEditedFields(openedFormsRef.current.trade, formData)
      : pickFields(formData, TRADE_FORM_FIELDS);
    const entry = { ...existingTrade, ...formFields };
    if (!isSupportedTreasuryType(entry)) {
      alert('TIPS 暫未支援，請選擇 T-Bill、T-Note 或 T-Bond。');
      return;
    }
    if (!isValidISODate(entry.tradeDate) || !isValidISODate(entry.maturityDate) || toDateAtMidnight(entry.maturityDate) <= toDateAtMidnight(entry.tradeDate)) {
      alert('請輸入有效交收日及較後的到期日。');
      return;
    }
    const faceValue = Number(entry.faceValue);
    const cleanPrice = Number(entry.cleanPrice);
    const commission = Number(entry.commission || 0);
    const couponRate = Number(entry.couponRate || 0);
    const couponFrequency = Number(entry.couponFrequency);
    if (!Number.isFinite(faceValue) || faceValue <= 0 || !Number.isFinite(cleanPrice) || cleanPrice <= 0 || !Number.isFinite(commission) || commission < 0) {
      alert('面值及價格必須大於 0，手續費不可為負數。');
      return;
    }
    if (isCouponTreasury(entry) && !isValidAccruedInterestInput(entry.accruedInterestPer100)) {
      alert('應計利息不可為負數；留空即自動計算。');
      return;
    }
    if (isCouponTreasury(entry) && (!Number.isFinite(couponRate) || couponRate < 0 || couponFrequency !== 2)) {
      alert('美國國債票息率必須有效，派息頻率必須為每半年一次。');
      return;
    }
    if (
      existingTrade?.status === 'closed'
      && (entry.tradeDate > existingTrade.closeDate || entry.maturityDate < existingTrade.closeDate)
    ) {
      alert(`平倉交收日（${existingTrade.closeDate}）必須介乎開倉交收日與到期日之間，請調整日期。`);
      return;
    }
    // Besides the edited fields, a market price still copied from the purchase quote
    // follows it; other prices and close terms stay as stored.
    const saveLabel = `儲存交易（${entry.cusip}）`;
    const saved = existingTrade
      ? await submitOnce('dialog', () => updateTradeInDB(existingTrade, applyTradeFormEdit(existingTrade, formFields)), saveLabel)
      : await submitOnce('dialog', () => {
        const newTrade = normalizeTradeForStorage({ ...formFields, id: makeTradeId(), status: 'active' });
        return createTradeInDB({ ...newTrade, currentMarketPrice: newTrade.cleanPrice, priceUpdatedAt: newTrade.tradeDate });
      }, saveLabel);
    if (!saved) return;
    closeTradeForm();
  };

  const handleClosePosition = async (e) => {
    e.preventDefault();
    const trade = trades.find(t => t.id === closingTradeId);
    if (!trade) return;
    if (!isValidISODate(closeData.closeDate) || toDateAtMidnight(closeData.closeDate) < toDateAtMidnight(trade.tradeDate) || toDateAtMidnight(closeData.closeDate) > toDateAtMidnight(trade.maturityDate)) {
      alert('平倉交收日必須介乎開倉交收日與到期日之間。');
      return;
    }
    const closePrice = Number(closeData.closePrice);
    const closeCommission = Number(closeData.closeCommission || 0);
    const closeAccruedInterest = closeData.closeAccruedInterestPer100 === '' ? null : Number(closeData.closeAccruedInterestPer100);
    if (!Number.isFinite(closePrice) || closePrice <= 0 || !Number.isFinite(closeCommission) || closeCommission < 0 || (closeAccruedInterest != null && (!Number.isFinite(closeAccruedInterest) || closeAccruedInterest < 0))) {
      alert('平倉價格必須大於 0，手續費及應計利息不可為負數。');
      return;
    }
    const closedTrade = {
      ...trade,
      status: 'closed',
      closeDate: closeData.closeDate,
      closePrice: closeData.closePrice,
      closeCommission: closeData.closeCommission,
      closeAccruedInterestPer100: closeData.closeAccruedInterestPer100,
      currentMarketPrice: closeData.closePrice,
      priceUpdatedAt: closeData.closeDate,
    };
    if (!await submitOnce('dialog', () => updateTradeInDB(trade, closedTrade), `平倉（${trade.cusip}）`)) return;
    setIsCloseModalOpen(false);
  };

  const handleUpdatePrice = async () => {
    const submitted = priceEdit;
    const n = Number(submitted.value);
    if (!Number.isFinite(n) || n <= 0) {
      alert('請輸入有效價格');
      return;
    }
    // Close the editor first: the new price shows straight away, and by the time
    // the server answers another row may be open.
    setPriceEdit(null);
    const trade = trades.find(t => t.id === submitted.id);
    if (!trade) return;
    const saved = await runWrite(() => updateTradeInDB(trade, {
      ...trade,
      currentMarketPrice: roundMarketPriceForStorage(n),
      priceUpdatedAt: formatDateOnly(todayObj),
    }), `更新市場價格（${trade.cusip}）`);
    // Give a refused price back for correction, unless another row is being edited.
    if (!saved) setPriceEdit((current) => current ?? submitted);
  };

  const handleAdoptFredPrice = async (trade) => {
    if (!hasCurrentFredEstimate(trade)) return;
    await runWrite(() => updateTradeInDB(trade, {
      ...trade,
      currentMarketPrice: Number(trade.fredEstimatedPrice),
      priceUpdatedAt: trade.fredEstimatedAt,
    }), `採用 FRED 理論價（${trade.cusip}）`);
  };

  // --- 匯出 / 匯入 ---
  const handleExport = () => {
    const backupTrades = buildTradeBackup(trades, deletedTrades);
    if (backupTrades.length === 0) return;
    downloadJson(JSON.stringify(backupTrades, null, 2), `treasury-backup-${formatDateOnly(new Date())}.json`);
  };

  const handleImport = () => {
    if (!user) {
      alert('請先登入再匯入交易。');
      return;
    }
    if (!navigator.onLine) {
      alert('匯入需要網絡連線，以確保所有交易一次過寫入。請連線後再試。');
      return;
    }
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json';
    input.onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      if (file.size > MAX_IMPORT_BYTES) {
        alert('匯入檔案不可超過 1 MB。');
        return;
      }
      try {
        const text = await file.text();
        const imported = JSON.parse(text);
        if (!Array.isArray(imported)) { alert('檔案格式錯誤：需要為交易陣列。'); return; }
        if (imported.length > MAX_IMPORT_TRADES) { alert(`每次最多匯入 ${MAX_IMPORT_TRADES} 筆交易。`); return; }
        const existingIds = new Set([...trades, ...deletedTrades].map(t => t.id));
        const errors = [];
        const pendingTrades = [];

        for (let i = 0; i < imported.length; i++) {
          const prefix = `第 ${i + 1} 筆`;
          const rawTrade = imported[i];
          let trade;
          try {
            trade = normalizeTradeBackupEntry(rawTrade);
          } catch (error) {
            errors.push(`${prefix}：${error.message}`);
            continue;
          }
          if (existingIds.has(trade.id)) { errors.push(`${prefix}：交易識別碼（id）重複`); continue; }

          existingIds.add(trade.id);
          pendingTrades.push(trade);
        }

        if (pendingTrades.length > 0) {
          const batch = writeBatch(db);
          pendingTrades.forEach((trade) => {
            batch.set(doc(db, 'users', user.uid, 'trades', trade.id), trade);
          });
          try {
            await batch.commit();
          } catch (error) {
            console.error('批次匯入 Firestore 失敗：', error);
            alert(`匯入失敗，沒有任何交易寫入。${describeFirestoreError(error)}`);
            return;
          }
        }

        const added = pendingTrades.length;
        const skipped = imported.length - added;
        setImportAuditLog(prev => [{
          id: Date.now().toString(),
          ts: new Date().toISOString(),
          total: imported.length,
          added,
          skipped,
          errors: errors.slice(0, 10),
        }, ...prev].slice(0, 10));

        alert(`匯入完成：新增 ${added} 筆交易，略過 ${skipped} 筆。`);
      } catch { alert('匯入失敗：無法讀取或解析檔案。'); }
    };
    input.click();
  };

  // --- 登入畫面 UI ---
  if (authLoading) return <div className="app-loading"><Loader2 className="animate-spin" size={42}/></div>;

  if (!user) {
    return (
      <div className="auth-screen">
        <svg className="auth-curve" viewBox="0 0 1200 500" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 500V430C150 330 260 270 420 225S760 130 900 105s200-25 300-25v420z" />
          <path d="M0 430C150 330 260 270 420 225S760 130 900 105s200-25 300-25" />
        </svg>
        <div className="auth-card">
          <h1>美國國債帳本</h1>
          <p>記錄持倉，追蹤派息及到期本金。登入後，帳本會安全同步至雲端。</p>
          <button onClick={handleGoogleLogin} className="google-signin">
            <svg width="20" height="20" viewBox="0 0 24 24">
              <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z" />
              <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z" />
              <path fill="#FBBC05" d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z" />
              <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
            </svg>
            使用 Google 帳號登入
          </button>
        </div>
      </div>
    );
  }

  // --- 主畫面 UI ---
  if (!isDbReady) return <div className="app-loading"><Loader2 className="animate-spin" size={42}/></div>;

  const renderDashboard = () => {
    const year = todayObj.getFullYear();
    const sortedActiveTrades = [...activeTrades].sort((a, b) => String(a.maturityDate).localeCompare(String(b.maturityDate)));
    const maxDays = Math.max(...sortedActiveTrades.map(t => calculateDaysBetween(todayObj, t.maturityDate) ?? 0), 1);
    const receivedThisYear = receivedCoupons.filter(c => c.date.getFullYear() === year).reduce((sum, c) => sum + c.amount, 0);
    const upcomingThisYear = upcomingCouponsList.reduce((sum, c) => sum + c.amount, 0);
    const formatCountdown = (d) => {
      if (d < 30) return `${d} 天`;
      if (d < 365) return `${Math.floor(d / 30)} 個月 ${d % 30} 天`;
      return `${Math.floor(d / 365)} 年 ${Math.floor((d % 365) / 30)} 個月`;
    };
    const valueTone = (value) => (value >= 0 ? 'value-gain' : 'value-loss');

    const forecastColumns = cashFlow.calendar.map(({ month, coupon, principal }, index) => {
      const [columnYear, columnMonth] = month.split('-').map(Number);
      return {
        key: month,
        month: `${columnMonth}月`,
        note: index === 0 || columnMonth === 1 ? columnYear : '',
        value: coupon,
        principal,
        description: `${columnYear}年${columnMonth}月：派息 ${formatSignedUsd(coupon)}，到期本金 ${formatSignedUsd(principal)}`,
      };
    });
    const yearColumns = couponCalendar.map((value, month) => {
      const current = todayObj.getMonth();
      const tone = month > current ? 'expected' : month === current ? 'current' : '';
      const status = { expected: '預計', current: '本月' }[tone] ?? '已收';
      return { key: month, month: `${month + 1}月`, value, tone, description: `${month + 1}月：${value === 0 ? '沒有派息' : formatSignedUsd(value)}（${status}）` };
    });
    const visibleMonths = showAllCashFlow ? cashFlow.months : cashFlow.months.slice(0, CASH_FLOW_PREVIEW_MONTHS);
    const hiddenMonths = cashFlow.months.length - CASH_FLOW_PREVIEW_MONTHS;

    return (
      <div className="dashboard-view">
        <section className="hero" aria-label="組合摘要">
          <div className="app-container hero-grid">
            <div className="hero-total">
              <p className="hero-label">美債組合市值（全價）</p>
              <p className="hero-value">${formatUsd(portfolioMetrics.totalFullMarketValue)}</p>
              <p className="hero-detail">淨價 ${formatUsd(portfolioMetrics.totalMarketValue)} · 應計利息 ${formatUsd(portfolioMetrics.totalAccruedInterest)} · {supportedActiveTrades.length} 筆活躍持倉</p>
              <dl className="hero-figures">
                <div>
                  <dt>未實現盈虧</dt>
                  <dd>{formatSignedUsd(portfolioMetrics.totalUnrealizedPnL)}</dd>
                  {portfolioMetrics.pendingCloseCount > 0 && <dd className="hero-note">包括 {portfolioMetrics.pendingCloseCount} 筆待交收平倉 {formatSignedUsd(portfolioMetrics.pendingClosePnL)}</dd>}
                </div>
                <div>
                  <dt>累計已實現利潤</dt>
                  <dd>{formatSignedUsd(portfolioMetrics.totalRealizedPnL)}</dd>
                  <dd className="hero-note">包括平倉、到期結算及已收派息</dd>
                </div>
                <div>
                  <dt title="按全價市值加權；賣空倉位以負收益計入">加權平均 YTM</dt>
                  <dd>{portfolioMetrics.totalWeightYTM == null ? '--' : `${portfolioMetrics.totalWeightYTM.toFixed(2)}%`}</dd>
                  <dd className="hero-note benchmark-row">
                    <label htmlFor="benchmark-select" className="sr-only">對比基準</label>
                    <select id="benchmark-select" value={selectedBenchmark} onChange={(e) => setSelectedBenchmark(e.target.value)}>
                      <option value="UST10Y">對比 UST 10 年</option>
                      <option value="SGOV">對比 SGOV（約 3 個月）</option>
                      <option value="SHY">對比 SHY（約 2 年）</option>
                      <option value="IEF">對比 IEF（約 7 年）</option>
                      <option value="TLT">對比 TLT（約 20 年）</option>
                    </select>
                    <span>基準 {benchmarkMetrics.benchmarkYield == null ? '--' : `${benchmarkMetrics.benchmarkYield.toFixed(2)}%`}，利差 {benchmarkMetrics.spread == null ? '--' : `${benchmarkMetrics.spread >= 0 ? '+' : '−'}${Math.abs(benchmarkMetrics.spread).toFixed(2)}%`}</span>
                  </dd>
                </div>
                <div>
                  <dt>平均每月利息</dt>
                  <dd>${formatUsd(portfolioMetrics.monthlyAvgIncome)}</dd>
                  <dd className="hero-note">票息加短期國庫券折讓，年化後平均</dd>
                </div>
              </dl>
            </div>
            <figure className="hero-forecast">
              <figcaption>
                <span>未來 {CASH_FLOW_MONTHS} 個月派息</span>
                <strong>{formatSignedUsd(cashFlow.couponTotal)}</strong>
              </figcaption>
              <MonthlyColumns items={forecastColumns} height={224} label="每月派息及到期本金" />
              {cashFlow.principalTotal !== 0 && <p className="hero-principal"><span className="principal-key" aria-hidden="true" />到期本金合計 {formatSignedUsd(cashFlow.principalTotal)}</p>}
            </figure>
          </div>
        </section>

        <div className="app-container dashboard-sections">
        <section className="panel" aria-labelledby="cash-flow-title">
          <div className="panel-heading">
            <div>
              <h2 id="cash-flow-title">未來 {CASH_FLOW_MONTHS} 個月現金流</h2>
              <p className="panel-subtitle">{cashFlow.count > 0 && `共 ${cashFlow.count} 筆，合計 ${formatSignedUsd(cashFlow.total)}。`}遇週末或假期，實際付款會順延至下一個工作日。</p>
            </div>
          </div>
          {cashFlow.count === 0 ? <p className="empty-note">未來 {CASH_FLOW_MONTHS} 個月暫無派息或到期本金。</p> : (
            <>
              <div className="cash-flow-months">
                {visibleMonths.map(({ month, total, events }) => (
                  <section key={month}>
                    <h3><span>{month.slice(0, 4)}年{Number(month.slice(5))}月</span><span>{formatSignedUsd(total)}</span></h3>
                    <ul>
                      {events.map((event) => (
                        <li key={event.id} className={`is-${event.kind}`}>
                          <span className="event-date">{Number(event.dateStr.slice(8))}日</span>
                          <span className="event-name">{event.cusip} <small>{event.kind === 'principal' ? '到期本金' : '派息'}</small></span>
                          <strong className={event.amount < 0 ? 'value-loss' : undefined}>{formatSignedUsd(event.amount)}</strong>
                        </li>
                      ))}
                    </ul>
                  </section>
                ))}
              </div>
              {hiddenMonths > 0 && (
                <button type="button" className="secondary-button show-more" aria-expanded={showAllCashFlow} onClick={() => setShowAllCashFlow((shown) => !shown)}>
                  {showAllCashFlow ? '收起' : `顯示其餘 ${hiddenMonths} 個月份`}
                </button>
              )}
            </>
          )}
        </section>

        <div className="market-grid">
          <section className="panel" aria-labelledby="yield-curve-title">
            <div className="panel-heading">
              <div>
                <h2 id="yield-curve-title">美債收益率曲線</h2>
                <p className="panel-subtitle">
                  {yieldCurve?.observationDate ? `FRED 觀察日 ${yieldCurve.observationDate}` : 'FRED 收益率曲線'}
                  {yieldCurveChartData?.spread2s10s != null && ` · 10Y–2Y ${yieldCurveChartData.spread2s10s >= 0 ? '+' : '−'}${Math.abs(yieldCurveChartData.spread2s10s).toFixed(2)}%`}
                </p>
              </div>
              <button type="button" onClick={handleRefreshCurve} disabled={isFetchingCurve} title="重新讀取市場收益率" aria-label="重新讀取市場收益率" className="icon-button">
                {isFetchingCurve ? <Loader2 size={18} className="animate-spin" /> : <RefreshCw size={18} />}
              </button>
            </div>
            <ul className="chart-legend" aria-label="圖例">
              <li><span className="legend-line" aria-hidden="true" />收益率曲線</li>
              <li><span className="legend-dot legend-dot--buy" aria-hidden="true" />買入 YTM</li>
              <li><span className="legend-dot legend-dot--sell" aria-hidden="true" />賣空 YTM</li>
            </ul>
          {yieldCurveError && <p className="inline-error" role="alert"><AlertCircle size={14} />{yieldCurveError}</p>}
          {yieldCurveChartData ? (
            <div className="yield-chart" aria-label="美債收益率曲線圖；移動滑鼠或觸控曲線可查看年期、收益率及附近持倉">
              <ChartBoundary>
                <Suspense fallback={<div className="chart-placeholder" role="status">正在載入收益率曲線…</div>}>
                  <YieldCurveChart {...yieldCurveChartData} />
                </Suspense>
              </ChartBoundary>
            </div>
          ) : (
            <div className="chart-placeholder" role="status">{isFetchingCurve ? '正在載入收益率曲線…' : '暫時未有收益率曲線資料。'}</div>
          )}
          </section>

          <section className="panel" aria-labelledby="coupon-calendar-title">
            <div className="panel-heading">
              <div>
                <h2 id="coupon-calendar-title">{year} 年派息</h2>
                <p className="panel-subtitle">全年 ${formatUsd(couponCalendar.reduce((sum, value) => sum + value, 0))}</p>
              </div>
            </div>
            <ul className="chart-legend" aria-label="圖例">
              <li><span className="legend-swatch" aria-hidden="true" />已收／本月</li>
              <li><span className="legend-swatch legend-swatch--expected" aria-hidden="true" />預計</li>
            </ul>
            <MonthlyColumns items={yearColumns} height={190} label={`${year} 年每月派息`} />
            <dl className="year-totals">
              <div><dt>已收</dt><dd>${formatUsd(receivedThisYear)}</dd></div>
              <div><dt>尚餘</dt><dd>${formatUsd(upcomingThisYear)}</dd></div>
            </dl>
          </section>
        </div>

        <section className="panel" aria-labelledby="maturity-title">
          <div className="panel-heading">
            <div className="min-w-0">
              <h2 id="maturity-title">持倉到期概覽</h2>
              <p className="panel-subtitle">現價 YTM 以自訂市場淨價加應計利息，按該價格的報價日計算；曲線 YTM 為 FRED 曲線於相同剩餘年期的插值。</p>
            </div>
          </div>
          {sortedActiveTrades.length === 0 ? <p className="empty-note">暫無活躍持倉。</p> : (
            <ul className="maturity-list">
              {sortedActiveTrades.map(trade => {
                const days = calculateDaysBetween(todayObj, trade.maturityDate);
                const forwardDays = calculateForwardDaysBetween(todayObj, trade.maturityDate);
                const ytm = getTradeYTM(applyPriceSource(trade), todayObj);
                const marketYtm = forwardDays && forwardDays > 0 ? getMarketYTMFromCurve(yieldCurve, forwardDays / 365.25) : null;
                const delta = marketYtm != null && ytm != null ? ytm - marketYtm : null;
                const tone = days < 30 ? 'critical' : days < 90 ? 'warning' : 'normal';
                return (
                  <li key={trade.id} className="maturity-row">
                    <div className="maturity-id">
                      <p className="maturity-cusip">{trade.cusip || trade.type.toUpperCase()}</p>
                      <p className="maturity-meta">{TREASURY_TYPE_LABELS[trade.type] || trade.type} · {trade.maturityDate} 到期</p>
                    </div>
                    <div className={`maturity-time maturity-time--${tone}`}>
                      <span className="maturity-countdown">{formatCountdown(days)}{tone !== 'normal' && <em>即將到期</em>}</span>
                      <progress max="100" value={Math.min((days / maxDays) * 100, 100)} aria-label={`${trade.cusip || trade.type} 剩餘年期`} />
                    </div>
                    <div className="maturity-yield">
                      <span>現價 YTM</span>
                      <strong>{ytm == null ? '--' : `${ytm.toFixed(2)}%`}</strong>
                    </div>
                    <div className="maturity-yield">
                      <span>曲線 YTM</span>
                      <strong>{marketYtm == null ? '--' : `${marketYtm.toFixed(2)}%`}</strong>
                      {delta != null && <em className={valueTone(delta)}>{delta >= 0 ? '+' : '−'}{Math.abs(delta).toFixed(2)}</em>}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {importAuditLog.length > 0 && (
          <section className="panel" aria-labelledby="import-audit-title">
            <div className="panel-heading">
              <h2 id="import-audit-title">匯入稽核記錄</h2>
            </div>
            <ul className="audit-list">
              {importAuditLog.map(log => (
                <li key={log.id}>
                  <p className="audit-title">{new Date(log.ts).toLocaleString('zh-HK')} · 新增 {log.added} / {log.total}</p>
                  {log.skipped > 0 && <p className="audit-warning">略過 {log.skipped} 筆（詳見驗證規則）</p>}
                  {log.errors?.length > 0 && <p className="audit-detail" title={log.errors.join(' | ')}>例子：{log.errors[0]}</p>}
                </li>
              ))}
            </ul>
          </section>
        )}
        </div>
      </div>
    );
  };

  const renderYtmCalculator = () => {
    const update = (field, value) => setYtmForm(prev => ({ ...prev, [field]: value }));
    const pct = (value) => value == null || !Number.isFinite(value) ? '--' : `${value.toFixed(3)}%`;

    return (
      <div className="calculator-view app-container">
        <div className="calculator-panel">
          <div className="panel-heading">
            <div>
              <h2>買入前 YTM 試算器</h2>
              <p className="panel-subtitle">買入美債前，估算未計及已計入手續費後的到期收益率。</p>
            </div>
            <button onClick={() => { pendingCusipFormsRef.current.delete('ytm'); setYtmForm(defaultYtmForm); }} className="secondary-button">重設</button>
          </div>

          <div className="calculator-grid">
            <div className="field-grid">
              <div className="field-wide">
                <label htmlFor="ytm-cusip" className="field-label">CUSIP（可選，自動帶入條款）</label>
                <input id="ytm-cusip" value={ytmForm.cusip || ''} onChange={(e) => setYtmForm(prev => withCusipTerms('ytm', { ...prev, cusip: e.target.value }))} placeholder="例如 91282CXXX" autoComplete="off" />
                {renderCusipHint({ ...ytmForm, cusip: ytmForm.cusip || '' }, (terms) => setYtmForm(prev => ({ ...prev, ...terms })))}
              </div>
              <div>
                <label htmlFor="ytm-type" className="field-label">債券類型</label>
                <select id="ytm-type" value={ytmForm.type} onChange={(e) => setYtmForm(prev => ({ ...withTreasuryType(prev, e.target.value), accruedInterestPer100: e.target.value === 't-bill' ? '' : prev.accruedInterestPer100 }))}>
                  <option value="t-bill">短期國庫券（T-Bill）</option>
                  <option value="t-note">中期國庫券（T-Note）</option>
                  <option value="t-bond">長期國庫券（T-Bond）</option>
                  <option value="tips" disabled>通脹保值國債（TIPS，暫未支援）</option>
                </select>
              </div>
              <div>
                <label htmlFor="ytm-face-value" className="field-label">面值</label>
                <input id="ytm-face-value" type="number" min="1" step="100" value={ytmForm.faceValue} onChange={(e) => update('faceValue', e.target.value)} />
              </div>
              <div>
                <label htmlFor="ytm-trade-date" className="field-label">交收日期</label>
                <input id="ytm-trade-date" type="date" value={ytmForm.tradeDate} onChange={(e) => update('tradeDate', e.target.value)} />
              </div>
              <div>
                <label htmlFor="ytm-maturity-date" className="field-label">到期日</label>
                <input id="ytm-maturity-date" type="date" value={ytmForm.maturityDate} onChange={(e) => update('maturityDate', e.target.value)} />
              </div>
              <div>
                <label htmlFor="ytm-clean-price" className="field-label">市場報價（潔淨價格）</label>
                <input id="ytm-clean-price" type="number" min="0.001" step="any" value={ytmForm.cleanPrice} onChange={(e) => update('cleanPrice', e.target.value)} />
              </div>
              <div>
                <label htmlFor="ytm-commission" className="field-label">手續費</label>
                <input id="ytm-commission" type="number" min="0" step="0.01" value={ytmForm.commission} onChange={(e) => update('commission', e.target.value)} />
              </div>
              {ytmForm.type !== 't-bill' && (
                <>
                  <div>
                    <label htmlFor="ytm-coupon-rate" className="field-label">票息率 (%)</label>
                    <input id="ytm-coupon-rate" type="number" min="0" step="0.125" value={ytmForm.couponRate} onChange={(e) => update('couponRate', e.target.value)} />
                  </div>
                  <div>
                    <label htmlFor="ytm-coupon-frequency" className="field-label">派息頻率</label>
                    <select id="ytm-coupon-frequency" value={ytmForm.couponFrequency} onChange={(e) => update('couponFrequency', e.target.value)}>
                      <option value="2">半年一次</option>
                    </select>
                  </div>
                  {isCouponTreasury(ytmForm) && (
                    <div className="field-wide">
                      <label htmlFor="ytm-accrued-interest" className="field-label">每 100 元面值的應計利息（可選）</label>
                      <input id="ytm-accrued-interest" type="number" min="0" step="any" value={ytmForm.accruedInterestPer100} onChange={(e) => update('accruedInterestPer100', e.target.value)} placeholder="自動計算" />
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="quote-result">
              {!ytmQuote.isValid ? (
                <div className="empty-note empty-note--tall">
                  請輸入有效的到期日、價格及面值以計算 YTM；手續費及應計利息不可為負數。
                </div>
              ) : (
                <>
                  <div className="quote-hero">
                    <div>
                      <p className="quote-hero-label">扣除結算成本後 YTM</p>
                      <p className="quote-hero-value">{pct(ytmQuote.netYtm)}</p>
                    </div>
                    <dl className="quote-hero-side">
                      <div><dt>未計手續費 YTM</dt><dd>{pct(ytmQuote.grossYtm)}</dd></div>
                      <div>
                        <dt>對比 FRED 曲線</dt>
                        <dd>
                          {ytmQuote.spreadToCurve == null ? '--' : `${ytmQuote.spreadToCurve >= 0 ? '+' : '−'}${Math.abs(ytmQuote.spreadToCurve).toFixed(3)}%`}
                        </dd>
                      </div>
                    </dl>
                  </div>
                  {ytmQuote.marketYield != null && (
                    <p className="quote-curve-note">FRED 曲線於 {ytmQuote.years.toFixed(2)} 年的插值收益率為 {ytmQuote.marketYield.toFixed(3)}%</p>
                  )}

                  <dl className="quote-list">
                    <div><dt>淨價</dt><dd>{formatPrice(ytmQuote.cleanPrice)}</dd></div>
                    <div><dt>每 100 元面值應計利息</dt><dd>{ytmQuote.accruedInterestPer100.toFixed(3)}</dd></div>
                    <div><dt>全價</dt><dd>{ytmQuote.dirtyPrice.toFixed(3)}</dd></div>
                    <div><dt>全價連手續費（每 100 元面值）</dt><dd>{ytmQuote.priceWithCommission.toFixed(3)}</dd></div>
                    <div><dt>距離到期</dt><dd>{ytmQuote.days.toLocaleString()} 日</dd></div>
                    <div><dt>總成本</dt><dd>${formatUsd(ytmQuote.totalCost)}</dd></div>
                    <div><dt>估算票息收入</dt><dd>${formatUsd(ytmQuote.couponEstimate)}</dd></div>
                    <div><dt>到期估算利潤</dt><dd className={ytmQuote.maturityProfit >= 0 ? 'value-gain' : 'value-loss'}>{formatSignedUsd(ytmQuote.maturityProfit)}</dd></div>
                    <div><dt>打和淨價</dt><dd>{ytmQuote.breakevenPrice.toFixed(3)}</dd></div>
                  </dl>

                  <button
                    type="button"
                    onClick={handleAddYtmToLedger}
                    disabled={submitting.calculator}
                    className="primary-button"
                  >
                    <Plus size={16} /> 加入債券帳本
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderTrades = () => {
    let displayedTrades = [];
    if (ledgerSubTab === 'active') displayedTrades = activeTrades;
    else if (ledgerSubTab === 'closed') displayedTrades = [...maturedTrades, ...closedTrades].sort((a,b) => String(b.tradeDate).localeCompare(String(a.tradeDate)));

    return (
      <div className="trades-panel app-container">
        <div className="panel-heading">
          <h2>債券交易總帳</h2>
          <button onClick={openNewTradeForm} className="primary-button"><Plus size={18} /> 新增交易</button>
        </div>
        <div className="ledger-tabs" role="tablist" aria-label="帳本分類">
          <button id="ledger-tab-active" role="tab" aria-selected={ledgerSubTab === 'active'} aria-controls="ledger-panel" onClick={() => setLedgerSubTab('active')}>活躍 ({activeTrades.length})</button>
          <button id="ledger-tab-closed" role="tab" aria-selected={ledgerSubTab === 'closed'} aria-controls="ledger-panel" onClick={() => setLedgerSubTab('closed')}>已結算 ({maturedTrades.length + closedTrades.length})</button>
          <button id="ledger-tab-coupons" role="tab" aria-selected={ledgerSubTab === 'coupons'} aria-controls="ledger-panel" onClick={() => setLedgerSubTab('coupons')}>收息 ({receivedCoupons.length})</button>
          <button id="ledger-tab-deleted" role="tab" aria-selected={ledgerSubTab === 'deleted'} aria-controls="ledger-panel" onClick={() => setLedgerSubTab('deleted')}>回收桶 ({deletedTrades.length})</button>
        </div>
        {ledgerSubTab === 'active' && (
          <label className="price-source">
            <input
              type="checkbox"
              checked={followFredPrice}
              onChange={(event) => { setFollowFredPrice(event.target.checked); saveFollowFredPrice(event.target.checked); }}
            />
            <span>
              自動採用 FRED 理論價
              <small>市值、損益及 YTM 會跟隨較新的 FRED 理論價；你的報價如日期相同或較新則優先。理論價並非可成交報價，關閉後即還原你輸入的價格。</small>
            </span>
          </label>
        )}
        <div id="ledger-panel" role="tabpanel" aria-labelledby={`ledger-tab-${ledgerSubTab}`} className="table-shell">
          {ledgerSubTab === 'coupons' ? (
             <table className="data-table coupon-table"><thead><tr><th>派息日期</th><th>CUSIP／類型</th><th className="num">派息金額（美元）</th></tr></thead><tbody>{receivedCoupons.length === 0 ? <tr><td colSpan="3" className="table-empty">尚未有派息紀錄。</td></tr> : [...receivedCoupons].sort((a,b) => b.date - a.date).map(c => (<tr key={c.id}><td data-label="派息日期">{c.dateStr}</td><td data-label="CUSIP" className="cell-primary">{c.cusip}</td><td data-label="金額" className={`num cell-pnl ${c.amount >= 0 ? 'value-gain' : 'value-loss'}`}>{formatSignedUsd(c.amount)}</td></tr>))}</tbody></table>
          ) : ledgerSubTab === 'deleted' ? (
            <table className="data-table holdings-table">
              <thead><tr><th>CUSIP</th><th>類型</th><th className="num">面值</th><th>刪除時間</th><th>操作</th></tr></thead>
              <tbody>{deletedTrades.length === 0 ? <tr><td colSpan="5" className="table-empty">回收桶沒有交易。</td></tr> : [...deletedTrades].sort((a,b) => String(b.deletedAt).localeCompare(String(a.deletedAt))).map(trade => (<tr key={trade.id}><td data-label="CUSIP" className="cell-primary">{trade.cusip || '--'}</td><td data-label="類型">{TREASURY_TYPE_LABELS[trade.type] || trade.type}</td><td data-label="面值" className="num">${toFiniteNumber(trade.faceValue).toLocaleString()}</td><td data-label="刪除時間">{new Date(trade.deletedAt).toLocaleString('zh-HK')}</td><td data-label="操作" className="cell-actions"><button type="button" onClick={() => handleRestoreTrade(trade)} className="secondary-button"><RotateCcw size={14}/> 復原</button></td></tr>))}</tbody>
            </table>
          ) : (
            <table className="data-table holdings-table">
              <thead>
                <tr><th>CUSIP</th><th>方向／類型</th><th className="num">面值</th><th className="num">成本（淨價）</th>{ledgerSubTab === 'active' ? <><th className="num">{followFredPrice ? '市場淨價' : '自訂市場淨價'}</th><th className="num">FRED 理論淨價</th><th className="num">未實現損益</th></> : <><th className="num">平倉價</th><th className="num">損益</th></>}<th>操作</th></tr>
              </thead>
              <tbody>
                {displayedTrades.length === 0 ? <tr><td colSpan="8" className="table-empty">無紀錄。</td></tr> : displayedTrades.map(trade => {
                  const isMaturedBond = isMatured(trade.maturityDate, todayObj) && trade.status !== 'closed';
                  const isUnsupported = !isSupportedTreasuryType(trade);
                  // Actions below keep using `trade`; only the figures follow the price source.
                  const valuedTrade = applyPriceSource(trade);
                  const isFredPriced = valuedTrade !== trade;
                  const pnl = calculateTradePricePnl(valuedTrade, todayObj);
                  const faceValue = toFiniteNumber(trade.faceValue);
                  const cleanPrice = toFiniteNumber(trade.cleanPrice);
                  const marketPrice = toFiniteNumber(valuedTrade.currentMarketPrice, cleanPrice);
                  const fredEstimateIsCurrent = hasCurrentFredEstimate(trade);
                  const fredEstimatedPrice = fredEstimateIsCurrent ? Number(trade.fredEstimatedPrice) : NaN;
                  const priceAsOf = getMarketPriceAsOf(valuedTrade);
                  const priceAgeDays = getMarketPriceAgeDays(valuedTrade, todayObj);
                  const priceIsStale = isMarketPriceStale(valuedTrade, todayObj);
                  const canAdoptFredPrice = fredEstimateIsCurrent && !isUnsupported
                    && (!priceAsOf || trade.fredEstimatedAt > priceAsOf)
                    && Math.abs(fredEstimatedPrice - marketPrice) >= 0.0005;
                  const accruedInterestPer100 = getCurrentAccruedInterestPer100(trade, todayObj);
                  const dirtyPrice = getDirtyPrice(marketPrice, accruedInterestPer100) || marketPrice;
                  const closePrice = toFiniteNumber(trade.closePrice, marketPrice);
                  return (
                    <tr key={trade.id}>
                      <td data-label="CUSIP" className="cell-primary">{trade.cusip || '--'}<div className="cell-note">到期：{trade.maturityDate}</div></td>
                      <td data-label="類型"><span className={`trade-side ${trade.side === 'sell' ? 'trade-side--sell' : 'trade-side--buy'}`}>{trade.side === 'sell' ? '賣空' : '買入'}</span><span className={`treasury-badge treasury-badge--${trade.type}`}>{TREASURY_TYPE_LABELS[trade.type] || trade.type}</span>{isUnsupported && <div className="cell-note value-loss">暫不支援計算</div>}{isMaturedBond && <div className="cell-note is-warning">已到期</div>}{trade.status === 'closed' && (isClosePending(trade, todayObj) ? <div className="cell-note is-warning">待交收（{trade.closeDate}）</div> : <div className="cell-note">已平倉（{trade.closeDate}）</div>)}</td>
                      <td data-label="面值" className="num">${faceValue.toLocaleString()}</td><td data-label="成本淨價" className="num">{formatPrice(cleanPrice)}</td>
                      {ledgerSubTab === 'active' ? (
                        <><td data-label="市場淨價" className="num">{priceEdit?.id === trade.id ? (<div className="price-editor"><input aria-label="新市場價格" type="number" step="any" value={priceEdit.value} onChange={(e)=>setPriceEdit({ id: trade.id, value: e.target.value })} onKeyDown={(e)=>{ if (e.key === 'Escape') setPriceEdit(null); else if (e.key === 'Enter') handleUpdatePrice(); }}/><button type="button" onClick={()=>handleUpdatePrice()} className="link-button">儲存</button><button type="button" onClick={()=>setPriceEdit(null)} className="link-button">取消</button></div>) : (<div><button type="button" className="price-button" onClick={()=>setPriceEdit({ id: trade.id, value: marketPrice })}>{formatPrice(marketPrice)} <Edit2 size={13}/></button>{isCouponTreasury(trade) && <div className="cell-note">應計利息 {accruedInterestPer100.toFixed(3)} · <span className="nowrap">全價 {dirtyPrice.toFixed(3)}</span></div>}<div className={`cell-note ${priceIsStale ? 'is-warning' : ''}`}>{priceAsOf ? `${isFredPriced ? 'FRED 自動 · 觀察日' : '報價日'} ${priceAsOf}` : '報價日未記錄'}{priceAsOf && priceAgeDays > 0 && <span className="nowrap">（{priceAgeDays} 日前）</span>}</div></div>)}</td><td data-label="FRED 理論淨價" className="num"><div>{Number.isFinite(fredEstimatedPrice) && fredEstimatedPrice > 0 ? fredEstimatedPrice.toFixed(3) : '--'}</div>{fredEstimateIsCurrent && <div className="cell-note">觀察日 {trade.fredEstimatedAt}</div>}{canAdoptFredPrice && <button type="button" onClick={() => handleAdoptFredPrice(trade)} title="以 FRED 理論淨價作為自訂市場淨價，報價日為 FRED 觀察日" className="link-button">採用為市場價</button>}</td><td data-label="損益" className={`num cell-pnl ${pnl == null ? '' : pnl>=0?'value-gain':'value-loss'}`}>{pnl == null ? '--' : formatSignedUsd(pnl)}</td></>
                      ) : (
                        <><td data-label="平倉價" className="num">{trade.status === 'closed' ? formatPrice(closePrice) : '100.000（面值）'}</td><td data-label="損益" className={`num cell-pnl ${pnl == null ? '' : pnl>=0?'value-gain':'value-loss'}`}>{pnl == null ? '--' : formatSignedUsd(pnl)}</td></>
                      )}
                      <td data-label="操作" className="cell-actions"><div><button aria-label="編輯交易" title="編輯交易" onClick={() => openTradeForm(trade, trade.id)} className="icon-button"><Edit2 size={18} /></button>{ledgerSubTab === 'active' && <button aria-label="平倉" onClick={()=>{setClosingTradeId(trade.id); setCloseData({ closeDate: formatDateOnly(new Date()), closePrice: trade.currentMarketPrice, closeCommission: 0, closeAccruedInterestPer100: '' }); setIsCloseModalOpen(true);}} className="icon-button" title="平倉"><LogOut size={18} /></button>}<button aria-label="移至回收桶" title="移至回收桶" onClick={() => handleDeleteTrade(trade)} className="icon-button icon-button--danger"><Trash2 size={18} /></button></div></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="app-shell">
      <header className="app-nav">
        <div className="app-container">
          <h1>美國國債帳本</h1>
          <div className="primary-tabs" role="tablist" aria-label="主要功能">
            <button id="primary-tab-dashboard" role="tab" aria-selected={activeTab === 'dashboard'} aria-controls="primary-panel" onClick={() => setActiveTab('dashboard')}>
              <TrendingUp size={20} aria-hidden="true" /> 債券分析
            </button>
            <button id="primary-tab-trades" role="tab" aria-selected={activeTab === 'trades'} aria-controls="primary-panel" onClick={() => setActiveTab('trades')}>
              <History size={20} aria-hidden="true" /> 債券帳本
            </button>
            <button id="primary-tab-ytm" role="tab" aria-selected={activeTab === 'ytm'} aria-controls="primary-panel" onClick={() => setActiveTab('ytm')}>
              <Calculator size={20} aria-hidden="true" /> 到期收益率試算
            </button>
          </div>
          <div className="nav-actions">
            <span className="nav-user" title={`UID：${user.uid}`}>{user.email}</span>
            <button onClick={handleExport} disabled={trades.length + deletedTrades.length === 0} title="匯出資料" aria-label="匯出資料"><Download size={18}/><span>匯出</span></button>
            <button onClick={handleImport} title="匯入資料" aria-label="匯入資料"><Upload size={18}/><span>匯入</span></button>
            <button onClick={handleLogout} title="登出" aria-label="登出"><LogOut size={18}/><span>登出</span></button>
          </div>
        </div>
      </header>
      <main>
        {dbError && (
          <div role="alert" className="status-banner status-banner--danger">
            <AlertCircle size={17} />
            <span>{dbError}</span>
          </div>
        )}
        {!isOnline && (
          <div role="status" className="status-banner status-banner--offline">
            <WifiOff size={17} />
            <span>離線模式：正在顯示這部裝置上的帳本副本。新增或修改會先儲存在裝置上，重新連線後自動同步。{pendingWriteCount > 0 && `（${pendingWriteCount} 項待同步）`}</span>
          </div>
        )}
        {isOnline && pendingWriteCount > 0 && (
          <div role="status" className="status-banner status-banner--offline">
            <Loader2 size={17} className="animate-spin" />
            <span>正在同步 {pendingWriteCount} 項變更…</span>
          </div>
        )}
        {writeErrors.length > 0 && (
          <div role="alert" className="status-banner status-banner--danger">
            <AlertCircle size={17} />
            <div>{writeErrors.map((message, index) => <p key={index}>{message}</p>)}</div>
            <button type="button" onClick={() => setWriteErrors([])} aria-label="關閉提示" className="banner-dismiss"><X size={15} /></button>
          </div>
        )}
        {stalePriceTrades.length > 0 && (
          <div role="status" className="status-banner status-banner--warning">
            <AlertCircle size={17} />
            <span>有 {stalePriceTrades.length} 筆持倉的自訂市場價超過 {STALE_MARKET_PRICE_DAYS} 日未更新或沒有報價日期。YTM 會按報價日計算，但市值及未實現損益仍沿用舊價。</span>
            {(activeTab !== 'trades' || ledgerSubTab !== 'active') && (
              <button type="button" onClick={() => { setActiveTab('trades'); setLedgerSubTab('active'); }} className="link-button">前往帳本更新</button>
            )}
          </div>
        )}
        {unsupportedTips.length > 0 && (
          <div role="status" className="status-banner status-banner--warning">
            <AlertCircle size={17} />
            <span>偵測到 {unsupportedTips.length} 筆既有 TIPS。資料仍保留在帳本，但在加入 CPI 指數比率模型前不會計入估值、YTM、利息或損益。</span>
          </div>
        )}
        <div id="primary-panel" role="tabpanel" aria-labelledby={`primary-tab-${activeTab}`}>
          {activeTab === 'dashboard' ? renderDashboard() : activeTab === 'ytm' ? renderYtmCalculator() : renderTrades()}
        </div>
      </main>

      {isFormOpen && (
        <div className="modal-backdrop">
          <div ref={tradeDialogRef} role="dialog" aria-modal="true" aria-labelledby="trade-dialog-title" className="modal-panel">
            <div className="modal-header"><h2 id="trade-dialog-title">{editingTradeId ? '編輯交易' : '新增債券交易'}</h2><button onClick={dismissDialog} disabled={submitting.dialog} className="icon-button" aria-label="關閉"><X size={20} /></button></div>
            <div className="modal-body"><fieldset disabled={submitting.dialog}>
              <form id="tradeForm" onSubmit={handleSaveTrade}>
                  <div className="field-grid">
                    <div className="field-wide">
                      <label htmlFor="trade-cusip" className="field-label">CUSIP／名稱</label>
                      <input id="trade-cusip" required name="cusip" value={formData.cusip} onChange={(e)=>setFormData(withCusipTerms('trade', {...formData, cusip: e.target.value}))} autoComplete="off" />
                      {renderCusipHint(formData, (terms) => setFormData((prev) => ({ ...prev, ...terms })))}
                    </div>
                    <div>
                      <label htmlFor="trade-type" className="field-label">債券類型</label>
                      <select id="trade-type" required name="type" value={formData.type} onChange={(e)=>setFormData({...withTreasuryType(formData, e.target.value), couponRate: e.target.value==='t-bill'?0:formData.couponRate})}><option value="t-bill">短期國庫券（T-Bill）</option><option value="t-note">中期國庫券（T-Note）</option><option value="t-bond">長期國庫券（T-Bond）</option><option value="tips" disabled>通脹保值國債（TIPS，暫未支援）</option></select>
                    </div>
                    <div>
                      <label htmlFor="trade-side" className="field-label">交易方向</label>
                      <select id="trade-side" required name="side" value={formData.side} onChange={(e)=>setFormData({...formData, side: e.target.value})}><option value="buy">買入</option><option value="sell">賣空</option></select>
                    </div>
                    <div>
                      <label htmlFor="trade-date" className="field-label">買入／開倉交收日</label>
                      <input id="trade-date" required type="date" name="tradeDate" value={formData.tradeDate} onChange={(e)=>setFormData({...formData, tradeDate: e.target.value})} />
                    </div>
                    <div>
                      <label htmlFor="trade-maturity-date" className="field-label">到期日</label>
                      <input id="trade-maturity-date" required type="date" name="maturityDate" value={formData.maturityDate} onChange={(e)=>setFormData({...formData, maturityDate: e.target.value})} />
                    </div>
                    <div>
                      <label htmlFor="trade-face-value" className="field-label">面值（美元）</label>
                      <input id="trade-face-value" required type="number" name="faceValue" value={formData.faceValue} onChange={(e)=>setFormData({...formData, faceValue: e.target.value})} />
                    </div>
                    <div>
                      <label htmlFor="trade-clean-price" className="field-label">淨價</label>
                      <input id="trade-clean-price" required type="number" step="any" name="cleanPrice" value={formData.cleanPrice} onChange={(e)=>setFormData({...formData, cleanPrice: e.target.value})} />
                    </div>
                    <div>
                      <label htmlFor="trade-commission" className="field-label">手續費（美元）</label>
                      <input id="trade-commission" type="number" step="0.01" name="commission" value={formData.commission} onChange={(e)=>setFormData({...formData, commission: e.target.value})} />
                    </div>
                    {formData.type !== 't-bill' && (<>
                      <div>
                        <label htmlFor="trade-coupon-rate" className="field-label">票息率（%）</label>
                        <input id="trade-coupon-rate" required type="number" step="0.125" name="couponRate" value={formData.couponRate} onChange={(e)=>setFormData({...formData, couponRate: e.target.value})} />
                      </div>
                      <div className="field-wide">
                        <label htmlFor="trade-coupon-frequency" className="field-label">派息頻率</label>
                        <select id="trade-coupon-frequency" name="couponFrequency" value={formData.couponFrequency} onChange={(e)=>setFormData({...formData, couponFrequency: e.target.value})}>
                          {Number(formData.couponFrequency) !== 2 && <option value={formData.couponFrequency} disabled>舊資料頻率不受支援，請改為半年一次</option>}
                          <option value="2">半年一次</option>
                        </select>
                      </div>
                    </>)}
                  </div>
              </form>
              {isCouponTreasury(formData) && (
                <div className="field-after">
                  <label htmlFor="trade-accrued-interest" className="field-label">每 100 元面值的應計利息（可選）</label>
                  <input id="trade-accrued-interest" form="tradeForm" type="number" min="0" step="any" value={formData.accruedInterestPer100 ?? ''} onChange={(e)=>setFormData({...formData, accruedInterestPer100: e.target.value})} placeholder="自動計算" />
                </div>
              )}
            </fieldset></div>
            <div className="modal-footer"><button onClick={dismissDialog} disabled={submitting.dialog} className="secondary-button">取消</button><button type="submit" form="tradeForm" disabled={submitting.dialog} className="primary-button">儲存交易</button></div>
          </div>
        </div>
      )}
      
      {/* 平倉彈出視窗 */}
      {isCloseModalOpen && (
        <div className="modal-backdrop">
          <div ref={closeDialogRef} role="dialog" aria-modal="true" aria-labelledby="close-dialog-title" className="modal-panel">
            <div className="modal-header"><h2 id="close-dialog-title">平倉結算</h2></div>
            <form id="closeForm" onSubmit={handleClosePosition} className="modal-body"><fieldset disabled={submitting.dialog} className="field-stack">
              <p>平倉後，該筆債券會移入「已結算」，利潤會按全價（淨價加應計利息）鎖定，並於交收日計入已實現利潤。</p>
              <div><label htmlFor="close-date" className="field-label">賣出／平倉交收日</label><input id="close-date" required type="date" value={closeData.closeDate} onChange={(e)=>setCloseData({...closeData, closeDate: e.target.value})} /></div>
              <div><label htmlFor="close-price" className="field-label">成交淨價</label><input id="close-price" required type="number" step="any" value={closeData.closePrice} onChange={(e)=>setCloseData({...closeData, closePrice: e.target.value})} /></div>
              {isCouponTreasury(trades.find((trade) => trade.id === closingTradeId)) && <div><label htmlFor="close-accrued-interest" className="field-label">每 100 元面值的平倉應計利息（可選）</label><input id="close-accrued-interest" type="number" min="0" step="any" value={closeData.closeAccruedInterestPer100} onChange={(e)=>setCloseData({...closeData, closeAccruedInterestPer100: e.target.value})} placeholder="自動計算" /></div>}
              <div><label htmlFor="close-commission" className="field-label">平倉手續費（美元）</label><input id="close-commission" type="number" step="0.01" value={closeData.closeCommission} onChange={(e)=>setCloseData({...closeData, closeCommission: e.target.value})} /></div>
            </fieldset></form>
            <div className="modal-footer"><button onClick={dismissDialog} disabled={submitting.dialog} className="secondary-button">取消</button><button type="submit" form="closeForm" disabled={submitting.dialog} className="primary-button">確認平倉</button></div>
          </div>
        </div>
      )}
    </div>
  );
}
