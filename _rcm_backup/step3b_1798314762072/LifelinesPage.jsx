/* rcm-patch-v3 */
import React, { useState, useEffect, useRef, useCallback, useMemo, memo } from 'react';
import {
  ShieldCheck, Activity, TreePine, Sparkles, RefreshCw, Phone,
  MessageCircle, X, Users, Lock, Eye, EyeOff, Crown, Award, Clock,
  MailCheck, Calendar
} from 'lucide-react';
import socketService from '../../services/socketService';
import * as lifelinesApi from '../../services/lifelinesApiClient';
import ActiveBuildersTab from './ActiveBuildersTab';
import ReportsTab from './ReportsTab';
import TeamTree from '../Lifelines/TeamTree';
import { BrandBar, OverviewHero, OverviewBody } from './OverviewHero';
import './LifelinesPage.css';

const {
  syncLifelines,
  logoutLifelines,
  getLifelinesOverview,
  getActivePurchasers,
  getMemberFullProfile
} = lifelinesApi;

const ACTIVE_ID_KEY = 'rcm_active_buyer_id';
const COLORS = { green: '#16A34A', red: '#DC2626', slate: '#94A3B8', amber: '#F59E0B', mu: '#64748B' };
const MIN_LOADER_MS = 450;
const PULL_TRIGGER = 64;
const REFRESH_COOLDOWN_MS = 2000;
const OVERVIEW_CACHE_TTL_MS = 30000;
const OVERVIEW_SNAP_MAX_AGE_MS = 5 * 60 * 1000;
const OVERVIEW_PAST_SNAP_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SYNC_COMPLETE_COOLDOWN_MS = 5000;

const EMPTY_PURCHASERS_PAYLOAD = {
  rootLegs: [],
  byLeg: {},
  data: [],
  totalActivePurchasers: 0,
  newPurchasersCount: 0,
  repeatPurchasersCount: 0,
  availableMonthKeys: [],
  selfPurchased: false,
  selfPurchaser: null,
  hasSnapshotData: true
};

const numberFmt = new Intl.NumberFormat('en-IN');
const formatDecimal2 = (v) => {
  const num = Number(v || 0);
  if (!Number.isFinite(num)) return 0;
  return Math.round(num * 100) / 100;
};
const formatNumber = (v) => numberFmt.format(formatDecimal2(v));

const formatCompactIndian = (v, { compactFrom = 1e5 } = {}) => {
  const num = Number(v || 0);
  if (!Number.isFinite(num)) return '0';
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1e7) {
    const cr = abs / 1e7;
    const str = cr >= 100
      ? numberFmt.format(Math.round(cr))
      : cr.toFixed(cr >= 10 ? 1 : 2).replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');
    return `${sign}${str} Cr`;
  }
  if (abs >= compactFrom && abs >= 1e5) {
    const lk = abs / 1e5;
    const str = lk.toFixed(lk >= 10 ? 1 : 2).replace(/\.0+$|(\.\d*[1-9])0+$/, '$1');
    return `${sign}${str} L`;
  }
  return numberFmt.format(formatDecimal2(num));
};

const nid = (n) => String(n?.buyer_id ?? n?.id ?? '');
const isTerminatedItem = (n) =>
  Number(n?.status ?? 1) === 0 || String(n?.statusLabel || '').toUpperCase() === 'TERMINATED';

const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } },
  del: (k) => { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
};

function readOverviewSnap(id, mKey, isPast = false) {
  if (!id || !mKey) return null;
  const key = 'rcm_ov_snap_' + id + ':' + mKey + ':' + (isPast ? 1 : 0);
  try {
    const raw = store.get(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    const maxAge = isPast ? OVERVIEW_PAST_SNAP_MAX_AGE_MS : OVERVIEW_SNAP_MAX_AGE_MS;
    const age = Date.now() - Number(parsed?.at || 0);
    if (!parsed?.at || age < 0 || age > maxAge) {
      store.del(key);
      return null;
    }
    if (parsed && parsed.data) {
      const d = parsed.data;
      const pv = Number(d.total_pv ?? d.totals?.totalPv ?? 0);
      const legsLen = Array.isArray(d.legs) ? d.legs.length : (Array.isArray(d.directLegs) ? d.directLegs.length : 0);
      if (pv > 0 && legsLen > 0) return d;
    }
  } catch (e) {}
  return null;
}

function getApiRoot() {
  const base = lifelinesApi.API_BASE || process.env.REACT_APP_API_URL || '';
  const cleanBase = String(base).replace(/\/+$/, '');
  if (!cleanBase) return '/api';
  if (cleanBase.endsWith('/api/lifelines')) return cleanBase.replace(/\/lifelines$/, '');
  return cleanBase.endsWith('/api') ? cleanBase : `${cleanBase}/api`;
}

function getLifelinesToken() {
  return (
    (typeof lifelinesApi.getLifelinesToken === 'function' ? lifelinesApi.getLifelinesToken() : '') ||
    store.get('lifelines_token') ||
    store.get('rcm_lifelines_token') ||
    store.get('token') ||
    ''
  );
}

async function fetchLifelinesJson(path) {
  const token = getLifelinesToken();
  const headers = { 'Content-Type': 'application/json' };
  if (token) {
    headers['x-lifelines-token'] = token;
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(`${getApiRoot()}${path}`, {
    method: 'GET',
    headers,
    credentials: 'include',
    cache: 'no-store'
  });
  let body = null;
  try { body = await res.json(); } catch (e) { body = null; }
  if (!res.ok) {
    const err = new Error(body?.message || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return body;
}

async function callLiveCheck(buyerId) {
  if (!buyerId) return { pvChanged: false, deltaTriggered: false };
  const exportName = ['live', 'Check', 'Lifelines'].join('');
  const fn = lifelinesApi ? lifelinesApi[exportName] : null;
  if (typeof fn === 'function') {
    return fn(buyerId);
  }
  if (!getLifelinesToken()) {
    return { pvChanged: false, deltaTriggered: false };
  }
  return fetchLifelinesJson(`/lifelines/live-check/${encodeURIComponent(buyerId)}`);
}

async function fetchOverviewForMonth(buyerId, monthKey, isPastMonth, { forceRefresh = false } = {}) {
  if (!isPastMonth && typeof getLifelinesOverview === 'function') {
    return getLifelinesOverview(buyerId, '', { forceRefresh });
  }
  return fetchLifelinesJson(`/lifelines/overview/${encodeURIComponent(buyerId)}?monthKey=${encodeURIComponent(toCleanMonthKey(monthKey))}`);
}

async function fetchActivePurchasersForMonth(buyerId, monthKey, { forceRefresh = false } = {}) {
  if (typeof getActivePurchasers === 'function') {
    return getActivePurchasers(buyerId, { monthKey, limit: 5000 }, { forceRefresh });
  }
  return fetchLifelinesJson(
    `/lifelines/active-purchasers/${encodeURIComponent(buyerId)}?monthKey=${encodeURIComponent(toCleanMonthKey(monthKey))}&limit=5000`
  );
}

async function fetchMemberProfileForMonth(rootId, memberId, monthKey, isPastMonth) {
  if (!isPastMonth && typeof getMemberFullProfile === 'function') {
    return getMemberFullProfile(rootId, memberId);
  }
  return fetchLifelinesJson(
    `/lifelines/member/${encodeURIComponent(memberId)}?rootBuyerId=${encodeURIComponent(rootId)}&monthKey=${encodeURIComponent(toCleanMonthKey(monthKey))}`
  );
}

const toCleanMonthKey = (v) => {
  if (!v) return '';
  if (typeof v === 'object') {
    const raw = v.key || v.monthKey || v.month_key || v.value || '';
    return typeof raw === 'object' ? '' : String(raw).trim();
  }
  const s = String(v).trim();
  return s === '[object Object]' ? '' : s;
};
const getInitials = (v) => {
  const t = String(v || '').trim();
  if (!t) return 'TD';
  if (/^\d+$/.test(t)) return t.slice(0, 2);
  const p = t.split(/\s+/).filter(Boolean);
  return p.length === 1 ? p[0].slice(0, 2).toUpperCase() : (p[0][0] + p[1][0]).toUpperCase();
};
const formatJoinDate = (d) => {
  if (!d) return '';
  const x = new Date(d);
  if (Number.isNaN(x.getTime())) return String(d);
  return x.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
};
const formatMonthKeyLabel = (mKey) => {
  const clean = String(mKey || '').replace(/\D/g, '');
  if (!/^\d{6}$/.test(clean)) return '';
  const y = Number(clean.slice(0, 4));
  const m = Number(clean.slice(4, 6)) - 1;
  return new Date(y, m, 1).toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
};
const formatKyc = (s) => {
  if (s === null || s === undefined || s === '') return '—';
  if (s === 1 || s === 'A') return 'Active';
  if (s === 0 || s === 'T') return 'Terminated';
  return String(s);
};
const formatPersonLabel = (name, id) => {
  if (name && id) return `${name} (ID ${id})`;
  if (name) return String(name);
  if (id) return `ID ${id}`;
  return '';
};

const toWhatsappNumber = (m) => {
  const d = String(m || '').replace(/\D/g, '');
  if (d.length === 10) return `91${d}`;
  return d.length >= 11 ? d : '';
};
const getActiveSocket = () => {
  if (typeof socketService?.on === 'function') return socketService;
  return socketService?.getSocket?.() || socketService?.socket || null;
};

const Avatar = memo(function Avatar({ name, id, photoUrl, color, size = 56, fontSize = 16 }) {
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [photoUrl]);
  return (
    <div className="ll-av" style={{ width: size, height: size, border: `${size < 44 ? 2 : 3}px solid ${color}`, color }}>
      {photoUrl && !failed
        ? <img src={photoUrl} alt="" loading="lazy" onError={() => setFailed(true)} />
        : <span style={{ fontSize }}>{getInitials(name || id)}</span>}
    </div>
  );
});

function MonthYearPicker({ selectedYear, setSelectedYear, selectedMonth, setSelectedMonth, years, compact = false }) {
  const h = compact ? 36 : 40;
  const fs = compact ? 12.5 : 13;
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'nowrap' }}>
      <select
        className="ll-in"
        aria-label="Month"
        style={{ width: compact ? 104 : 124, height: h, fontSize: fs, padding: '0 8px', fontWeight: 700 }}
        value={selectedMonth}
        onChange={(e) => setSelectedMonth(e.target.value)}
      >
        {Array.from({ length: 12 }, (_, i) => {
          const m = String(i + 1).padStart(2, '0');
          return (
            <option key={m} value={m}>
              {new Date(2000, i, 1).toLocaleString('en-IN', { month: compact ? 'short' : 'long' })}
            </option>
          );
        })}
      </select>
      <select
        className="ll-in"
        aria-label="Year"
        style={{ width: compact ? 76 : 90, height: h, fontSize: fs, padding: '0 8px', fontWeight: 700 }}
        value={selectedYear}
        onChange={(e) => setSelectedYear(e.target.value)}
      >
        {years.map((y) => <option key={y} value={y}>{y}</option>)}
      </select>
    </div>
  );
}

const LOADER_STEPS = [
  'Connecting securely',
  'Reading your group structure',
  'Calculating PV for every member',
  'Preparing your dashboard'
];

function LiveLoader({ full = false, note }) {
  const [i, setI] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setI((x) => Math.min(x + 1, LOADER_STEPS.length - 1)), 500);
    return () => clearInterval(t);
  }, []);
  return (
    <div className={`ll-ld${full ? ' full' : ''}`} role="status" aria-live="polite">
      <div className="ll-orb"><span /><span /><Crown size={28} /></div>
      <div className="ll-ldt">{LOADER_STEPS[i]}...</div>
      <div className="ll-ldb"><i /></div>
      <div className="ll-lds">{note || 'Fetching your latest live data'}</div>
      <div className="ll-skel" aria-hidden="true">{[0, 1, 2, 3].map((k) => <div key={k} className="ll-sk" />)}</div>
    </div>
  );
}

function HealthBar({ active, inactive, terminated }) {
  const sum = Math.max(1, active + inactive + terminated);
  const w = (x) => `${(x / sum) * 100}%`;
  return (
    <>
      <div className="ll-hb" role="img" aria-label={`${active} active, ${inactive} inactive, ${terminated} terminated`}>
        <i style={{ width: w(active), background: COLORS.green }} />
        <i style={{ width: w(inactive), background: COLORS.amber }} />
        <i style={{ width: w(terminated), background: COLORS.red }} />
      </div>
      <div className="ll-lg">
        <span><b style={{ background: COLORS.green }} />Active {formatNumber(active)}</span>
        <span><b style={{ background: COLORS.amber }} />Inactive (0 PV) {formatNumber(inactive)}</span>
        <span><b style={{ background: COLORS.red }} />Terminated {formatNumber(terminated)}</span>
      </div>
    </>
  );
}

function SyncPill({ buyerId, onComplete }) {
  const [t, setT] = useState(null);
  const onCompleteRef = useRef(onComplete);
  useEffect(() => { onCompleteRef.current = onComplete; }, [onComplete]);

  useEffect(() => {
    const socket = getActiveSocket();
    if (!socket || !buyerId) return undefined;
    let hideTimer;
    let flushTimer;
    let latest = null;
    const handle = (data) => {
      if (!data || String(data.buyerId) !== String(buyerId)) return;
      latest = data;
      if (data.isComplete) {
        clearTimeout(flushTimer); flushTimer = null;
        setT(data);
        if (onCompleteRef.current) onCompleteRef.current(data);
        clearTimeout(hideTimer);
        hideTimer = setTimeout(() => setT(null), 2500);
        return;
      }
      if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = null; setT(latest); }, 800);
    };
    socket.on('LIFELINES_SYNC_PROGRESS', handle);
    return () => {
      clearTimeout(hideTimer); clearTimeout(flushTimer);
      if (socket.off) socket.off('LIFELINES_SYNC_PROGRESS', handle);
    };
  }, [buyerId]);

  if (!t) return null;
  const isError = t.status === 'error';
  const done = t.isComplete && !isError;
  const countVal = Number(t.totalParsed || t.count || 0);
  return (
    <div className="ll-sync-slim" role="status" aria-live="polite">
      <span
        className="ll-dot"
        style={{
          width: 7,
          height: 7,
          background: isError ? COLORS.red : COLORS.green,
          animation: t.isComplete ? 'none' : 'llPulse 1.2s infinite'
        }}
      />
      <span>
        {isError
          ? 'Sync interrupted'
          : done
            ? 'Group data updated'
            : `Updating group in background...${countVal > 0 ? ` (${formatNumber(countVal)})` : ''}`}
      </span>
    </div>
  );
}

function SetupPendingModal({ info, onClose }) {
  if (!info) return null;
  return (
    <div className="ll-modal-ov" role="dialog" aria-modal="true" onClick={onClose}>
      <div className="ll-modal-card" onClick={(e) => e.stopPropagation()}>
        <div className="ll-modal-badge"><Clock size={24} /></div>
        <h3 style={{ margin: 0, fontFamily: 'var(--fd)', fontSize: 20 }}>Lifeline Setup In Progress (Within 24 Hours)</h3>
        <p style={{ margin: '8px 0 14px', fontSize: 13.5, color: COLORS.mu, lineHeight: 1.55 }}>
          {info.message || 'Your Lifeline setup is in progress and will be ready within 24 hours. We will notify you via email once completed.'}
        </p>

        <div className="ll-kv" style={{ marginBottom: 14 }}>
          <div className="k">Buyer ID & Status</div>
          <div className="v">ID {info.buyerId} • {info.status || 'PENDING_BUILD'}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 8, fontSize: 12, color: '#0369A1', fontWeight: 700 }}>
            <MailCheck size={15} />
            <span>Notification will be sent once your tree is ready.</span>
          </div>
        </div>

        <button type="button" className="ll-btn p" style={{ width: '100%' }} onClick={onClose}>
          <span>Got it</span>
        </button>
      </div>
    </div>
  );
}

function ConnectScreen({ canClose, onClose, loginId, setLoginId, password, setPassword, formError, isConnecting, onConnect, subtitle }) {
  const [showPass, setShowPass] = useState(false);
  return (
    <div className="lc" role="dialog" aria-modal="true" aria-labelledby="lc-title">
      {canClose && <button type="button" className="lc-x" aria-label="Close" onClick={onClose}><X size={18} /></button>}
      <div className="lc-card">
        <div className="lc-emblem"><ShieldCheck size={28} /></div>
        <h2 id="lc-title">{canClose ? 'Update your live data' : 'Connect your account'}</h2>
        <div className="tag">{subtitle || 'Sign in with your Buyer ID and password to sync your group, PV, and purchase data.'}</div>

        <div className="lc-field">
          <label htmlFor="ll-buyer">Buyer ID</label>
          <div className="lc-inw">
            <Users size={18} className="lead" />
            <input id="ll-buyer" className="lc-input" value={loginId} onChange={(e) => setLoginId(e.target.value.replace(/\D/g, ''))}
              inputMode="numeric" maxLength={10} autoComplete="username" placeholder="Enter your Buyer ID" />
          </div>
        </div>
        <div className="lc-field">
          <label htmlFor="ll-pass">Password</label>
          <div className="lc-inw">
            <Lock size={18} className="lead" />
            <input id="ll-pass" className="lc-input" type={showPass ? 'text' : 'password'} value={password}
              onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" placeholder="Enter your password"
              onKeyDown={(e) => { if (e.key === 'Enter' && !isConnecting) onConnect(); }} />
            <button type="button" className="lc-eye" aria-label={showPass ? 'Hide password' : 'Show password'} onClick={() => setShowPass((s) => !s)}>
              {showPass ? <EyeOff size={18} /> : <Eye size={18} />}
            </button>
          </div>
        </div>

        {formError && <div className="lc-error" role="alert">{formError}</div>}

        <button type="button" className="lc-cta" onClick={onConnect} disabled={isConnecting}>
          {isConnecting ? (<><span className="lc-spin" />Verifying...</>) : (<><Sparkles size={18} />{canClose ? 'Update my data' : 'Connect now'}</>)}
        </button>

        <div className="lc-trust">
          <div><Lock size={16} />Password never stored</div>
          <div><ShieldCheck size={16} />Secure connection</div>
          <div><Users size={16} />Private to you</div>
        </div>
        <div className="lc-note">Your password is used only to verify your session and is never saved.</div>
      </div>
    </div>
  );
}

export default function LifelinesPage() {
  const [initialId] = useState(() => store.get(ACTIVE_ID_KEY) || store.get('rcm_buyer_id') || '');
  const nowD = new Date();
  const currentYearStr = String(nowD.getFullYear());
  const currentMonthStr = String(nowD.getMonth() + 1).padStart(2, '0');
  const currentMonthKey = `${currentYearStr}${currentMonthStr}`;

  const [activeBuyerId, setActiveBuyerId] = useState(initialId);
  const [loginId, setLoginId] = useState(initialId);
  const [password, setPassword] = useState('');
  const [showSyncModal, setShowSyncModal] = useState(!initialId);
  const [modalSubtitle, setModalSubtitle] = useState('');
  const [formError, setFormError] = useState('');
  const [isConnecting, setIsConnecting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [initialOv] = useState(() => readOverviewSnap(initialId, currentMonthKey, false));
  const [booting, setBooting] = useState(Boolean(initialId) && !initialOv);
  const [loadError, setLoadError] = useState('');
  const [notice, setNotice] = useState('');
  const [noticeType, setNoticeType] = useState('error');
  const [setupPendingInfo, setSetupPendingInfo] = useState(null);

  const [overview, setOverview] = useState(() => initialOv);
  const [activeTab, setActiveTab] = useState('overview');
  const [selectedLeg, setSelectedLeg] = useState('all');
  const [treeRefreshToken, setTreeRefreshToken] = useState(0);

  const [selectedMember, setSelectedMember] = useState(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [joiningLegTab, setJoiningLegTab] = useState('all');
  const [historyMonthFilter, setHistoryMonthFilter] = useState('all');

  const [selectedYear, setSelectedYear] = useState(currentYearStr);
  const [selectedMonth, setSelectedMonth] = useState(currentMonthStr);
  const monthKey = `${selectedYear}${selectedMonth}`;
  const isViewingPastMonth = monthKey !== currentMonthKey;

  const [purchasersPayload, setPurchasersPayload] = useState(EMPTY_PURCHASERS_PAYLOAD);

  const [gate, setGate] = useState(Boolean(initialId) && !initialOv);
  const [pull, setPull] = useState(0);
  const [refreshing, setRefreshing] = useState(false);

  const apiRoot = useMemo(() => getApiRoot(), []);
  const sessionRef = useRef(0);
  const activeIdRef = useRef(activeBuyerId);
  const monthKeyRef = useRef(monthKey);
  const isPastMonthRef = useRef(isViewingPastMonth);
  const purchasersPayloadRef = useRef(purchasersPayload);
  const refreshingRef = useRef(refreshing);
  const loadAllInflightRef = useRef(null);
  const purchasersReqRef = useRef(0);
  const purchasersInflightRef = useRef(new Map());
  const overviewInflightRef = useRef(new Map());
  const overviewCacheRef = useRef(new Map());
  const loadedPurchasersKeyRef = useRef('');
  const lastPurchasersForceAtRef = useRef({ key: '', at: 0 });
  const lastCompleteRef = useRef(0);
  const lastRefreshAtRef = useRef(0);
  const profileInflightRef = useRef(new Set());
  const visitedRef = useRef({});
  const pullRef = useRef({ x: 0, y: 0, active: false, val: 0 });
  const refreshFnRef = useRef(null);
  const firstMonthEffectRef = useRef(true);

  useEffect(() => { activeIdRef.current = activeBuyerId; }, [activeBuyerId]);
  useEffect(() => { monthKeyRef.current = monthKey; isPastMonthRef.current = isViewingPastMonth; }, [monthKey, isViewingPastMonth]);
  useEffect(() => { purchasersPayloadRef.current = purchasersPayload; }, [purchasersPayload]);
  useEffect(() => { refreshingRef.current = refreshing; }, [refreshing]);

  const handleSessionExpired = useCallback(() => {
    const id = activeIdRef.current;
    if (id) setLoginId(id);
    setModalSubtitle('Your session expired. Sign in once to unlock fresh live data.');
    setShowSyncModal(true);
  }, []);

  const resetSessionState = useCallback(() => {
    sessionRef.current += 1;
    loadAllInflightRef.current = null;
    profileInflightRef.current.clear();
    overviewInflightRef.current.clear();
    overviewCacheRef.current.clear();
    purchasersInflightRef.current.clear();
    visitedRef.current = {};
    loadedPurchasersKeyRef.current = '';
    setOverview(null);
    setPurchasersPayload(EMPTY_PURCHASERS_PAYLOAD);
    setSelectedLeg('all');
    setSelectedMember(null);
    setDrawerOpen(false);
    setSyncing(false);
    setLoadError('');
    setActiveBuyerId('');
  }, []);

  const loadOverview = useCallback(async (id, mKey, isPast, sid, { force = false } = {}) => {
    const cacheKey = `${id}:${mKey}:${isPast ? 1 : 0}`;
    if (!force) {
      const cached = overviewCacheRef.current.get(cacheKey);
      if (cached && Date.now() - cached.at < OVERVIEW_CACHE_TTL_MS) {
        if (sid === sessionRef.current) {
          setOverview(cached.data);
          if (!isPast && cached.data?.crawl?.running) setSyncing(true);
        }
        return cached.data;
      }
      try {
        const snapRaw = localStorage.getItem('rcm_ov_snap_' + cacheKey);
        if (snapRaw) {
          const snap = JSON.parse(snapRaw);
          const maxAge = isPast ? OVERVIEW_PAST_SNAP_MAX_AGE_MS : OVERVIEW_SNAP_MAX_AGE_MS;
          const age = Date.now() - Number(snap?.at || 0);
          if (!snap?.at || age < 0 || age > maxAge) {
            try { localStorage.removeItem('rcm_ov_snap_' + cacheKey); } catch (_) {}
          } else if (snap?.data) {
            const sd = snap.data;
            const sPv = Number(sd.total_pv ?? sd.totals?.totalPv ?? 0);
            const sLegs = Array.isArray(sd.legs) ? sd.legs.length : (Array.isArray(sd.directLegs) ? sd.directLegs.length : 0);
            if (sPv > 0 && sLegs > 0) {
              setOverview((prev) => {
                const pPv = Number(prev?.total_pv ?? prev?.totals?.totalPv ?? 0);
                const pLegs = Array.isArray(prev?.legs) ? prev.legs.length : (Array.isArray(prev?.directLegs) ? prev.directLegs.length : 0);
                return (prev && pPv > 0 && pLegs > 0) ? prev : sd;
              });
            }
          }
        }
      } catch (e) {}
      const existingPromise = overviewInflightRef.current.get(cacheKey);
      if (existingPromise) {
        return existingPromise;
      }
    }

    const reqPromise = (async () => {
      try {
        const json = await fetchOverviewForMonth(id, mKey, isPast, { forceRefresh: force });
        if (sid !== sessionRef.current) return null;
        if (json?.success && json.data) {
          const isWarming = Boolean(json.warming || json.data?.warming);
          if (!isWarming) {
            overviewCacheRef.current.set(cacheKey, { at: Date.now(), data: json.data });
            try { localStorage.setItem('rcm_ov_snap_' + cacheKey, JSON.stringify({ at: Date.now(), data: json.data })); } catch (e) {}
          }
          setOverview((prev) => {
            const nextPv = Number(json.data.total_pv ?? json.data.totals?.totalPv ?? 0);
            const nextLegs = Array.isArray(json.data.legs) ? json.data.legs.length : (Array.isArray(json.data.directLegs) ? json.data.directLegs.length : 0);
            const prevPv = Number(prev?.total_pv ?? prev?.totals?.totalPv ?? 0);
            const prevLegs = Array.isArray(prev?.legs) ? prev.legs.length : (Array.isArray(prev?.directLegs) ? prev.directLegs.length : 0);
            const prevTeam = Number(prev?.total_team ?? prev?.totals?.totalMembers ?? 0);
            const prevSelf = Number(prev?.self_pv ?? prev?.totals?.selfPv ?? 0);
            const nextSelf = Number(json.data.self_pv ?? json.data.totals?.selfPv ?? 0);
            const prevSelfAmt = Number(prev?.self_repurchase_amt ?? prev?.totals?.selfRepurchaseAmt ?? prev?.repurchase_amt ?? 0);
            const nextSelfAmt = Number(json.data.self_repurchase_amt ?? json.data.totals?.selfRepurchaseAmt ?? json.data.repurchase_amt ?? 0);
            if (!isPast && prev && prevPv > 0) {
              if (nextPv <= 0 || (prevLegs > 0 && nextLegs === 0)) {
                return { ...prev, crawl: json.data.crawl || prev.crawl };
              }
              if (isWarming && prevTeam > 0) {
                const freshActive = Number(json.data.active_purchasers ?? json.data.totals?.activePurchasers ?? 0);
                const hasFreshWarm = freshActive > 0 && nextLegs > 0;
                return hasFreshWarm
                  ? {
                      ...prev,
                      total_pv: Math.max(prevPv, nextPv),
                      active_purchasers: freshActive,
                      inactive_members: json.data.inactive_members ?? prev.inactive_members,
                      terminated_members: json.data.terminated_members ?? prev.terminated_members,
                      legs: json.data.legs || prev.legs,
                      directLegs: json.data.directLegs || prev.directLegs,
                      active_purchasers_by_leg: json.data.active_purchasers_by_leg || prev.active_purchasers_by_leg,
                      totals: { ...(prev.totals || {}), ...(json.data.totals || {}) },
                      crawl: json.data.crawl || prev.crawl
                    }
                  : { ...prev, crawl: json.data.crawl || prev.crawl };
              }
              if ((prevSelf > 0 && nextSelf <= 0) || (prevSelfAmt > 0 && nextSelfAmt <= 0)) {
                const keptSelf = nextSelf > 0 ? nextSelf : prevSelf;
                const keptSelfAmt = nextSelfAmt > 0 ? nextSelfAmt : prevSelfAmt;
                return {
                  ...json.data,
                  self_pv: keptSelf,
                  self_purchased: keptSelf > 0 || keptSelfAmt > 0,
                  self_repurchase_amt: keptSelfAmt,
                  totals: { ...(json.data.totals || {}), selfPv: keptSelf, selfRepurchaseAmt: keptSelfAmt }
                };
              }
            }
            return json.data;
          });
          if (!isPast && json.data?.crawl?.running) setSyncing(true);
          if (isWarming) {
            const pollWarmOverview = (attempt) => {
              if (attempt > 4) return;
              setTimeout(async () => {
                if (sid !== sessionRef.current) return;
                try {
                  const nextJson = await fetchOverviewForMonth(id, mKey, isPast, { forceRefresh: false });
                  if (sid !== sessionRef.current) return;
                  if (nextJson?.success && nextJson.data) {
                    const stillWarming = Boolean(nextJson.warming || nextJson.data?.warming);
                    if (!stillWarming) {
                      overviewCacheRef.current.set(cacheKey, { at: Date.now(), data: nextJson.data });
                      try { localStorage.setItem('rcm_ov_snap_' + cacheKey, JSON.stringify({ at: Date.now(), data: nextJson.data })); } catch (e) {}
                      setOverview(nextJson.data);
                      if (!isPast) setSyncing(Boolean(nextJson.data?.crawl?.running));
                      setLoadError('');
                      return;
                    }
                    setOverview((prev) => (
                      prev && Number(prev.total_pv ?? prev.totals?.totalPv ?? 0) > 0
                        ? prev
                        : nextJson.data
                    ));
                  }
                } catch {}
                pollWarmOverview(attempt + 1);
              }, attempt === 1 ? 2200 : 3000);
            };
            pollWarmOverview(1);
          }
          return json.data;
        }
        setOverview(null);
        return null;
      } catch (e) {
        if (sid === sessionRef.current) {
          if (e.status === 401) {
            setOverview(null);
            handleSessionExpired();
          } else if (e.status === 504 || e.status === 502 || e.status === 503 || !e.status) {
            const stale = overviewCacheRef.current.get(cacheKey);
            if (stale?.data) setOverview(stale.data);
            setTimeout(() => {
              if (sid === sessionRef.current) {
                fetchOverviewForMonth(id, mKey, isPast, { forceRefresh: false })
                  .then((retryJson) => {
                    if (sid === sessionRef.current && retryJson?.success && retryJson.data) {
                      overviewCacheRef.current.set(cacheKey, { at: Date.now(), data: retryJson.data });
                      setOverview(retryJson.data);
                      setLoadError('');
                    }
                  })
                  .catch(() => {});
              }
            }, 2200);
          } else if (e.status !== 429) {
            setLoadError('Could not load your latest data. Pull down to try again.');
          }
        }
        return null;
      } finally {
        if (overviewInflightRef.current.get(cacheKey) === reqPromise) {
          overviewInflightRef.current.delete(cacheKey);
        }
      }
    })();

    overviewInflightRef.current.set(cacheKey, reqPromise);
    return reqPromise;
  }, [handleSessionExpired]);

  const loadPurchasers = useCallback(async (id, mKey, sid, { force = false } = {}) => {
    if (!id || !mKey) return null;
    const stateKey = `${id}:${mKey}`;
    const inflightKey = `${id}:${mKey}:${sid}`;
    if (!force && loadedPurchasersKeyRef.current === stateKey) {
      return purchasersPayloadRef.current;
    }
    if (
      force &&
      lastPurchasersForceAtRef.current.key === stateKey &&
      Date.now() - lastPurchasersForceAtRef.current.at < 1200 &&
      purchasersInflightRef.current.has(inflightKey)
    ) {
      return purchasersInflightRef.current.get(inflightKey);
    }
    if (force) {
      lastPurchasersForceAtRef.current = { key: stateKey, at: Date.now() };
    }
    if (!force && purchasersInflightRef.current.has(inflightKey)) {
      return purchasersInflightRef.current.get(inflightKey);
    }

    const rid = ++purchasersReqRef.current;

    const reqPromise = (async () => {
      try {
        const json = await fetchActivePurchasersForMonth(id, mKey, { forceRefresh: force });
        if (sid !== sessionRef.current || rid !== purchasersReqRef.current) return null;
        if (json?.success) {
          const cleanData = (Array.isArray(json.data) ? json.data : []).filter((p) => !isTerminatedItem(p));
          const cleanByLeg = {};
          if (json.byLeg && typeof json.byLeg === 'object') {
            Object.keys(json.byLeg).forEach((k) => {
              cleanByLeg[k] = (Array.isArray(json.byLeg[k]) ? json.byLeg[k] : []).filter((p) => !isTerminatedItem(p));
            });
          }
          const serverTotal = Math.max(Number(json.totalActivePurchasers ?? 0), cleanData.length);
          const nextPayload = {
            rootLegs: Array.isArray(json.rootLegs) ? json.rootLegs : [],
            byLeg: cleanByLeg,
            data: cleanData,
            totalActivePurchasers: serverTotal,
            newPurchasersCount: Number(json.newPurchasersCount ?? 0),
            repeatPurchasersCount: Number(json.repeatPurchasersCount ?? 0),
            availableMonthKeys: Array.isArray(json.availableMonthKeys) ? json.availableMonthKeys : [],
            selfPurchased: Boolean(json.selfPurchased),
            selfPurchaser: json.selfPurchaser && !isTerminatedItem(json.selfPurchaser) ? json.selfPurchaser : null,
            hasSnapshotData: json.hasSnapshotData !== false
          };
          loadedPurchasersKeyRef.current = stateKey;
          setPurchasersPayload(nextPayload);
          return nextPayload;
        }
        loadedPurchasersKeyRef.current = stateKey;
        setPurchasersPayload({ ...EMPTY_PURCHASERS_PAYLOAD, hasSnapshotData: json?.hasSnapshotData !== false });
        return null;
      } catch (e) {
        if (sid === sessionRef.current && rid === purchasersReqRef.current) {
          loadedPurchasersKeyRef.current = '';
          if (e.status === 401) handleSessionExpired();
        }
        return null;
      } finally {
        if (purchasersInflightRef.current.get(inflightKey) === reqPromise) {
          purchasersInflightRef.current.delete(inflightKey);
        }
      }
    })();

    purchasersInflightRef.current.set(inflightKey, reqPromise);
    return reqPromise;
  }, [handleSessionExpired]);

  const openLegInReports = useCallback((initialLeg = 'all') => {
    const cleanLeg = String(initialLeg || 'all').replace(/^leg\s*/i, '').trim() || 'all';
    setSelectedLeg(cleanLeg.toLowerCase() === 'all' ? 'all' : cleanLeg.toUpperCase());
    setActiveTab('assistant');
  }, []);

  const verifyLiveOnVisit = useCallback(async (id, sid) => {
    try {
      const lc = await callLiveCheck(id);
      if (sid !== sessionRef.current) return { waitForSync: false };
      if (lc?.sessionExpired) {
        handleSessionExpired();
        return { waitForSync: false, sessionExpired: true };
      }
      if (lc?.pvChanged || lc?.deltaTriggered) {
        setSyncing(true);
        return { waitForSync: true };
      }
      return { waitForSync: false };
    } catch (e) {
      if (sid === sessionRef.current && e.status === 401) {
        handleSessionExpired();
        return { waitForSync: false, sessionExpired: true };
      }
      return { waitForSync: false };
    }
  }, [handleSessionExpired]);

  const loadAll = useCallback(async (id, { skipLiveCheck = false } = {}) => {
    if (!id) return;
    if (loadAllInflightRef.current) return loadAllInflightRef.current;

    const sid = sessionRef.current;
    const mKey = monthKeyRef.current;
    const isPast = isPastMonthRef.current;

    const runPromise = (async () => {
      setLoadError('');
      const hasVisibleOv = Boolean(overviewCacheRef.current.size > 0 || readOverviewSnap(id, mKey, isPast));
      if (!hasVisibleOv) setBooting(true);
      loadedPurchasersKeyRef.current = '';
      if (skipLiveCheck) overviewCacheRef.current.clear();

      try {
        if (!skipLiveCheck && !isPast) {
          verifyLiveOnVisit(id, sid)
            .then((liveRes) => {
              if (sid === sessionRef.current && liveRes?.sessionExpired) setBooting(false);
            })
            .catch(() => {});
        }
        await loadOverview(id, mKey, isPast, sid, { force: Boolean(skipLiveCheck) });
        if (sid !== sessionRef.current) return;

        if (sid === sessionRef.current) setBooting(false);
        loadPurchasers(id, mKey, sid, { force: false }).catch(() => {});
      } finally {
        if (loadAllInflightRef.current === runPromise) {
          loadAllInflightRef.current = null;
        }
        if (sid === sessionRef.current) setBooting(false);
      }
    })();

    loadAllInflightRef.current = runPromise;
    return runPromise;
  }, [loadOverview, loadPurchasers, verifyLiveOnVisit]);

  useEffect(() => {
    if (initialId) loadAll(initialId); else setShowSyncModal(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (firstMonthEffectRef.current) { firstMonthEffectRef.current = false; return; }
    const id = activeIdRef.current;
    if (!id) return;
    const sid = sessionRef.current;
    loadOverview(id, monthKey, isViewingPastMonth, sid);
    loadPurchasers(id, monthKey, sid, { force: false });
  }, [monthKey, isViewingPastMonth, loadOverview, loadPurchasers]);

  const handleSyncComplete = useCallback(() => {
    const now = Date.now();
    if (now - lastCompleteRef.current < SYNC_COMPLETE_COOLDOWN_MS) return;
    lastCompleteRef.current = now;
    setSyncing(false);
    setTreeRefreshToken((t) => t + 1);
    if (activeIdRef.current) loadAll(activeIdRef.current, { skipLiveCheck: true });
  }, [loadAll]);

  useEffect(() => {
    const socket = getActiveSocket();
    if (!socket || !activeBuyerId) return undefined;
    const onNewJoining = (evt) => {
      if (!evt || String(evt.rootBuyerId) !== String(activeBuyerId)) return;
      setNoticeType('ok');
      setNotice(`New joining detected: ${evt.name || `ID ${evt.buyer_id}`} (ID ${evt.buyer_id})`);
      overviewCacheRef.current.clear();
      loadedPurchasersKeyRef.current = '';
      setTreeRefreshToken((t) => t + 1);
      loadPurchasers(activeBuyerId, monthKeyRef.current, sessionRef.current, { force: true });
    };
    socket.on('tree:new-joining', onNewJoining);
    return () => {
      if (socket.off) socket.off('tree:new-joining', onNewJoining);
    };
  }, [activeBuyerId, loadPurchasers]);

  useEffect(() => {
    if (!drawerOpen) return undefined;
    const onKey = (e) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  useEffect(() => {
    if (!notice) return undefined;
    const t = setTimeout(() => setNotice(''), 4500);
    return () => clearTimeout(t);
  }, [notice]);

  useEffect(() => {
    if (!showSyncModal) return undefined;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, [showSyncModal]);

  useEffect(() => {
    if (!activeBuyerId || visitedRef.current[activeTab]) { setGate(false); return undefined; }
    setGate(true);
    const t = setTimeout(() => { visitedRef.current[activeTab] = true; setGate(false); }, MIN_LOADER_MS);
    return () => clearTimeout(t);
  }, [activeTab, activeBuyerId]);

  useEffect(() => {
    if (!activeBuyerId || isViewingPastMonth) return undefined;
    let cancelled = false;
    let inflight = false;
    let tickCount = 0;

    let timer = null;
    let wasRunning = false;
    let failCount = 0;

    const scheduleNext = (delayMs) => {
      if (cancelled) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(pollLiveProgress, delayMs);
    };

    const pollLiveProgress = async () => {
      if (cancelled || inflight) return;
      if (typeof document !== 'undefined' && document.hidden) {
        scheduleNext(20000);
        return;
      }
      inflight = true;
      tickCount += 1;
      let isRunning = false;
      let nextDelay = 45000;
      try {
        const stJson = await fetchLifelinesJson(`/lifelines/status/${encodeURIComponent(activeBuyerId)}`);
        if (cancelled) return;
        failCount = 0;
        const crawl = stJson?.data?.crawl || null;
        isRunning = Boolean(crawl?.running);
        setSyncing(isRunning);

        if (crawl) {
          setOverview((prev) => (prev ? { ...prev, crawl } : prev));
        }

        const justFinished = wasRunning && !isRunning;
        wasRunning = isRunning;

        if ((isRunning && tickCount > 1 && tickCount % 5 === 0) || justFinished) {
          const ovJson = await fetchLifelinesJson(
            `/lifelines/overview/${encodeURIComponent(activeBuyerId)}?monthKey=${encodeURIComponent(toCleanMonthKey(monthKey))}`
          );
          if (!cancelled && ovJson?.success && ovJson.data) {
            const isWarm = Boolean(ovJson.warming || ovJson.data?.warming);
            const nextPv = Number(ovJson.data.total_pv ?? ovJson.data.totals?.totalPv ?? 0);
            const nextLegs = Array.isArray(ovJson.data.legs) ? ovJson.data.legs.length : (Array.isArray(ovJson.data.directLegs) ? ovJson.data.directLegs.length : 0);
            if (!isWarm && nextPv > 0 && nextLegs > 0) {
              const merged = crawl ? { ...ovJson.data, crawl } : ovJson.data;
              overviewCacheRef.current.set(`${activeBuyerId}:${monthKey}:0`, { at: Date.now(), data: merged });
              store.set('rcm_ov_snap_' + activeBuyerId + ':' + monthKey + ':0', JSON.stringify({ at: Date.now(), data: merged }));
              setOverview(merged);
              setTreeRefreshToken((t) => t + 1);
            }
          }
          loadPurchasers(activeBuyerId, monthKey, sessionRef.current, { force: justFinished }).catch(() => {});
        }

        if (justFinished) {
          handleSyncComplete();
        }
        nextDelay = isRunning ? 12000 : 45000;
      } catch {
        failCount = Math.min(failCount + 1, 3);
        nextDelay = Math.min(45000 + failCount * 15000, 90000);
      } finally {
        inflight = false;
        scheduleNext(nextDelay);
      }
    };

    const onWake = () => {
      if (typeof document !== 'undefined' && !document.hidden && !cancelled) {
        scheduleNext(600);
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onWake);
    }

    scheduleNext(3500);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onWake);
      }
    };
  }, [activeBuyerId, isViewingPastMonth, monthKey, handleSyncComplete, loadPurchasers]);

  const doRefresh = useCallback(async () => {
    if (!activeIdRef.current || refreshingRef.current) return;
    const now = Date.now();
    if (now - lastRefreshAtRef.current < REFRESH_COOLDOWN_MS) return;
    lastRefreshAtRef.current = now;
    setRefreshing(true);
    try {
      setTreeRefreshToken((t) => t + 1);
      await loadAll(activeIdRef.current);
    } finally {
      setTimeout(() => setRefreshing(false), 500);
    }
  }, [loadAll]);
  useEffect(() => { refreshFnRef.current = doRefresh; }, [doRefresh]);

  useEffect(() => {
    const p = pullRef.current;
    const onStart = (e) => {
      const blocked = window.scrollY > 0 || document.body.style.overflow === 'hidden' || e.target.closest?.('.ll-ov,.ll-tw,.ll-tree,.tdt');
      p.active = !blocked;
      if (p.active) {
        p.x = e.touches[0].clientX;
        p.y = e.touches[0].clientY;
      }
    };
    const onMove = (e) => {
      if (!p.active) return;
      const dx = Math.abs(e.touches[0].clientX - p.x);
      const dy = e.touches[0].clientY - p.y;
      if (dx > Math.abs(dy)) {
        if (p.val) { p.val = 0; setPull(0); }
        return;
      }
      if (dy > 0 && window.scrollY <= 0) { p.val = Math.min(110, dy * 0.5); setPull(p.val); }
      else if (p.val) { p.val = 0; setPull(0); }
    };
    const onEnd = () => {
      if (!p.active) return;
      p.active = false;
      const trigger = p.val >= PULL_TRIGGER;
      p.val = 0; setPull(0);
      if (trigger) refreshFnRef.current?.();
    };
    window.addEventListener('touchstart', onStart, { passive: true });
    window.addEventListener('touchmove', onMove, { passive: true });
    window.addEventListener('touchend', onEnd, { passive: true });
    window.addEventListener('touchcancel', onEnd, { passive: true });
    return () => {
      window.removeEventListener('touchstart', onStart);
      window.removeEventListener('touchmove', onMove);
      window.removeEventListener('touchend', onEnd);
      window.removeEventListener('touchcancel', onEnd);
    };
  }, []);

  const handleSyncConnect = async () => {
    if (isConnecting) return;
    const id = loginId.trim();
    if (!/^\d{6,10}$/.test(id)) { setFormError('Enter a valid Buyer ID (digits only).'); return; }
    if (!password) { setFormError('Enter your password.'); return; }
    setIsConnecting(true);
    setFormError('');
    try {
      const json = await syncLifelines(id, password);
      const token = json?.lifelinesToken || json?.token;
      if (!json?.success || !token) throw new Error(json?.message || 'Connection failed.');
      if (typeof lifelinesApi.setLifelinesToken === 'function') lifelinesApi.setLifelinesToken(token);
      store.set('lifelines_token', token);
      store.set('rcm_lifelines_token', token);

      if (json?.pendingBuild || json?.status === 'PENDING_BUILD') {
        store.set(ACTIVE_ID_KEY, id);
        store.set('rcm_buyer_id', id);
        setActiveBuyerId(id);
        activeIdRef.current = id;
        setPassword('');
        setModalSubtitle('');
        setShowSyncModal(false);
        setBooting(false);
        setSetupPendingInfo({
          buyerId: id,
          status: 'PENDING_BUILD',
          message: json?.message || 'Your Lifeline setup is in progress and will be ready within 24 hours. We will notify you via email once completed.'
        });
        return;
      }

      if (id !== activeIdRef.current) {
        resetSessionState();
      } else {
        sessionRef.current += 1;
        loadAllInflightRef.current = null;
        overviewInflightRef.current.clear();
        purchasersInflightRef.current.clear();
      }
      store.set(ACTIVE_ID_KEY, id);
      store.set('rcm_buyer_id', id);
      setActiveBuyerId(id);
      activeIdRef.current = id;
      setSelectedYear(currentYearStr);
      setSelectedMonth(currentMonthStr);
      setPassword('');
      setModalSubtitle('');
      setShowSyncModal(false);
      setSyncing(true);
      setBooting(true);

      if (json?.macroData) {
        setOverview((prev) => ({
          ...(prev || {}),
          buyer_id: Number(id),
          name: json.macroData.name || prev?.name,
          total_pv: json.macroData.total_pv ?? prev?.total_pv ?? 0,
          self_pv: Number(json.macroData.self_pv ?? 0) > 0 ? Number(json.macroData.self_pv) : (prev?.self_pv ?? 0),
          self_repurchase_amt: Number(json.macroData.self_repurchase_amt ?? 0) > 0 ? Number(json.macroData.self_repurchase_amt) : (prev?.self_repurchase_amt ?? prev?.totals?.selfRepurchaseAmt ?? 0),
          self_purchased: Number(json.macroData.self_pv ?? 0) > 0 || Number(json.macroData.self_repurchase_amt ?? 0) > 0 || Boolean(prev?.self_purchased),
          total_team: Number(json.macroData.total_team ?? 0) > 0 ? Number(json.macroData.total_team) : (prev?.total_team ?? prev?.totals?.totalMembers ?? 0),
          active_purchasers: Number(json.macroData.active_purchasers ?? 0) > 0 ? Number(json.macroData.active_purchasers) : (prev?.active_purchasers ?? prev?.totals?.activePurchasers ?? 0),
          inactive_members: Number(json.macroData.inactive_members ?? 0) > 0 ? Number(json.macroData.inactive_members) : (prev?.inactive_members ?? prev?.totals?.inactive ?? 0),
          terminated_members: Number(json.macroData.terminated_members ?? 0) > 0 ? Number(json.macroData.terminated_members) : (prev?.terminated_members ?? prev?.totals?.terminated ?? 0),
          directLegs: (Array.isArray(json.macroData.directLegs) && json.macroData.directLegs.length > 0)
            ? json.macroData.directLegs
            : (prev?.directLegs || prev?.legs || []),
          legs: (Array.isArray(json.macroData.directLegs) && json.macroData.directLegs.length > 0)
            ? json.macroData.directLegs
            : (prev?.legs || prev?.directLegs || []),
          synced: true,
          identity: {
            ...(prev?.identity || {}),
            ...(json.identity || {}),
            buyer_id: Number(id),
            name: json.macroData.name || prev?.identity?.name
          }
        }));
      }

      await loadAll(id, { skipLiveCheck: true });
    } catch (e) {
      setFormError(e.message || 'Unable to reach the server. Please try again.');
    } finally {
      setIsConnecting(false);
    }
  };

  const handleDisconnect = async () => {
    const currentId = activeIdRef.current || activeBuyerId || '';
    try { await logoutLifelines(currentId ? { buyerId: currentId } : {}); } catch (e) {}
    ['rcm_active_buyer_id', 'rcm_buyer_id', 'lifelines_token', 'rcm_lifelines_token'].forEach((k) => {
      store.del(k);
      try { sessionStorage.removeItem(k); } catch {}
    });
    try {
      const snapKeys = [];
      for (let i = 0; i < localStorage.length; i += 1) {
        const k = localStorage.key(i);
        if (k && (k.startsWith('rcm_ov_snap_') || k.startsWith('lifelines_'))) snapKeys.push(k);
      }
      snapKeys.forEach((k) => localStorage.removeItem(k));
    } catch {}
    activeIdRef.current = '';
    resetSessionState();
    setLoginId(''); setPassword(''); setFormError(''); setModalSubtitle('');
    setActiveTab('overview');
    setShowSyncModal(true);
  };

  const openUpdateLiveData = useCallback(() => {
    setLoginId(activeIdRef.current);
    setFormError('');
    setModalSubtitle('');
    setShowSyncModal(true);
  }, []);

  const openMemberDetails = useCallback(async (node) => {
    const memberId = nid(node);
    if (!memberId || !activeIdRef.current) return;
    const inflightKey = `${memberId}:${monthKeyRef.current}`;
    if (profileInflightRef.current.has(inflightKey)) return;
    profileInflightRef.current.add(inflightKey);
    const sid = sessionRef.current;
    try {
      const json = await fetchMemberProfileForMonth(
        activeIdRef.current,
        memberId,
        monthKeyRef.current,
        isPastMonthRef.current
      );
      if (sid !== sessionRef.current) return;
      if (json?.success) {
        setJoiningLegTab('all');
        setHistoryMonthFilter('all');
        setSelectedMember({ ...node, ...(json.data || {}) });
        setDrawerOpen(true);
      }
    } catch (e) {
      if (e.status !== 401) {
        setNoticeType('error');
        setNotice(e.message || 'Could not open member profile.');
      }
    } finally {
      profileInflightRef.current.delete(inflightKey);
    }
  }, []);

  const resetToLiveMonth = useCallback(() => {
    setSelectedYear(currentYearStr);
    setSelectedMonth(currentMonthStr);
  }, [currentYearStr, currentMonthStr]);

  const ovData = overview || {};
  const totalNetworkPv = ovData.total_pv ?? ovData.totals?.totalPv ?? 0;
  const selfPurchasePv = ovData.self_pv ?? ovData.totals?.selfPv ?? 0;
  const totalTeamRepurchaseAmt = ovData.total_repurchase_amt ?? ovData.totals?.totalRepurchaseAmt ?? 0;
  const selfRepurchaseAmt = ovData.self_repurchase_amt ?? ovData.totals?.selfRepurchaseAmt ?? ovData.repurchase_amt ?? 0;
  const overviewActiveCount = Number(ovData.active_purchasers ?? ovData.totals?.activePurchasers ?? ovData.totals?.active ?? 0);
  const payloadActiveCount = Number(purchasersPayload.totalActivePurchasers ?? 0);
  const activeCount = payloadActiveCount > 0 ? payloadActiveCount : overviewActiveCount;
  const inactiveCount = Number(ovData.inactive_members ?? ovData.totals?.inactive ?? ovData.totals?.zeroPv ?? 0);
  const terminatedCount = Number(ovData.terminated_members ?? ovData.totals?.terminated ?? 0);
  const totalTeamCount = ovData.total_team ?? ovData.totals?.totalMembers ?? 0;
  const directLegs = useMemo(() => ovData.directLegs || ovData.legs || [], [ovData.directLegs, ovData.legs]);
  const rootIdentity = ovData.identity || {};
  const photoUrl = rootIdentity.photo_url || null;
  const crawlRunning = Boolean(!isViewingPastMonth && (syncing || ovData.crawl?.running));
  const showLoader = Boolean(activeBuyerId) && (gate || booting);
  const activePct = Math.round((activeCount / Math.max(1, activeCount + inactiveCount + terminatedCount)) * 100);

  const rootInfo = useMemo(() => ({
    name: rootIdentity.name || `Leader #${activeBuyerId}`,
    photo_url: photoUrl,
    max_pin: rootIdentity.max_pin || rootIdentity.highest_pin,
    curr_pin: rootIdentity.curr_pin,
    self_pv: selfPurchasePv,
    children_count: directLegs.length
  }), [activeBuyerId, rootIdentity.name, rootIdentity.max_pin, rootIdentity.highest_pin, rootIdentity.curr_pin, photoUrl, selfPurchasePv, directLegs.length]);

  const activePurchasersByLeg = useMemo(() => {
    if (Array.isArray(ovData.active_purchasers_by_leg) && ovData.active_purchasers_by_leg.length > 0) {
      return ovData.active_purchasers_by_leg;
    }
    return directLegs.map((l, i) => ({
      leg: l.leg || String.fromCharCode(65 + i),
      leg_type: `Leg ${l.leg || String.fromCharCode(65 + i)}`,
      head_id: l.head_id || l.buyer_id,
      head_name: l.head_name || l.name,
      active_purchasers: Number(l.active_purchasers ?? l.active_members ?? 0),
      pv: l.total_leg_subtree_pv ?? l.pv ?? 0
    }));
  }, [ovData.active_purchasers_by_leg, directLegs]);

  const memberPhone = toWhatsappNumber(selectedMember?.mobile || selectedMember?.mobile_no);
  const memberJoinings = useMemo(
    () =>
      selectedMember?.this_month_joinings || {
        total: 0,
        legA: { count: 0, joinings: [] },
        legB: { count: 0, joinings: [] },
        byLeg: {},
        allJoinings: []
      },
    [selectedMember]
  );

  const memberLegsBreakdown = useMemo(() => {
    if (!selectedMember) return [];
    if (Array.isArray(selectedMember.legs) && selectedMember.legs.length > 0) {
      return selectedMember.legs;
    }
    const items = [];
    if (selectedMember.legA) items.push(selectedMember.legA);
    if (selectedMember.legB) items.push(selectedMember.legB);
    return items;
  }, [selectedMember]);

  const memberHistoryMonths = useMemo(() => {
    const list = [];
    const now = new Date();
    for (let i = 0; i < 6; i += 1) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
      const label = d.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });
      list.push({ key, label });
    }
    return list;
  }, []);

  const memberInfoCards = useMemo(() => {
    if (!selectedMember) return [];
    const sponsorVal = formatPersonLabel(selectedMember.sponsor_name, selectedMember.sponsor_id);
    const proposerVal = formatPersonLabel(selectedMember.proposer_name, selectedMember.proposer_id);
    const joinVal = formatJoinDate(selectedMember.join_date);
    const locationVal = [selectedMember.district, selectedMember.state].filter(Boolean).join(', ');
    const maxPinVal = selectedMember.max_pin || (selectedMember.highest_pin && selectedMember.highest_pin !== 'ASSOCIATE BUYER' ? selectedMember.highest_pin : '');
    const grpPvVal = selectedMember.total_group_pv ?? selectedMember.total_pv ?? 0;

    const cards = [
      { k: 'Self PV', v: `${formatNumber(selectedMember.self_pv)} PV` },
      { k: 'Group PV', v: `${formatNumber(grpPvVal)} PV` },
      { k: 'Self Purchase', v: `₹ ${formatNumber(selectedMember.repurchase_amt)}` },
      { k: 'Direct Referrals', v: formatNumber(selectedMember.children_count ?? selectedMember.direct_referrals ?? 0) }
    ];
    if (sponsorVal) cards.push({ k: 'Sponsor', v: sponsorVal, full: true });
    if (proposerVal) cards.push({ k: 'Proposer', v: proposerVal, full: true });
    if (selectedMember.curr_pin) cards.push({ k: 'Current Pin', v: selectedMember.curr_pin });
    if (maxPinVal) cards.push({ k: 'Highest Pin', v: maxPinVal });
    if (joinVal) cards.push({ k: 'Join Date', v: joinVal });
    if (locationVal) cards.push({ k: 'District / State', v: locationVal });
    return cards;
  }, [selectedMember]);

  const legTabs = useMemo(() => {
    const list = [{ id: 'all', label: `All (${formatNumber(memberJoinings.total || 0)})` }];
    const entries = Object.values(memberJoinings.byLeg || {});
    if (entries.length > 0) {
      entries.forEach((entry) => {
        const code = entry.leg_code || String(entry.leg_type || '').replace(/^leg\s*/i, '').trim();
        if (!code) return;
        list.push({
          id: code,
          label: `${entry.leg_type || `Leg ${code}`} (${formatNumber(entry.new_joinings_count || 0)})`
        });
      });
    } else {
      list.push({ id: 'A', label: `Leg A (${formatNumber(memberJoinings.legA?.count || 0)})` });
      list.push({ id: 'B', label: `Leg B (${formatNumber(memberJoinings.legB?.count || 0)})` });
    }
    return list;
  }, [memberJoinings]);

  const displayedJoinings = useMemo(() => {
    let baseList = memberJoinings.allJoinings || [];
    if (joiningLegTab === 'A' && memberJoinings.legA?.joinings) baseList = memberJoinings.legA.joinings;
    else if (joiningLegTab === 'B' && memberJoinings.legB?.joinings) baseList = memberJoinings.legB.joinings;
    else if (joiningLegTab !== 'all') {
      const byLegEntry = memberJoinings.byLeg?.[joiningLegTab];
      baseList = byLegEntry?.joinings || baseList.filter(
        (j) => String(j.leg_code || j.leg_type || '').toUpperCase().includes(String(joiningLegTab).toUpperCase())
      );
    }
    if (historyMonthFilter !== 'all') {
      baseList = baseList.filter((j) => {
        const dt = parseDateLooseClient(j.join_date);
        if (!dt) return false;
        const k = `${dt.getFullYear()}${String(dt.getMonth() + 1).padStart(2, '0')}`;
        return k === historyMonthFilter;
      });
    }
    return baseList;
  }, [joiningLegTab, historyMonthFilter, memberJoinings]);

  const years = useMemo(() => Array.from({ length: 5 }, (_, i) => String(new Date().getFullYear() - i)), []);

  const handleMonthChange = useCallback((nextKey) => {
    const clean = String(nextKey || '').replace(/\D/g, '');
    if (/^\d{6}$/.test(clean)) {
      setSelectedYear(clean.slice(0, 4));
      setSelectedMonth(clean.slice(4, 6));
    }
  }, []);

  return (
    <div className="ll">
      {(pull > 6 || refreshing) && (
        <div className="ll-ptr" style={{ transform: `translate(-50%, ${refreshing ? 18 : pull - 30}px)`, opacity: refreshing ? 1 : Math.min(1, pull / PULL_TRIGGER) }}>
          <RefreshCw size={18} className={refreshing ? 'spin' : ''} style={refreshing ? undefined : { transform: `rotate(${pull * 4}deg)` }} />
        </div>
      )}

      <div className="ll-wrap">
        {(loadError || notice) && (
          <div className={`ll-toast${notice && noticeType === 'ok' && !loadError ? ' ok' : ''}`}>
            <span>{notice || loadError}</span>
            <button type="button" aria-label="Dismiss" onClick={() => { setNotice(''); setLoadError(''); }} style={{ background: 'transparent', border: 0, color: 'inherit', cursor: 'pointer' }}><X size={16} /></button>
          </div>
        )}

        {activeTab !== 'tree' && <BrandBar live={crawlRunning} />}

        {activeTab === 'overview' && (
          <OverviewHero
            Avatar={Avatar}
            booting={booting}
            buyerId={activeBuyerId}
            identity={rootIdentity}
            photoUrl={photoUrl}
            crawlRunning={crawlRunning}
            pv={Number(totalNetworkPv) || 0}
            amt={Number(totalTeamRepurchaseAmt) || 0}
            monthLabel={formatMonthKeyLabel(monthKey)}
            isPastMonth={isViewingPastMonth}
            monthPicker={
              <MonthYearPicker
                selectedYear={selectedYear}
                setSelectedYear={setSelectedYear}
                selectedMonth={selectedMonth}
                setSelectedMonth={setSelectedMonth}
                years={years}
                compact
              />
            }
            updateDisabled={!activeBuyerId || isConnecting}
            onUpdate={openUpdateLiveData}
            onLogout={handleDisconnect}
            formatNumber={formatNumber}
            formatCompactIndian={formatCompactIndian}
            formatKyc={formatKyc}
            formatJoinDate={formatJoinDate}
          />
        )}

        <nav className="ll-card ll-tabs" role="tablist">
          {[
            { key: 'overview', label: 'Overview', icon: <Activity size={16} /> },
            { key: 'tree', label: 'Your Group', icon: <TreePine size={16} /> },
            { key: 'builders', label: 'Active Builders', icon: <Award size={16} /> },
            { key: 'assistant', label: 'Reports', icon: <Sparkles size={16} /> }
          ].map((tab) => (
            <button key={tab.key} type="button" role="tab" aria-selected={activeTab === tab.key}
              className={`ll-tab${activeTab === tab.key ? ' on' : ''}`}
              onClick={() => {
                if (activeTab === tab.key) return;
                setActiveTab(tab.key);
              }}>
              {tab.icon}<span>{tab.label}</span>
            </button>
          ))}
        </nav>

        {isViewingPastMonth && activeTab !== 'tree' && (
          <div className="ll-histbar">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <Calendar size={15} />
              Viewing Closed Month History: {formatMonthKeyLabel(monthKey)}
            </span>
            <button type="button" className="ll-btn p" style={{ height: 32, padding: '0 12px', fontSize: 12 }} onClick={resetToLiveMonth}>
              Back to Live ({formatMonthKeyLabel(currentMonthKey)})
            </button>
          </div>
        )}

        {showLoader && activeTab !== 'tree' && (
          <LiveLoader note={booting ? 'Fetching your latest live data' : 'Preparing this section'} />
        )}

        {activeTab === 'overview' && !showLoader && (
          <OverviewBody
            hasData={Boolean(overview) && overview.synced !== false}
            activeBuyerId={activeBuyerId}
            monthKey={monthKey}
            isPastMonth={isViewingPastMonth}
            crawlRunning={crawlRunning}
            directLegs={directLegs}
            activePurchasersByLeg={activePurchasersByLeg}
            selfPurchasePv={selfPurchasePv}
            selfRepurchaseAmt={selfRepurchaseAmt}
            selfPurchased={Boolean(ovData.self_purchased)}
            activeCount={activeCount}
            inactiveCount={inactiveCount}
            terminatedCount={terminatedCount}
            totalTeamCount={totalTeamCount}
            activePct={activePct}
            onOpenPurchasers={openLegInReports}
            onOpenTree={() => setActiveTab('tree')}
            Avatar={Avatar}
            HealthBar={HealthBar}
            colors={COLORS}
            formatNumber={formatNumber}
            formatCompactIndian={formatCompactIndian}
            formatMonthKeyLabel={formatMonthKeyLabel}
          />
        )}

        {activeTab === 'builders' && !showLoader && (
          <ActiveBuildersTab
            buyerId={activeBuyerId}
            monthKey={monthKey}
            isViewingPastMonth={isViewingPastMonth}
            directLegs={directLegs}
            crawlRunning={crawlRunning}
            apiRoot={apiRoot}
            getToken={getLifelinesToken}
            formatNumber={formatNumber}
            formatCompactIndian={formatCompactIndian}
            formatMonthKeyLabel={formatMonthKeyLabel}
            Avatar={Avatar}
            MonthYearPicker={MonthYearPicker}
            selectedYear={selectedYear}
            setSelectedYear={setSelectedYear}
            selectedMonth={selectedMonth}
            setSelectedMonth={setSelectedMonth}
            years={years}
            colors={COLORS}
            onOpenProfile={openMemberDetails}
            onSessionExpired={handleSessionExpired}
          />
        )}

        {activeTab === 'assistant' && !showLoader && (
          <ReportsTab
            buyerId={activeBuyerId}
            monthKey={monthKey}
            selectedLeg={selectedLeg}
            onSelectLeg={setSelectedLeg}
            setSelectedYear={setSelectedYear}
            setSelectedMonth={setSelectedMonth}
            directLegs={directLegs}
            totalNetworkPv={totalNetworkPv}
            totalTeamRepurchaseAmt={totalTeamRepurchaseAmt}
            activeCount={activeCount}
            inactiveCount={inactiveCount}
            terminatedCount={terminatedCount}
            availableMonthKeys={purchasersPayload.availableMonthKeys || ovData.availableMonthKeys || []}
            newPurchasersCount={purchasersPayload.newPurchasersCount || 0}
            repeatPurchasersCount={purchasersPayload.repeatPurchasersCount || 0}
            crawlRunning={crawlRunning}
            socket={getActiveSocket()}
            apiRoot={apiRoot}
            getToken={getLifelinesToken}
            formatNumber={formatNumber}
            formatCompactIndian={formatCompactIndian}
            formatMonthKeyLabel={formatMonthKeyLabel}
            colors={COLORS}
            onOpenMember={openMemberDetails}
            onSessionExpired={handleSessionExpired}
          />
        )}

        {activeTab === 'tree' && activeBuyerId && (
          <TeamTree
            buyerId={String(activeBuyerId)}
            rootInfo={rootInfo}
            monthKey={monthKey}
            onMonthChange={handleMonthChange}
            crawlRunning={crawlRunning}
            refreshToken={treeRefreshToken}
            onClose={() => setActiveTab('overview')}
            onProfile={openMemberDetails}
            Avatar={Avatar}
            MonthYearPicker={MonthYearPicker}
          />
        )}
        {activeTab === 'tree' && !activeBuyerId && (
          <div className="ll-card ll-empty">Connect your account to open Your Group.</div>
        )}
      </div>

      {drawerOpen && selectedMember && (
        <div className="ll-ov" onClick={() => setDrawerOpen(false)}>
          <div className="ll-dr" onClick={(e) => e.stopPropagation()}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14 }}>
              <div style={{ fontSize: 17, fontWeight: 800 }}>Member profile & legs</div>
              <button type="button" className="ll-btn ic" aria-label="Close" onClick={() => setDrawerOpen(false)}><X size={18} /></button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', textAlign: 'center', marginBottom: 14 }}>
              <Avatar name={selectedMember.name} id={selectedMember.buyer_id} photoUrl={selectedMember.photo_url}
                color={isTerminatedItem(selectedMember) ? COLORS.red : Number(selectedMember.self_pv) > 0 ? COLORS.green : COLORS.slate} size={68} fontSize={21} />
              <div style={{ fontSize: 18, fontWeight: 800, marginTop: 8 }}>{selectedMember.name}</div>
              <div style={{ fontSize: 12.5, color: COLORS.mu, marginTop: 2 }}>Buyer ID {selectedMember.buyer_id}</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', justifyContent: 'center', marginTop: 8 }}>
                {selectedMember.leg_type && <span className="ll-chip t">{selectedMember.leg_type}</span>}
                <span className={`ll-chip ${isTerminatedItem(selectedMember) ? 'r' : 'g'}`}>
                  {isTerminatedItem(selectedMember) ? 'Terminated' : `KYC ${formatKyc(selectedMember.kyc_status)}`}
                </span>
                {isViewingPastMonth && <span className="ll-chip gold">{formatMonthKeyLabel(monthKey)}</span>}
              </div>
            </div>

            <div className="ll-grid2" style={{ marginBottom: 12 }}>
              {memberInfoCards.map((it) => (
                <div key={it.k} className={`ll-kv${it.full ? ' full' : ''}`}>
                  <div className="k">{it.k}</div>
                  <div className="v">{it.v}</div>
                </div>
              ))}
            </div>

            {memberLegsBreakdown.length > 0 && (
              <div className="ll-jbox" style={{ marginBottom: 12 }}>
                <div style={{ fontSize: 13, fontWeight: 800, marginBottom: 8 }}>Legs Performance</div>
                <div className="ll-blegs">
                  {memberLegsBreakdown.map((lg, idx) => (
                    <div key={lg.head_id || lg.leg || idx} className="ll-bleg">
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                        <span style={{ fontSize: 11.5, fontWeight: 800, color: '#0369A1' }}>{lg.leg_type || `Leg ${lg.leg || String.fromCharCode(65 + idx)}`}</span>
                        <span style={{ fontSize: 11, color: COLORS.mu }}>{formatNumber(lg.members || 0)} members</span>
                      </div>
                      <div style={{ fontSize: 14, fontWeight: 800, marginTop: 3 }}>{formatCompactIndian(lg.pv || 0, { compactFrom: 1e7 })} PV</div>
                      <div style={{ fontSize: 11, color: COLORS.mu, marginTop: 1 }}>
                        {lg.head_name ? `${lg.head_name} • ` : ''}₹ {formatCompactIndian(lg.repurchase_amt || 0, { compactFrom: 1e7 })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="ll-jbox" style={{ marginBottom: 14 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ fontSize: 13.5, fontWeight: 800 }}>New Joinings & History</div>
                <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                  <select
                    aria-label="Joining month filter"
                    className="ll-in"
                    style={{ height: 30, padding: '0 8px', fontSize: 11.5, width: 'auto' }}
                    value={historyMonthFilter}
                    onChange={(e) => setHistoryMonthFilter(e.target.value)}
                  >
                    <option value="all">All Months</option>
                    {memberHistoryMonths.map((mh) => (
                      <option key={mh.key} value={mh.key}>{mh.label}</option>
                    ))}
                  </select>
                  <span className="ll-chip gold">{formatNumber(displayedJoinings.length)} Shown</span>
                </div>
              </div>

              <div style={{ display: 'flex', gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
                {legTabs.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    className={`ll-fchip${joiningLegTab === tab.id ? ' on' : ''}`}
                    style={{ padding: '5px 10px', fontSize: 11.5 }}
                    onClick={() => setJoiningLegTab(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {displayedJoinings.length > 0 ? (
                <div className="ll-jlist">
                  {displayedJoinings.map((j) => {
                    const sponsorText = formatPersonLabel(j.sponsor_name, j.sponsor_id);
                    const proposerText = formatPersonLabel(j.proposer_name, j.proposer_id);
                    const datePrefix = j.join_date_source === 'discovered' ? 'Detected' : 'Joined';
                    return (
                      <button
                        key={j.buyer_id}
                        type="button"
                        className="ll-jitem"
                        onClick={() => openMemberDetails(j)}
                      >
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 800, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {j.name}
                          </div>
                          <div style={{ fontSize: 11, color: COLORS.mu, marginTop: 2 }}>
                            ID {j.buyer_id}{j.join_date ? ` • ${datePrefix} ${formatJoinDate(j.join_date)}` : ''}
                            {j.mobile_no ? ` • ${j.mobile_no}` : ''}
                          </div>
                          <div style={{ fontSize: 10.5, color: COLORS.mu, marginTop: 2 }}>
                            Self: {formatNumber(j.self_pv || 0)} PV • ₹ {formatNumber(j.repurchase_amt || 0)}
                            {sponsorText ? ` • Sponsor: ${sponsorText}` : ''}
                            {proposerText ? ` • Proposer: ${proposerText}` : ''}
                          </div>
                        </div>
                        <span className="ll-chip t" style={{ fontSize: 10.5 }}>{j.leg_type || 'New'}</span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <div style={{ fontSize: 12, color: COLORS.mu, marginTop: 10 }}>
                  No new joinings recorded for the selected leg/month filter.
                </div>
              )}
            </div>

            {memberPhone && (
              <div style={{ display: 'flex', gap: 10 }}>
                <a className="ll-btn" style={{ flex: 1 }} href={`tel:+${memberPhone}`}><Phone size={16} />Call</a>
                <a className="ll-btn p" style={{ flex: 1, background: COLORS.green, borderColor: COLORS.green }} target="_blank" rel="noreferrer"
                  href={`https://wa.me/${memberPhone}?text=${encodeURIComponent(`Hello ${selectedMember.name}, connecting regarding your business updates.`)}`}>
                  <MessageCircle size={16} />WhatsApp
                </a>
              </div>
            )}
          </div>
        </div>
      )}

      <SetupPendingModal info={setupPendingInfo} onClose={() => setSetupPendingInfo(null)} />

      {showSyncModal && (
        <ConnectScreen
          canClose={Boolean(activeBuyerId)}
          onClose={() => setShowSyncModal(false)}
          loginId={loginId} setLoginId={setLoginId}
          password={password} setPassword={setPassword}
          formError={formError} isConnecting={isConnecting} onConnect={handleSyncConnect}
          subtitle={modalSubtitle}
        />
      )}

      {activeBuyerId && <SyncPill buyerId={activeBuyerId} onComplete={handleSyncComplete} />}
    </div>
  );
}

function parseDateLooseClient(val) {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val;
  const s = String(val).trim();
  const m1 = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m1) return new Date(Number(m1[1]), Number(m1[2]) - 1, Number(m1[3]));
  const m2 = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m2) return new Date(Number(m2[3]), Number(m2[2]) - 1, Number(m2[1]));
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}