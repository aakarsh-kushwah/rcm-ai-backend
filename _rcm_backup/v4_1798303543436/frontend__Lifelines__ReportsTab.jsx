/* rcm-patch-v3 */
import React, { useState, useEffect, useRef, useCallback, useMemo, memo, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import {
  Search,
  Sparkles,
  Repeat,
  UserX,
  UserCheck,
  UserPlus,
  ShieldAlert,
  WifiOff,
  Bell,
  BellOff,
  X,
  Calendar,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  Check,
  CheckCheck,
  Trash2,
  ArrowLeft,
  TrendingUp,
  Crown,
  Trophy,
  RefreshCw,
  GitBranch
} from 'lucide-react';
import './ReportsTab.css';

/* ------------------------------------------------------------------ */
/* Constants & pure helpers                                            */
/* ------------------------------------------------------------------ */

const BATCH_SIZE = 50;
const CRAWL_POLL_MS = 25000;
const ALERTS_POLL_MS = 30000;
const SCREEN_MODES = ['active', 'inactive', 'terminated'];
const NOTIF_STORAGE_PREFIX = 'rcm_purchase_notifs_v3_';
const MAX_NOTIFS = 150;
const NOTIF_PAGE = 40;
const TAG_PRIORITY = { JOINING: 0, REACTIVATED: 1, NEW: 2, REPEAT: 3, UPDATED: 4 };

const isServerQueryText = (q) =>
  /(pv|terminated|inactive|greater|less|above|below|>|<|leg\s+[a-z])/i.test(q);

const toNum = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

const getCurrentMonthKey = () => {
  const now = new Date();
  return `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}`;
};

const pad2 = (n) => String(n).padStart(2, '0');

const getTodayKeyIst = () => {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
  } catch {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }
};

const getDateKeyIstFromIso = (iso) => {
  if (!iso) return getTodayKeyIst();
  try {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return getTodayKeyIst();
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(dt);
  } catch {
    return getTodayKeyIst();
  }
};

const getYesterdayKey = (todayKey) => {
  const d = new Date(`${todayKey}T00:00:00`);
  if (Number.isNaN(d.getTime())) return '';
  d.setDate(d.getDate() - 1);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
};

const formatAlertDate = (isoDateStr) => {
  const dt = new Date(`${isoDateStr}T00:00:00`);
  return !Number.isNaN(dt.getTime())
    ? dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    : isoDateStr;
};

const timeAgo = (iso) => {
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '';
  const s = Math.max(0, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return 'Just now';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 7) return `${d}d ago`;
  return new Date(t).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
};

const initialsOf = (name, id) => {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return String(id || '#').slice(-2);
  const first = parts[0][0] || '';
  const second = parts.length > 1 ? parts[parts.length - 1][0] : '';
  return `${first}${second}`.toUpperCase();
};

const monthLabel = (key, opts = { month: 'short', year: 'numeric' }) => {
  const y = Number(String(key).slice(0, 4));
  const m = Number(String(key).slice(4, 6));
  if (!y || !m) return String(key);
  return new Date(y, m - 1, 1).toLocaleDateString('en-IN', opts);
};

const pickMonthMapVal = (map, key) => {
  if (!map || typeof map !== 'object' || !key) return undefined;
  const cleanKey = String(key).trim();
  if (map[cleanKey] !== undefined && map[cleanKey] !== null) return map[cleanKey];
  const foundKey = Object.keys(map).find((k) => k.startsWith(cleanKey));
  return foundKey !== undefined ? map[foundKey] : undefined;
};

const getRowSelectedPv = (row, preferredMonth, fallbackMonth, currentMonthKey) => {
  if (!row) return 0;
  const map = row.monthly_pv && typeof row.monthly_pv === 'object' ? row.monthly_pv : null;
  const cleanPreferred = String(preferredMonth || '').trim();
  const isLiveMonth = !cleanPreferred || cleanPreferred === currentMonthKey;

  let basePv = 0;
  if (cleanPreferred && map) {
    const pVal = pickMonthMapVal(map, cleanPreferred);
    if (pVal !== undefined && pVal !== null) {
      const numVal = toNum(pVal);
      if (!isLiveMonth) {
        basePv = numVal;
      } else {
        const liveVal = toNum(row.current_month_pv ?? row.pv ?? row.self_pv ?? row.month_pv ?? 0);
        basePv = numVal > 0 ? numVal : liveVal;
      }
    }
  }

  if (!basePv) {
    if (isLiveMonth) {
      basePv = toNum(row.current_month_pv ?? row.pv ?? row.self_pv ?? row.month_pv ?? 0);
    } else if (fallbackMonth && cleanPreferred === String(fallbackMonth).trim() && map) {
      const fVal = pickMonthMapVal(map, fallbackMonth);
      basePv = fVal !== undefined && fVal !== null ? toNum(fVal) : 0;
    } else {
      basePv = toNum(row.month_pv ?? row.current_month_pv ?? row.pv ?? row.self_pv ?? 0);
    }
  }

  const isRepeat = Boolean(row.isRepeatPurchase || row.is_repeat_purchase);
  const addedPv = isRepeat ? Math.max(0, toNum(row.added_pv ?? 0)) : 0;
  return Math.round((basePv + addedPv) * 100) / 100;
};

const getRowSelectedAmt = (row, preferredMonth, fallbackMonth, currentMonthKey) => {
  if (!row) return 0;
  const map =
    row.monthly_purchase_amt && typeof row.monthly_purchase_amt === 'object'
      ? row.monthly_purchase_amt
      : null;
  const cleanPreferred = String(preferredMonth || '').trim();
  const isLiveMonth = !cleanPreferred || cleanPreferred === currentMonthKey;

  if (cleanPreferred && map) {
    const pVal = pickMonthMapVal(map, cleanPreferred);
    if (pVal !== undefined && pVal !== null) {
      const numVal = toNum(pVal);
      if (!isLiveMonth) return numVal;
      const liveVal = toNum(row.repurchase_amt ?? row.purchase_amt ?? row.amt ?? 0);
      return numVal > 0 ? numVal : liveVal;
    }
  }

  if (isLiveMonth) {
    return toNum(row.repurchase_amt ?? row.purchase_amt ?? row.amt ?? 0);
  }

  if (fallbackMonth && cleanPreferred === String(fallbackMonth).trim() && map) {
    const fVal = pickMonthMapVal(map, fallbackMonth);
    if (fVal !== undefined && fVal !== null) return toNum(fVal);
  }

  return toNum(row.repurchase_amt ?? row.purchase_amt ?? row.amt ?? 0);
};

const matchesLeg = (row, letter) => {
  const target = String(letter || '').replace(/^leg\s*/i, '').trim().toUpperCase();
  const rowLeg = String(row?.leg_type || row?.leg_letter || row?.root_leg || '')
    .replace(/^leg\s*/i, '')
    .trim()
    .toUpperCase();
  return rowLeg === target;
};

const isTerminatedRow = (row) => {
  if (!row) return false;
  if (Number(row.status) === 0 || String(row.status).trim() === '0') return true;
  const lbl = String(row.statusLabel || '').trim().toUpperCase();
  if (lbl === 'TERMINATED' || lbl === 'TERMINATE') return true;
  const kyc = String(row.kyc_status || '').trim().toUpperCase();
  return kyc === 'TERMINATED' || kyc === 'T';
};

const isRepeatPurchaserRow = (row) =>
  Boolean(
    row?.isRepeatPurchase ||
      row?.is_repeat_purchase ||
      toNum(row?.purchaseCountInMonth ?? row?.purchase_count_in_month ?? 0) >= 2
  );

const isNewPurchaserRow = (row) => {
  if (!row || isTerminatedRow(row)) return false;
  if (isRepeatPurchaserRow(row)) return false;
  return row.isNewPurchaser === true || row.is_new_purchaser === true;
};

const normalizeServerAlert = (raw) => {
  if (!raw) return null;
  const rawType = String(raw.alert_type || raw.tagType || 'NEW_BILL').toUpperCase();
  const tagType =
    rawType === 'NEW_JOINING' || rawType === 'JOINING'
      ? 'JOINING'
      : rawType === 'REACTIVATED' || Boolean(Number(raw.is_reactivation))
        ? 'REACTIVATED'
        : rawType === 'REPEAT_BILL' || rawType === 'REPEAT'
          ? 'REPEAT'
          : rawType === 'NEW_BILL' || rawType === 'NEW'
            ? 'NEW'
            : 'UPDATED';

  const recordedAt = raw.created_at || raw.recordedAt || new Date().toISOString();
  const buyerId = raw.buyer_id;
  const buyerName = raw.buyer_name || raw.name || `Associate #${buyerId}`;
  const key = raw.alert_key || raw.key || `${raw.month_key || ''}|${buyerId}|${rawType}|${Math.round(toNum(raw.pv))}`;

  return {
    id: String(raw.id || `${buyerId}_${key}`),
    dbId: Number(raw.id) || null,
    key,
    buyer_id: buyerId,
    name: buyerName,
    leg: raw.leg || '',
    level: toNum(raw.level || 0),
    district: raw.district || '',
    pv: toNum(raw.pv || 0),
    prevPv: toNum(raw.prev_pv || 0),
    addedPv: toNum(raw.added_pv || 0),
    purchaseNo: Math.max(1, toNum(raw.purchase_no || 1)),
    isReactivation: Boolean(Number(raw.is_reactivation)) || rawType === 'REACTIVATED',
    message: raw.message || '',
    amt: toNum(raw.amt || 0),
    sponsorId: raw.sponsor_id || null,
    sponsorName: raw.sponsor_name || '',
    parentId: raw.parent_id || null,
    parentName: raw.parent_name || '',
    joinDate: raw.join_date || '',
    tagType,
    eventDateKey: getDateKeyIstFromIso(recordedAt),
    recordedAt,
    read: raw.is_read !== undefined ? Boolean(Number(raw.is_read)) : Boolean(raw.read),
    rawRow: {
      buyer_id: buyerId,
      name: buyerName,
      leg_type: raw.leg || '',
      district: raw.district || '',
      self_pv: toNum(raw.pv || 0),
      repurchase_amt: toNum(raw.amt || 0)
    }
  };
};

/* ------------------------------------------------------------------ */
/* Network, cache & scroll helpers                                     */
/* ------------------------------------------------------------------ */

const CACHE_TTL_MS = 20000;
const CACHE_MAX = 12;
const SNAP_PREFIX = 'rcm_rp_snap_';
const SNAP_MAX_CHARS = 600000;
const SNAP_MAX_KEYS = 8;
const collator = new Intl.Collator('en-IN');

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    let timer = null;
    const abort = () => {
      clearTimeout(timer);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });

async function fetchRetry(url, opts) {
  for (let n = 0; ; n += 1) {
    const res = await fetch(url, opts);
    if ((res.status !== 429 && res.status !== 503) || n >= 3) return res;
    const header = res.headers.get('Retry-After');
    const secs = Number(header);
    let ms = 1000 * 2 ** n + Math.random() * 500;
    if (header) ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(header) - Date.now() || ms;
    if (ms > 60000) return res;
    await sleep(Math.max(500, ms), opts.signal);
  }
}

const cachePut = (cache, key, value) => {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
};

const writeSnapshot = (key, value) => {
  setTimeout(() => {
    try {
      // Only persist clean page-1 snapshots with their true server cursor (never wipe cursor on deep scroll)
      if (value.rows.length > BATCH_SIZE) return;
      const text = JSON.stringify({
        ...value,
        rows: value.rows.slice(0, BATCH_SIZE)
      });
      if (text.length > SNAP_MAX_CHARS) return;
      const store = window.localStorage;
      const others = Object.keys(store).filter((k) => k.startsWith(SNAP_PREFIX) && k !== SNAP_PREFIX + key);
      others.slice(0, Math.max(0, others.length - SNAP_MAX_KEYS + 1)).forEach((k) => store.removeItem(k));
      store.setItem(SNAP_PREFIX + key, text);
    } catch {
      /* quota or private mode */
    }
  }, 0);
};

const findScroller = (el) => {
  for (let p = el; p && p !== document.body; p = p.parentElement) {
    if (/(auto|scroll)/.test(window.getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight) return p;
  }
  return document.scrollingElement || document.documentElement;
};

const viewportOf = (el) => {
  const scroller = findScroller(el);
  const isDoc = scroller === document.scrollingElement || scroller === document.documentElement;
  const top = isDoc ? 0 : scroller.getBoundingClientRect().top;
  return {
    scroller,
    offset: top - el.getBoundingClientRect().top,
    height: isDoc ? window.innerHeight : scroller.clientHeight
  };
};

/* ------------------------------------------------------------------ */
/* Virtualized list                                                    */
/* ------------------------------------------------------------------ */

function VirtualRows({ items, renderItem }) {
  const boxRef = useRef(null);
  const heightsRef = useRef(new Map());
  const anchorRef = useRef(null);
  const [version, setVersion] = useState(0);
  const [range, setRange] = useState({ start: 0, end: 30 });

  const offsets = useMemo(() => {
    const heights = heightsRef.current;
    let sum = 0;
    let count = 0;
    heights.forEach((h) => {
      sum += h;
      count += 1;
    });
    const estimate = count ? sum / count : 72;
    const out = new Float64Array(items.length + 1);
    for (let i = 0; i < items.length; i += 1) {
      out[i + 1] = out[i] + (heights.get(items[i].row.buyer_id) || estimate);
    }
    return version >= 0 ? out : null;
  }, [items, version]);

  const update = useCallback(() => {
    const el = boxRef.current;
    if (!el) return;
    const { offset, height } = viewportOf(el);
    const indexAt = (y) => {
      let lo = 0;
      let hi = items.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (offsets[mid + 1] < y) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    const first = Math.min(indexAt(offset), Math.max(0, items.length - 1));
    anchorRef.current =
      offset > 0 && items[first]
        ? { key: items[first].row.buyer_id, index: first, top: offsets[first], items }
        : null;
    const start = Math.max(0, first - 8);
    const end = Math.min(items.length, indexAt(offset + height) + 9);
    setRange((p) => (p.start === start && p.end === end ? p : { start, end }));
  }, [items, offsets]);

  /* Keep the same member on screen when rows are inserted or re-sorted above it. */
  useLayoutEffect(() => {
    const a = anchorRef.current;
    if (a && a.items !== items && boxRef.current) {
      const i = items.findIndex((d) => d.row.buyer_id === a.key);
      if (i >= 0 && Math.abs(i - a.index) <= BATCH_SIZE) {
        viewportOf(boxRef.current).scroller.scrollTop += offsets[i] - a.top;
      }
    }
    update();
  }, [items, offsets, update]);

  useEffect(() => {
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        update();
      });
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('resize', onScroll);
    };
  }, [update]);

  const start = Math.min(range.start, Math.max(0, items.length - 1));
  const end = Math.min(range.end, items.length);

  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const gap = parseFloat(window.getComputedStyle(el).rowGap) || 0;
    let changed = false;
    Array.from(el.children).forEach((child, k) => {
      const item = items[start + k];
      const h = child.offsetHeight + gap;
      if (item && child.offsetHeight && Math.abs((heightsRef.current.get(item.row.buyer_id) || 0) - h) > 1) {
        heightsRef.current.set(item.row.buyer_id, h);
        changed = true;
      }
    });
    if (changed) setVersion((v) => v + 1);
  }, [items, start, end]);

  return (
    <div
      ref={boxRef}
      style={{
        display: 'flex',
        flexDirection: 'column',
        rowGap: 'inherit',
        paddingTop: offsets[start],
        paddingBottom: offsets[items.length] - offsets[end]
      }}
    >
      {items.slice(start, end).map((item, k) => (
        <div key={item.row.buyer_id} style={{ display: 'flow-root', contain: 'layout style' }}>
          {renderItem(item, start + k)}
        </div>
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Small hooks                                                         */
/* ------------------------------------------------------------------ */

function useOverlay(open, onClose) {
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const onKey = (e) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = prevOverflow;
      document.removeEventListener('keydown', onKey);
    };
  }, [open, onClose]);
}

/* ------------------------------------------------------------------ */
/* Leg strip                                                           */
/* ------------------------------------------------------------------ */

const LegStrip = memo(function LegStrip({
  options,
  value,
  onChange,
  formatNumber
}) {
  const ref = useRef(null);
  const [edge, setEdge] = useState({ l: false, r: false });

  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const l = el.scrollLeft > 4;
    const r = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setEdge((p) => (p.l === l && p.r === r ? p : { l, r }));
  }, []);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    update();
    el.addEventListener('scroll', update, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(update) : null;
    if (ro) ro.observe(el);
    window.addEventListener('resize', update);
    return () => {
      el.removeEventListener('scroll', update);
      if (ro) ro.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [update, options.length]);

  useEffect(() => {
    const el = ref.current;
    const active = el?.querySelector('[aria-selected="true"]');
    if (!el || !active) return;
    const target = active.offsetLeft - (el.clientWidth - active.offsetWidth) / 2;
    el.scrollTo({ left: Math.max(0, target), behavior: 'smooth' });
  }, [value]);

  const nudge = (dir) => {
    const el = ref.current;
    if (el) el.scrollBy({ left: dir * Math.max(220, el.clientWidth * 0.7), behavior: 'smooth' });
  };

  const legCount = Math.max(0, options.length - 1);
  const overflow = edge.l || edge.r;

  return (
    <section className="rp-legs-wrap" aria-label="Filter by leg">
      <div className="rp-section-label">
        <span>Legs</span>
        <b>{legCount}</b>
        {overflow && <em>Swipe to see all</em>}
      </div>
      <div className={`rp-strip${edge.l ? ' fade-l' : ''}${edge.r ? ' fade-r' : ''}`}>
        {edge.l && (
          <button type="button" className="rp-strip-arrow l" onClick={() => nudge(-1)} aria-label="Scroll legs left">
            <ChevronLeft size={16} />
          </button>
        )}
        <div className="rp-legs" ref={ref} role="tablist">
          {options.map((o) => (
            <button
              key={o.leg}
              type="button"
              role="tab"
              aria-selected={value === o.leg}
              className={`rp-leg${value === o.leg ? ' on' : ''}`}
              title={`${o.label} • ${formatNumber(o.count)} members`}
              onClick={() => onChange(o.leg)}
            >
              <span className="rp-leg-top">
                <span className="lname">{o.label}</span>
                <span className="cnt">{formatNumber(o.count)}</span>
              </span>
            </button>
          ))}
        </div>
        {edge.r && (
          <button type="button" className="rp-strip-arrow r" onClick={() => nudge(1)} aria-label="Scroll legs right">
            <ChevronRight size={16} />
          </button>
        )}
      </div>
    </section>
  );
});

/* ------------------------------------------------------------------ */
/* Month sheet                                                         */
/* ------------------------------------------------------------------ */

const MonthSheet = memo(function MonthSheet({ open, options, selectedKey, onPick, onClose }) {
  useOverlay(open, onClose);
  const groups = useMemo(() => {
    const map = new Map();
    for (const o of options) {
      if (!map.has(o.year)) map.set(o.year, []);
      map.get(o.year).push(o);
    }
    return [...map.entries()];
  }, [options]);

  if (!open || typeof document === 'undefined') return null;

  return createPortal(
    <div className="rp-portal rp-sheet-backdrop" onClick={onClose}>
      <div
        className="rp-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Select month"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="rp-sheet-grip" aria-hidden="true" />
        <div className="rp-sheet-head">
          <div>
            <h4>Select month</h4>
            <p>Live month updates automatically. Closed months show final data.</p>
          </div>
          <button type="button" className="rp-icon-btn" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>
        <div className="rp-sheet-body">
          {groups.map(([year, list]) => (
            <div key={year} className="rp-year">
              <div className="rp-year-label">{year}</div>
              <div className="rp-month-grid">
                {list.map((o) => {
                  const on = o.key === selectedKey;
                  return (
                    <button
                      key={o.key}
                      type="button"
                      className={`rp-mcell${on ? ' on' : ''} t-${o.tag.toLowerCase()}`}
                      onClick={() => onPick(o)}
                      aria-pressed={on}
                    >
                      <b>{o.short}</b>
                      <small>{o.tag}</small>
                      {on && <Check size={13} className="rp-mcell-check" />}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>,
    document.body
  );
});

/* ------------------------------------------------------------------ */
/* Notification centre                                                 */
/* ------------------------------------------------------------------ */

const NOTIF_FILTERS = [
  { id: 'ALL', label: 'All' },
  { id: 'JOINING', label: 'Joinings' },
  { id: 'NEW', label: 'New Bill' },
  { id: 'REPEAT', label: '2nd+ Repeat' }
];

const NOTIF_TEXT = {
  JOINING: 'joined your downline group',
  NEW: 'made a first purchase',
  REACTIVATED: 'reactivated from Terminated with a new bill',
  REPEAT: 'made a repeat purchase',
  UPDATED: 'increased their purchase'
};

const NotificationCenter = memo(function NotificationCenter({
  open,
  items,
  checkingLive,
  liveCheckBanner,
  onCheckLive,
  onClose,
  onOpenMember,
  onMarkAllRead,
  onClear,
  formatNumber,
  formatCompactIndian
}) {
  const [filter, setFilter] = useState('ALL');
  const [visible, setVisible] = useState(NOTIF_PAGE);
  const [confirmClear, setConfirmClear] = useState(false);
  const sentinelRef = useRef(null);
  useOverlay(open, onClose);

  useEffect(() => {
    if (open) {
      setFilter('ALL');
      setVisible(NOTIF_PAGE);
      setConfirmClear(false);
    }
  }, [open]);

  useEffect(() => {
    setVisible(NOTIF_PAGE);
  }, [filter]);

  const counts = useMemo(() => {
    const c = { ALL: items.length, JOINING: 0, NEW: 0, REPEAT: 0 };
    for (const n of items) {
      if (n.tagType === 'JOINING') c.JOINING += 1;
      else if (n.tagType === 'NEW') c.NEW += 1;
      else if (n.tagType === 'REPEAT' || n.tagType === 'UPDATED' || n.tagType === 'REACTIVATED') c.REPEAT += 1;
    }
    return c;
  }, [items]);

  const unread = useMemo(() => items.filter((n) => n.read === false).length, [items]);

  const filtered = useMemo(() => {
    const list =
      filter === 'ALL'
        ? items
        : filter === 'REPEAT'
          ? items.filter((n) => n.tagType === 'REPEAT' || n.tagType === 'UPDATED' || n.tagType === 'REACTIVATED')
          : items.filter((n) => n.tagType === filter);
    return [...list].sort((a, b) => {
      const ta = new Date(a.recordedAt).getTime() || 0;
      const tb = new Date(b.recordedAt).getTime() || 0;
      if (tb !== ta) return tb - ta;
      const pa = TAG_PRIORITY[a.tagType] ?? 3;
      const pb = TAG_PRIORITY[b.tagType] ?? 3;
      return pa - pb;
    });
  }, [items, filter]);

  const sections = useMemo(() => {
    const todayKey = getTodayKeyIst();
    const yKey = getYesterdayKey(todayKey);
    const out = [];
    let left = visible;
    for (const n of filtered) {
      if (left <= 0) break;
      const title =
        n.eventDateKey === todayKey ? 'Today' : n.eventDateKey === yKey ? 'Yesterday' : formatAlertDate(n.eventDateKey);
      let sec = out[out.length - 1];
      if (!sec || sec.title !== title) {
        sec = { title, list: [] };
        out.push(sec);
      }
      sec.list.push(n);
      left -= 1;
    }
    return out;
  }, [filtered, visible]);

  const hasMore = filtered.length > visible;

  useEffect(() => {
    if (!open || !hasMore) return undefined;
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return undefined;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) setVisible((v) => v + NOTIF_PAGE);
      },
      { rootMargin: '900px 0px' }
    );
    obs.observe(node);
    return () => obs.disconnect();
  }, [open, hasMore, visible]);

  if (!open || typeof document === 'undefined') return null;

  const openItem = (n) => {
    onOpenMember?.(n.rawRow || { buyer_id: n.buyer_id, name: n.name });
    onClose();
  };

  return createPortal(
    <div className="rp-portal rp-nc" role="dialog" aria-modal="true" aria-label="Group activity alerts">
      <div className="rp-nc-shell">
        <header className="rp-nc-head">
          <button type="button" className="rp-icon-btn" onClick={onClose} aria-label="Back">
            <ArrowLeft size={18} />
          </button>
          <div className="rp-nc-title">
            <h4>Group alerts</h4>
            <p>
              {unread > 0 ? `${formatNumber(unread)} unread` : 'All caught up'}
              {' · '}
              {formatNumber(items.length)} total
            </p>
          </div>
          <div className="rp-nc-actions">
            <button
              type="button"
              className={`rp-live-btn${checkingLive ? ' is-busy' : ''}`}
              onClick={onCheckLive}
              disabled={checkingLive}
              title="Check live bills & new joinings now"
            >
              <RefreshCw size={13} className={checkingLive ? 'is-spinning' : ''} />
              <span>{checkingLive ? 'Checking…' : 'Check Live'}</span>
            </button>
            <button
              type="button"
              className="rp-icon-btn"
              onClick={onMarkAllRead}
              disabled={unread === 0}
              aria-label="Mark all as read"
              title="Mark all as read"
            >
              <CheckCheck size={17} />
            </button>
            <button
              type="button"
              className="rp-icon-btn"
              onClick={() => setConfirmClear(true)}
              disabled={items.length === 0}
              aria-label="Clear all alerts"
              title="Clear all"
            >
              <Trash2 size={16} />
            </button>
          </div>
        </header>

        {liveCheckBanner && (
          <div className="rp-live-banner" role="status">
            {liveCheckBanner}
          </div>
        )}

        {confirmClear && (
          <div className="rp-nc-confirm" role="alertdialog">
            <span>Clear all {formatNumber(items.length)} alerts?</span>
            <div>
              <button type="button" className="rp-btn ghost" onClick={() => setConfirmClear(false)}>
                Keep
              </button>
              <button
                type="button"
                className="rp-btn danger"
                onClick={() => {
                  onClear();
                  setConfirmClear(false);
                }}
              >
                Clear all
              </button>
            </div>
          </div>
        )}

        <div className="rp-nc-filters" role="tablist" aria-label="Filter alerts">
          {NOTIF_FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={filter === f.id}
              className={`rp-chip${filter === f.id ? ' on' : ''} c-${f.id.toLowerCase()}`}
              onClick={() => setFilter(f.id)}
            >
              {f.label}
              <small>{formatNumber(counts[f.id])}</small>
            </button>
          ))}
        </div>

        <div className="rp-nc-scroll">
          {sections.length === 0 ? (
            <div className="rp-nc-empty">
              <span className="rp-nc-empty-ic">
                <BellOff size={26} />
              </span>
              <h5>No alerts yet</h5>
              <p>
                New bills, 2nd+ repeat purchases, and new downline joinings (with sponsor & placement) appear here
                automatically. Tap <b>Check Live</b> anytime to scan now.
              </p>
            </div>
          ) : (
            sections.map((sec) => (
              <section key={sec.title} className="rp-nc-sec">
                <h6>{sec.title}</h6>
                {sec.list.map((n) => {
                  const tag = n.tagType || 'UPDATED';
                  const isJoining = tag === 'JOINING';
                  const isRepeat = tag === 'REPEAT' || tag === 'UPDATED' || tag === 'REACTIVATED';
                  return (
                    <div
                      key={n.id}
                      className={`rp-nc-item tag-${tag.toLowerCase()}${n.read === false ? ' unread' : ''}`}
                      role="button"
                      tabIndex={0}
                      onClick={() => openItem(n)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          openItem(n);
                        }
                      }}
                    >
                      <span className="rp-ring">
                        <span className="rp-avatar sm">{initialsOf(n.name, n.buyer_id)}</span>
                        <span className="rp-ring-ic">
                          {isJoining ? (
                            <UserPlus size={10} />
                          ) : tag === 'NEW' ? (
                            <Sparkles size={10} />
                          ) : isRepeat ? (
                            <Repeat size={10} />
                          ) : (
                            <TrendingUp size={10} />
                          )}
                        </span>
                      </span>

                      <span className="rp-nc-body">
                        <span className="rp-nc-line">
                          <b>{n.name}</b> {NOTIF_TEXT[tag] || NOTIF_TEXT.UPDATED}
                        </span>

                        {isJoining && (n.sponsorId || n.sponsorName || n.parentId || n.parentName) && (
                          <span className="rp-nc-join-box">
                            {(n.sponsorName || n.sponsorId) && (
                              <span>
                                <UserCheck size={11} />
                                <em>Sponsor:</em>{' '}
                                <b>
                                  {n.sponsorName || `ID ${n.sponsorId}`}
                                  {n.sponsorName && n.sponsorId ? ` (${n.sponsorId})` : ''}
                                </b>
                              </span>
                            )}
                            {(n.parentName || n.parentId) && (
                              <span>
                                <GitBranch size={11} />
                                <em>Placed under:</em>{' '}
                                <b>
                                  {n.parentName || `ID ${n.parentId}`}
                                  {n.parentName && n.parentId ? ` (${n.parentId})` : ''}
                                </b>
                                {n.level > 0 && <i className="lvl"> · L{n.level}</i>}
                              </span>
                            )}
                          </span>
                        )}

                        {!isJoining && isRepeat && n.prevPv > 0 && n.addedPv > 0 && (
                          <span className="rp-nc-delta">
                            Previous {formatNumber(n.prevPv)} PV + {formatCompactIndian(n.addedPv)} PV (Purchase #{n.purchaseNo || 2}) = Total {formatNumber(n.pv)} PV
                          </span>
                        )}
                        {!isJoining && n.isReactivation && (
                          <span className="rp-nc-delta">
                            Terminated → Active Reactivation → {formatNumber(n.pv)} PV
                          </span>
                        )}

                        <span className="rp-nc-sub">
                          <span>ID {n.buyer_id}</span>
                          {n.leg && <span className="lg">{n.leg}</span>}
                          {n.joinDate && isJoining && <span className="jdate">Joined {n.joinDate}</span>}
                          {n.district && <span className="dist">{n.district}</span>}
                          <span className="when">
                            <Calendar size={10} /> {timeAgo(n.recordedAt)}
                          </span>
                        </span>
                      </span>

                      <span className="rp-nc-amt">
                        {n.pv > 0 ? (
                          <>
                            <b className="pv-green">{formatCompactIndian(n.pv)} PV</b>
                            <small>₹{formatCompactIndian(n.amt)}</small>
                          </>
                        ) : (
                          <span className="rp-join-pill">NEW ID</span>
                        )}
                      </span>
                      {n.read === false && <span className="rp-dot" aria-label="Unread" />}
                    </div>
                  );
                })}
              </section>
            ))
          )}
          {hasMore && (
            <div ref={sentinelRef} className="rp-more">
              <span className="rp-spin sm" />
              <span>Loading older alerts…</span>
            </div>
          )}
        </div>
      </div>
    </div>,
    document.body
  );
});

/* ------------------------------------------------------------------ */
/* Row                                                                 */
/* ------------------------------------------------------------------ */

function ReportRow({
  item,
  rank,
  screenMode,
  showFlag,
  isTop10,
  onOpen,
  formatNumber,
  formatCompactIndian
}) {
  const { row, pv, amt, isNew, isRepeat } = item;
  const prevPv = toNum(row?.previous_pv ?? 0);
  const addedPv = toNum(row?.added_pv ?? 0);
  const active = screenMode === 'active';
  const isPodium = isTop10 && rank <= 3;
  const tone =
    screenMode === 'terminated' ? 'term' : screenMode === 'inactive' ? 'idle' : isRepeat ? 'repeat' : isNew ? 'new' : 'base';
  const legLetter = String(row?.leg_letter || row?.root_leg || row?.leg_type || '')
    .replace(/^leg\s*/i, '')
    .trim()
    .toUpperCase()
    .slice(0, 2);

  const rowClasses = [
    'rp-row',
    `tone-${tone}`,
    isTop10 ? 'is-top10' : '',
    isPodium ? `is-podium podium-${rank}` : isTop10 ? 'is-top10-club' : ''
  ]
    .filter(Boolean)
    .join(' ');

  const rankClasses = [
    'rp-rank',
    active && rank <= 3 ? `top top-${rank}` : '',
    isTop10 && rank > 3 ? 'top10-num' : ''
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={rowClasses}
      role="button"
      tabIndex={0}
      onClick={() => onOpen?.(row)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen?.(row);
        }
      }}
    >
      <span className={rankClasses}>
        {active && rank === 1 && <Crown size={10} strokeWidth={2.6} className="rp-crown" aria-hidden="true" />}
        <span>{rank}</span>
      </span>

      {showFlag &&
        (legLetter ? (
          <span className="rp-flag" aria-label={`Leg ${legLetter}`} style={{ '--d': `${(rank % 5) * -0.45}s` }}>
            <span className="rp-flag-cloth">
              <b>LEG</b>
              <i>{legLetter}</i>
            </span>
          </span>
        ) : (
          <span className="rp-flag empty" aria-hidden="true" />
        ))}

      <div className="rp-row-body">
        <div className="rp-row-top">
          <span className="rp-nm-text" title={row.name}>
            {row.name || `Associate #${row.buyer_id}`}
          </span>
          {isTop10 && (
            <span className={`rp-badge top10${rank === 1 ? ' champion' : ''}`}>
              <Trophy size={9} /> {rank === 1 ? 'TOP #1' : 'TOP 10'}
            </span>
          )}
          {active && isNew && (
            <span className="rp-badge new">
              <Sparkles size={10} /> NEW
            </span>
          )}
          {active && isRepeat && (
            <span className="rp-badge repeat">
              <Repeat size={10} /> 2ND+
            </span>
          )}
          {screenMode === 'inactive' && <span className="rp-badge idle">NO PURCHASE</span>}
          {screenMode === 'terminated' && <span className="rp-badge term">TERMINATED</span>}
        </div>
        <div className="rp-meta">
          <span>ID {row.buyer_id}</span>
          {row.district && <span className="dist">{row.district}</span>}
          {active && isRepeat && prevPv > 0 && addedPv > 0 && (
            <span className="rp-plus">
              {formatNumber(prevPv)} + {formatNumber(addedPv)} PV
            </span>
          )}
        </div>
      </div>

      {active ? (
        <div className="rp-main" title={`${formatNumber(pv)} PV • ₹ ${formatNumber(amt)}`}>
          <div className="pv">
            {formatCompactIndian(pv, { compactFrom: 1e7 })}
            <small>PV</small>
          </div>
          <div className="amt">₹ {formatCompactIndian(amt, { compactFrom: 1e7 })}</div>
        </div>
      ) : (
        <ChevronRight size={16} className="rp-go" />
      )}
    </div>
  );
}

const ITEM_FIELDS = ['row', 'pv', 'amt', 'isNew', 'isRepeat'];

const Row = memo(ReportRow, (a, b) =>
  Object.keys(b).every((k) =>
    k === 'item' ? ITEM_FIELDS.every((f) => a.item[f] === b.item[f]) : a[k] === b[k]
  )
);

/* ------------------------------------------------------------------ */
/* Main component                                                      */
/* ------------------------------------------------------------------ */

export default function ReportsTab({
  buyerId,
  monthKey,
  setSelectedYear,
  setSelectedMonth,
  directLegs = [],
  totalNetworkPv = 0,
  totalTeamRepurchaseAmt = 0,
  activeCount = 0,
  inactiveCount = 0,
  terminatedCount = 0,
  availableMonthKeys = [],
  crawlRunning = false,
  socket = null,
  apiRoot = '/api',
  getToken,
  formatNumber,
  formatCompactIndian,
  formatMonthKeyLabel,
  onOpenMember,
  onSessionExpired
}) {
  const [rows, setRows] = useState([]);
  const [searchMatches, setSearchMatches] = useState(null);
  const [searchingTree, setSearchingTree] = useState(false);
  const [totalServerCount, setTotalServerCount] = useState(0);
  const [serverLegCounts, setServerLegCounts] = useState({ key: '', legs: null });
  const [serverHasMore, setServerHasMore] = useState(true);
  const [months, setMonths] = useState([]);
  const [serverAvailKeys, setServerAvailKeys] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [appendError, setAppendError] = useState('');
  const [fetchError, setFetchError] = useState('');
  const [connectionBroken, setConnectionBroken] = useState(false);
  const [screenMode, setScreenMode] = useState('active');
  const [legFilter, setLegFilter] = useState('all');
  const [searchInput, setSearchInput] = useState('');
  const [serverQuery, setServerQuery] = useState('');
  const [notifOpen, setNotifOpen] = useState(false);
  const [monthOpen, setMonthOpen] = useState(false);
  const [savedNotifs, setSavedNotifs] = useState([]);
  const [serverUnread, setServerUnread] = useState(null);
  const [checkingLive, setCheckingLive] = useState(false);
  const [liveCheckBanner, setLiveCheckBanner] = useState('');
  const [currentMonthKey, setCurrentMonthKey] = useState(getCurrentMonthKey);

  const modeCacheRef = useRef(new Map());
  const reqRef = useRef(0);
  const appendReqRef = useRef(0);
  const rowsRef = useRef([]);
  const bucketRef = useRef('');
  const inflightRef = useRef('');
  const resetKeyRef = useRef(null);
  const searchReqRef = useRef(0);
  const abortRef = useRef(null);
  const searchAbortRef = useRef(null);
  const prevCrawlRunningRef = useRef(crawlRunning);
  const swipeRef = useRef({ x: 0, y: 0, active: false });
  const sentinelRef = useRef(null);
  const nextPageRef = useRef(2);
  const nextCursorRef = useRef('');
  const appendAbortRef = useRef(null);
  /* titan-ui-fast-scroll-v1 */
  const loadingMoreRef = useRef(false);
  const rootRef = useRef(null);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    let calmTimer = null;
    const onScroll = () => {
      const el = rootRef.current;
      if (!el) return;
      if (!el.classList.contains('windy')) el.classList.add('windy');
      clearTimeout(calmTimer);
      calmTimer = setTimeout(() => el.classList.remove('windy'), 450);
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearTimeout(calmTimer);
      window.removeEventListener('scroll', onScroll);
    };
  }, []);

  const notifsRef = useRef([]);
  const alertKeysRef = useRef(new Set());

  useEffect(() => {
    loadingMoreRef.current = loadingMore;
  }, [loadingMore]);

  useEffect(() => {
    const tick = () =>
      setCurrentMonthKey((prev) => {
        const next = getCurrentMonthKey();
        return next === prev ? prev : next;
      });
    const id = setInterval(tick, 60000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      clearInterval(id);
      document.removeEventListener('visibilitychange', tick);
    };
  }, []);

  const buildAuthHeaders = useCallback(() => {
    const token = typeof getToken === 'function' ? getToken() : '';
    const headers = { 'Content-Type': 'application/json' };
    if (token) {
      headers['x-lifelines-token'] = token;
      headers.Authorization = `Bearer ${token}`;
    }
    return headers;
  }, [getToken]);

  /* ---------------- persistent + server-synced alerts ---------------- */

  const commitNotifs = useCallback(
    (next) => {
      const list = next.slice(0, MAX_NOTIFS);
      notifsRef.current = list;
      alertKeysRef.current = new Set(list.map((n) => n.key).filter(Boolean));
      setSavedNotifs(list);
      if (!buyerId || typeof window === 'undefined') return;
      try {
        window.localStorage.setItem(`${NOTIF_STORAGE_PREFIX}${buyerId}`, JSON.stringify(list));
      } catch {
        /* storage full or blocked */
      }
    },
    [buyerId]
  );

  useEffect(() => {
    alertKeysRef.current = new Set();
    let list = [];
    if (buyerId && typeof window !== 'undefined') {
      try {
        const raw = window.localStorage.getItem(`${NOTIF_STORAGE_PREFIX}${buyerId}`);
        const parsed = raw ? JSON.parse(raw) : [];
        list = Array.isArray(parsed) ? parsed : [];
      } catch {
        list = [];
      }
    }
    for (const n of list) if (n?.key) alertKeysRef.current.add(n.key);
    notifsRef.current = list;
    setSavedNotifs(list);
    setServerUnread(null);
  }, [buyerId]);

  const fetchServerAlerts = useCallback(async () => {
    if (!buyerId) return;
    try {
      const cleanRoot = String(apiRoot || '/api').replace(/\/+$/, '');
      const res = await fetch(`${cleanRoot}/lifelines/alerts/${buyerId}?limit=${MAX_NOTIFS}`, {
        method: 'GET',
        headers: buildAuthHeaders(),
        credentials: 'include',
        cache: 'no-store'
      });
      if (!res.ok) return;
      const json = await res.json().catch(() => null);
      if (json?.success && Array.isArray(json.data)) {
        const normalized = json.data.map(normalizeServerAlert).filter(Boolean);
        commitNotifs(normalized);
        setServerUnread(toNum(json.unreadCount));
      }
    } catch {
      /* alerts retry on next poll */
    }
  }, [buyerId, apiRoot, buildAuthHeaders, commitNotifs]);

  const fetchServerAlertsRef = useRef(fetchServerAlerts);
  fetchServerAlertsRef.current = fetchServerAlerts;
  const lastAlertPollRef = useRef(0);

  useEffect(() => {
    if (!buyerId) return undefined;
    const runAlerts = () => {
      const now = Date.now();
      if (now - lastAlertPollRef.current < 12000) return;
      lastAlertPollRef.current = now;
      fetchServerAlertsRef.current?.();
    };
    runAlerts();
    const id = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      runAlerts();
    }, ALERTS_POLL_MS);
    return () => clearInterval(id);
  }, [buyerId]);

  useEffect(() => {
    if (!buyerId) return undefined;
    const handleIncomingAlert = (rawAlert) => {
      const normalized = normalizeServerAlert(rawAlert);
      if (!normalized || alertKeysRef.current.has(normalized.key)) return;
      alertKeysRef.current.add(normalized.key);
      commitNotifs([normalized, ...notifsRef.current]);
      setServerUnread((prev) => (prev === null ? 1 : prev + 1));
    };

    const activeSocket = socket || (typeof window !== 'undefined' ? window.__rcmSocket : null);
    if (activeSocket && typeof activeSocket.on === 'function') {
      activeSocket.on('lifelines:alert', handleIncomingAlert);
    }
    const onWindowEvent = (e) => {
      if (e?.detail) handleIncomingAlert(e.detail);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('lifelines:alert', onWindowEvent);
    }

    return () => {
      if (activeSocket && typeof activeSocket.off === 'function') {
        activeSocket.off('lifelines:alert', handleIncomingAlert);
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('lifelines:alert', onWindowEvent);
      }
    };
  }, [buyerId, socket, commitNotifs]);

  const unreadCount = useMemo(() => {
    const localUnread = savedNotifs.filter((n) => n.read === false).length;
    return serverUnread !== null ? Math.max(localUnread, serverUnread) : localUnread;
  }, [savedNotifs, serverUnread]);

  const markAllRead = useCallback(async () => {
    if (notifsRef.current.some((n) => n.read === false)) {
      commitNotifs(notifsRef.current.map((n) => (n.read === false ? { ...n, read: true } : n)));
    }
    setServerUnread(0);
    if (!buyerId) return;
    try {
      const cleanRoot = String(apiRoot || '/api').replace(/\/+$/, '');
      await fetch(`${cleanRoot}/lifelines/alerts/read`, {
        method: 'POST',
        headers: buildAuthHeaders(),
        credentials: 'include',
        body: JSON.stringify({ buyerId })
      });
    } catch {
      /* server will resync on next poll */
    }
  }, [buyerId, apiRoot, buildAuthHeaders, commitNotifs]);

  const clearNotifs = useCallback(async () => {
    commitNotifs([]);
    setServerUnread(0);
    if (!buyerId) return;
    try {
      const cleanRoot = String(apiRoot || '/api').replace(/\/+$/, '');
      await fetch(`${cleanRoot}/lifelines/alerts/${buyerId}`, {
        method: 'DELETE',
        headers: buildAuthHeaders(),
        credentials: 'include'
      });
    } catch {
      /* server will resync on next poll */
    }
  }, [buyerId, apiRoot, buildAuthHeaders, commitNotifs]);

  const openNotifCenter = useCallback(() => {
    setLiveCheckBanner('');
    setNotifOpen(true);
    fetchServerAlerts();
  }, [fetchServerAlerts]);

  const closeNotif = useCallback(() => {
    setNotifOpen(false);
    setLiveCheckBanner('');
    markAllRead();
  }, [markAllRead]);

  const closeMonth = useCallback(() => setMonthOpen(false), []);

  /* ---------------- search ---------------- */

  useEffect(() => {
    const q = searchInput.trim();
    const t = setTimeout(() => setServerQuery(isServerQueryText(q) ? q : ''), 220);
    return () => clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    const q = searchInput.trim();
    if (!buyerId || !q || isServerQueryText(q) || q.length < 2) {
      setSearchMatches(null);
      setSearchingTree(false);
      return undefined;
    }

    if (searchAbortRef.current) searchAbortRef.current.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const sid = ++searchReqRef.current;

    const timer = setTimeout(async () => {
      setSearchingTree(true);
      try {
        const cleanRoot = String(apiRoot || '/api').replace(/\/+$/, '');
        const params = new URLSearchParams({ buyerId: String(buyerId), q, limit: '40' });
        if (monthKey) params.set('monthKey', String(monthKey).trim());

        const res = await fetchRetry(`${cleanRoot}/lifelines/search?${params.toString()}`, {
          method: 'GET',
          headers: buildAuthHeaders(),
          credentials: 'include',
          cache: 'no-store',
          signal: controller.signal
        });
        if (sid !== searchReqRef.current) return;
        const json = await res.json().catch(() => null);
        if (sid !== searchReqRef.current) return;
        if (json?.success && Array.isArray(json.data)) setSearchMatches(json.data);
      } catch (err) {
        if (err?.name === 'AbortError') return;
      } finally {
        if (sid === searchReqRef.current) setSearchingTree(false);
      }
    }, 240);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchInput, buyerId, monthKey, apiRoot, buildAuthHeaders]);

  /* ---------------- data loading ---------------- */

  const effectiveServerQuery = useMemo(() => {
    if (screenMode === 'terminated') return 'terminated';
    if (screenMode === 'inactive') return 'inactive';
    return serverQuery || 'all';
  }, [screenMode, serverQuery]);

  const cacheBucketKey = useMemo(() => {
    const leg = legFilter && legFilter !== 'all' ? String(legFilter).trim().toUpperCase() : 'ALL';
    return `${buyerId}|${String(monthKey || '').trim()}|${screenMode}|${leg}|${effectiveServerQuery}`;
  }, [buyerId, monthKey, screenMode, legFilter, effectiveServerQuery]);

  const putRows = useCallback((list) => {
    rowsRef.current = list;
    setRows(list);
  }, []);

  const loadMatrix = useCallback(
    async ({ pageNum = 1, cursor = '', append = false, silent = false } = {}) => {
      if (!buyerId) {
        putRows([]);
        setTotalServerCount(0);
        setServerHasMore(false);
        setMonths([]);
        setServerAvailKeys([]);
        setFetchError('');
        setConnectionBroken(false);
        setLoading(false);
        loadingMoreRef.current = false;
        setLoadingMore(false);
        setAppendError('');
        return;
      }

      const bucketKey = cacheBucketKey;
      /* single flight: a background refresh never cancels a primary load */
      if (silent && inflightRef.current === bucketKey) return;

      const controller = new AbortController();
      const seqRef = append ? appendReqRef : reqRef;
      const ctlRef = append ? appendAbortRef : abortRef;
      ctlRef.current?.abort();
      ctlRef.current = controller;
      const rid = ++seqRef.current;
      const stale = () => rid !== seqRef.current || bucketKey !== bucketRef.current || controller.signal.aborted;

      if (append) {
        loadingMoreRef.current = true;
        setLoadingMore(true);
        setAppendError('');
      } else {
        inflightRef.current = bucketKey;
        if (!silent) {
          appendAbortRef.current?.abort();
          loadingMoreRef.current = false;
          setLoadingMore(false);
          setAppendError('');
          setLoading(true);
          setFetchError('');
        }
      }

      const fail = (message) => {
        if (!silent && !append && rowsRef.current.length === 0) setFetchError(message);
      };

      try {
        const params = new URLSearchParams({
          buyerId: String(buyerId),
          query: effectiveServerQuery,
          limit: String(BATCH_SIZE)
        });
        if (append && cursor) params.set('cursor', cursor);
        else params.set('page', String(pageNum));
        const cleanMonth = String(monthKey || '').trim();
        if (cleanMonth) params.set('monthKey', cleanMonth);
        if (legFilter && legFilter !== 'all') params.set('leg', String(legFilter).trim().toUpperCase());

        const cleanRoot = String(apiRoot || '/api').replace(/\/+$/, '');
        const res = await fetchRetry(`${cleanRoot}/lifelines/assistant-query?${params.toString()}`, {
          method: 'GET',
          headers: buildAuthHeaders(),
          credentials: 'include',
          cache: 'no-store',
          signal: controller.signal
        });
        if (stale()) return;
        if (res.status === 401) {
          onSessionExpired?.();
          return;
        }
        const json = await res.json().catch(() => null);
        if (stale()) return;
        if (!res.ok || !json?.success || !Array.isArray(json.data)) {
          const msg = json?.message || `Unable to load live report (${res.status}).`;
          if (append) setAppendError(msg);
          else fail(msg);
          return;
        }

        const prev = rowsRef.current;
        const old = modeCacheRef.current.get(bucketKey);
        /* a silent page-1 refresh must not corrupt cursor order of pages already scrolled */
        const keepDeep = silent && !append && prev.length > json.data.length;
        let nextRows;
        if (keepDeep) {
          const freshById = new Map(json.data.map((r) => [String(r.buyer_id), r]));
          nextRows = prev.map((r) => freshById.get(String(r.buyer_id)) || r);
        } else {
          const merged = new Map((append ? prev : []).map((r) => [String(r.buyer_id), r]));
          json.data.forEach((r) => merged.set(String(r.buyer_id), r));
          nextRows = Array.from(merged.values());
        }
        const rawCount = json.count ?? json.total;
        const count = rawCount === undefined || rawCount === null ? old?.count || 0 : toNum(rawCount);

        let hasMore =
          json.data.length > 0 &&
          (typeof json.hasMore === 'boolean' ? json.hasMore : json.data.length >= BATCH_SIZE);
        let nextPage = pageNum + 1;
        let nextCursor = typeof json.nextCursor === 'string' ? json.nextCursor : '';
        if (keepDeep && old) {
          ({ hasMore, nextPage, nextCursor } = old);
        }

        const value = { rows: nextRows, count, hasMore, nextPage, nextCursor, at: Date.now() };
        cachePut(modeCacheRef.current, bucketKey, value);
        writeSnapshot(bucketKey, value);
        nextPageRef.current = nextPage;
        nextCursorRef.current = nextCursor || '';
        putRows(nextRows);
        setServerHasMore(hasMore);
        setTotalServerCount(count);
        setConnectionBroken(false);
        setFetchError('');
        setAppendError('');
        if (json.legCounts && typeof json.legCounts === 'object') {
          setServerLegCounts({ key: `${buyerId}|${cleanMonth}`, legs: json.legCounts });
        }
        if (Array.isArray(json.months) && json.months.length > 0) setMonths(json.months);
        if (Array.isArray(json.availableMonthKeys)) setServerAvailKeys(json.availableMonthKeys);
      } catch (e) {
        if (e?.name === 'AbortError' || stale()) return;
        if (append) {
          setAppendError('Connection slow or timed out. Tap to load next records.');
        } else {
          setConnectionBroken(true);
          fail('Could not reach the server. Check your connection and tap Retry.');
        }
      } finally {
        if (rid === seqRef.current) {
          if (append) {
            loadingMoreRef.current = false;
            setLoadingMore(false);
          } else {
            inflightRef.current = '';
            setLoading(false);
          }
        }
      }
    },
    [buyerId, monthKey, legFilter, effectiveServerQuery, cacheBucketKey, apiRoot, buildAuthHeaders, onSessionExpired, putRows]
  );

  const triggerLiveAlertCheck = useCallback(async () => {
    if (!buyerId || checkingLive) return;
    setCheckingLive(true);
    setLiveCheckBanner('');
    try {
      const cleanRoot = String(apiRoot || '/api').replace(/\/+$/, '');
      const res = await fetch(`${cleanRoot}/lifelines/live-check/${buyerId}?checkJoinings=1`, {
        method: 'GET',
        headers: buildAuthHeaders(),
        credentials: 'include',
        cache: 'no-store'
      });
      const json = await res.json().catch(() => null);
      await fetchServerAlerts();
      if (json?.sessionExpired) {
        setLiveCheckBanner('RCM portal session expired. Re-sync in Overview to check live.');
      } else {
        const joined = toNum(json?.newJoiningsDetected);
        if (joined > 0) {
          setLiveCheckBanner(`Live check done · ${joined} new joining${joined > 1 ? 's' : ''} detected!`);
        } else if (json?.pvChanged || json?.deltaTriggered) {
          setLiveCheckBanner('Live PV change detected · Updating new bills in real time…');
          setTimeout(() => fetchServerAlerts(), 3500);
        } else {
          setLiveCheckBanner('Live check complete · Your group alerts are up to date.');
        }
      }
      loadMatrix({ pageNum: 1, append: false, silent: true });
    } catch {
      setLiveCheckBanner('Could not complete live check right now.');
    } finally {
      setCheckingLive(false);
    }
  }, [buyerId, checkingLive, apiRoot, buildAuthHeaders, fetchServerAlerts, loadMatrix]);

  const loadMatrixRef = useRef(loadMatrix);
  loadMatrixRef.current = loadMatrix;

  useEffect(() => {
    bucketRef.current = cacheBucketKey;
    inflightRef.current = '';
    setConnectionBroken(false);
    setFetchError('');
    setAppendError('');
    loadingMoreRef.current = false;
    setLoadingMore(false);

    let cached = modeCacheRef.current.get(cacheBucketKey);
    let fromMemory = Boolean(cached);
    if (cached && Date.now() - Number(cached.at || 0) > CACHE_TTL_MS) {
      cached = null;
      fromMemory = false;
    }
    if (!cached) {
      try {
        const snap = JSON.parse(window.localStorage.getItem(SNAP_PREFIX + cacheBucketKey));
        if (snap && Date.now() - Number(snap.at || 0) <= CACHE_TTL_MS) cached = snap;
      } catch {
        /* bad snapshot */
      }
    }
    const hit = Array.isArray(cached?.rows) && cached.rows.length > 0;
    if (hit) cachePut(modeCacheRef.current, cacheBucketKey, cached);
    putRows(hit ? cached.rows : []);
    setTotalServerCount(hit ? cached.count || 0 : 0);
    setServerHasMore(hit ? cached.hasMore !== false : true);
    nextPageRef.current = (hit && Number(cached.nextPage)) || 2;
    nextCursorRef.current = (hit && cached.nextCursor) || '';
    setLoading(!hit);

    /* Always fetch fresh server data when restored from localStorage; skip only on very fresh in-memory hit */
    const fresh = fromMemory && hit && Date.now() - Number(cached.at || 0) < 15000;
    const timer = fresh ? null : setTimeout(() => loadMatrixRef.current?.({ silent: hit }), 120);
    return () => {
      clearTimeout(timer);
      abortRef.current?.abort();
      appendAbortRef.current?.abort();
    };
  }, [cacheBucketKey, putRows]);

  useLayoutEffect(() => {
    const key = `${buyerId}|${monthKey}|${screenMode}|${legFilter}|${searchInput.trim()}`;
    if (resetKeyRef.current !== null && resetKeyRef.current !== key && rootRef.current) {
      findScroller(rootRef.current).scrollTop = 0;
    }
    resetKeyRef.current = key;
  }, [buyerId, monthKey, screenMode, legFilter, searchInput]);

  const lastCrawlPollRef = useRef(0);

  useEffect(() => {
    const wasRunning = prevCrawlRunningRef.current;
    prevCrawlRunningRef.current = crawlRunning;

    const triggerSilentRefresh = (force = false) => {
      const now = Date.now();
      if (!force && now - lastCrawlPollRef.current < 15000) return;
      lastCrawlPollRef.current = now;
      loadMatrixRef.current?.({ pageNum: 1, append: false, silent: true });
      if (now - lastAlertPollRef.current >= 12000) {
        lastAlertPollRef.current = now;
        fetchServerAlertsRef.current?.();
      }
    };

    if (wasRunning && !crawlRunning && buyerId && !connectionBroken) {
      triggerSilentRefresh(true);
    }
    if (!crawlRunning || !buyerId || connectionBroken) return undefined;

    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      triggerSilentRefresh(false);
    }, CRAWL_POLL_MS);
    return () => clearInterval(timer);
  }, [crawlRunning, buyerId, connectionBroken]);

  /* ---------------- months ---------------- */

  const monthOptions = useMemo(() => {
    const set = new Set(
      [
        ...(Array.isArray(availableMonthKeys) ? availableMonthKeys : []),
        ...(Array.isArray(serverAvailKeys) ? serverAvailKeys : []),
        currentMonthKey,
        monthKey
      ]
        .map((k) => String(k || '').replace(/\D/g, '').slice(0, 6))
        .filter((k) => /^\d{6}$/.test(k))
    );
    return [...set]
      .sort()
      .reverse()
      .slice(0, 36)
      .map((key) => ({
        key,
        year: key.slice(0, 4),
        month: key.slice(4, 6),
        short: monthLabel(key, { month: 'short' }),
        label: monthLabel(key),
        tag: key === currentMonthKey ? 'Live' : key > currentMonthKey ? 'Upcoming' : 'Closed'
      }));
  }, [availableMonthKeys, serverAvailKeys, currentMonthKey, monthKey]);

  const selectedIdx = monthOptions.findIndex((o) => o.key === String(monthKey || ''));
  const selectedOpt = selectedIdx >= 0 ? monthOptions[selectedIdx] : null;
  const olderOpt = selectedIdx >= 0 ? monthOptions[selectedIdx + 1] : null;
  const newerOpt = selectedIdx > 0 ? monthOptions[selectedIdx - 1] : null;

  const pickMonth = useCallback(
    (opt) => {
      if (!opt) return;
      setSelectedYear(opt.year);
      setSelectedMonth(opt.month);
      setMonthOpen(false);
    },
    [setSelectedYear, setSelectedMonth]
  );

  const shiftScreenMode = useCallback((delta) => {
    setScreenMode((prev) => {
      const idx = SCREEN_MODES.indexOf(prev);
      return SCREEN_MODES[Math.max(0, Math.min(SCREEN_MODES.length - 1, idx + delta))];
    });
  }, []);

  const primaryMonth = months[0] || '';
  const effectiveMonth = String(monthKey || primaryMonth || '');

  /* ---------------- derived list ---------------- */

  const sourceRows = Array.isArray(searchMatches) ? searchMatches : rows;

  const decorated = useMemo(
    () =>
      sourceRows.map((row) => ({
        row,
        term: isTerminatedRow(row),
        pv: getRowSelectedPv(row, effectiveMonth, primaryMonth, currentMonthKey),
        amt: getRowSelectedAmt(row, effectiveMonth, primaryMonth, currentMonthKey),
        isNew: isNewPurchaserRow(row),
        isRepeat: isRepeatPurchaserRow(row)
      })),
    [sourceRows, effectiveMonth, primaryMonth, currentMonthKey]
  );

  const liveCountsKey = `${buyerId}|${String(monthKey || '').trim()}`;
  const liveLegsMap = serverLegCounts.key === liveCountsKey ? serverLegCounts.legs : null;

  const canonicalTabs = useMemo(() => {
    if (!liveLegsMap) {
      return {
        active: toNum(activeCount),
        inactive: toNum(inactiveCount),
        terminated: toNum(terminatedCount)
      };
    }
    let active = 0;
    let inactive = 0;
    let terminated = 0;
    Object.values(liveLegsMap).forEach((v) => {
      active += toNum(v?.active);
      inactive += toNum(v?.inactive);
      terminated += toNum(v?.terminated);
    });
    return { active, inactive, terminated };
  }, [liveLegsMap, activeCount, inactiveCount, terminatedCount]);

  const legOptions = useMemo(() => {
    const perLegs = directLegs.map((l, i) => {
      const letter = String(l.leg || String.fromCharCode(65 + i)).toUpperCase();
      const officialPv = screenMode === 'active' ? toNum(l.total_leg_subtree_pv ?? l.pv ?? 0) : 0;
      const officialAmt = screenMode === 'active' ? toNum(l.total_leg_repurchase_amt ?? l.repurchase_amt ?? 0) : 0;
      const liveLeg = liveLegsMap ? liveLegsMap[letter] : null;
      const officialCount = liveLeg
        ? toNum(liveLeg[screenMode])
        : screenMode === 'active'
          ? toNum(l.active_purchasers ?? l.active_members ?? 0)
          : screenMode === 'inactive'
            ? toNum(l.inactive_members ?? 0)
            : toNum(l.terminated_members ?? 0);
      return { leg: letter, label: `Leg ${letter}`, count: officialCount, pv: officialPv, amt: officialAmt };
    });

    const legsSumCount = perLegs.reduce((sum, lg) => sum + lg.count, 0);
    const screenTotalCount = liveLegsMap
      ? canonicalTabs[screenMode]
      : screenMode === 'active'
        ? Math.max(toNum(activeCount), legsSumCount)
        : screenMode === 'inactive'
          ? legsSumCount > 0 ? legsSumCount : toNum(inactiveCount)
          : legsSumCount > 0 ? legsSumCount : toNum(terminatedCount);

    return [
      {
        leg: 'all',
        label: 'All legs',
        count: screenTotalCount,
        pv: screenMode === 'active' ? toNum(totalNetworkPv) : 0,
        amt: screenMode === 'active' ? toNum(totalTeamRepurchaseAmt) : 0
      },
      ...perLegs
    ];
  }, [directLegs, liveLegsMap, canonicalTabs, screenMode, activeCount, inactiveCount, terminatedCount, totalNetworkPv, totalTeamRepurchaseAmt]);

  const viewRows = useMemo(() => {
    const q = searchInput.trim().toLowerCase();
    const localSearch = q && !isServerQueryText(q) && !Array.isArray(searchMatches);

    const list = decorated.filter((d) => {
      if (screenMode === 'terminated') {
        if (!d.term) return false;
      } else {
        if (d.term) return false;
        const hasPurchase = d.pv > 0 || d.amt > 0;
        if (screenMode === 'active' ? !hasPurchase : hasPurchase) return false;
      }
      if (legFilter !== 'all' && !matchesLeg(d.row, legFilter)) return false;
      if (localSearch) {
        const r = d.row;
        return `${r.buyer_id} ${r.name || ''} ${r.mobile_no || ''} ${r.district || ''} ${r.leg_type || ''}`
          .toLowerCase()
          .includes(q);
      }
      return true;
    });

    return list.sort((a, b) => {
      if (screenMode === 'active') {
        if (b.pv !== a.pv) return b.pv - a.pv;
        return Number(b.isNew) - Number(a.isNew);
      }
      return collator.compare(a.row.name || '', b.row.name || '');
    });
  }, [decorated, screenMode, legFilter, searchInput, searchMatches]);

  const activeLegOption = useMemo(
    () => legOptions.find((o) => o.leg === legFilter) || legOptions[0],
    [legOptions, legFilter]
  );

  const hasSearch = Boolean(searchInput.trim());
  const showFlags = legFilter === 'all';
  const showTop10Showcase = !hasSearch && screenMode === 'active' && viewRows.length > 0 && viewRows[0].pv > 0;
  const top10Count = useMemo(
    () => (showTop10Showcase ? viewRows.slice(0, 10).filter((d) => d.pv > 0).length : 0),
    [showTop10Showcase, viewRows]
  );

  const loadedCount = rows.length;
  const serverTotalCount =
    totalServerCount > 0 ? totalServerCount : activeLegOption?.count || 0;
  const hasMoreFromServer = serverHasMore && !connectionBroken && !hasSearch && rows.length > 0;

  const loadNextPage = useCallback(() => {
    if (loading || loadingMoreRef.current || connectionBroken || !hasMoreFromServer) return;
    loadingMoreRef.current = true;
    setAppendError('');
    loadMatrix({ pageNum: nextPageRef.current, cursor: nextCursorRef.current, append: true });
  }, [loading, connectionBroken, hasMoreFromServer, loadMatrix]);

  useEffect(() => {
    if (!hasMoreFromServer || connectionBroken || appendError || loadingMore) return undefined;
    const node = sentinelRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return undefined;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && !loadingMoreRef.current) loadNextPage();
      },
      { rootMargin: '600px 0px' }
    );
    obs.observe(node);
    return () => obs.disconnect();
  }, [hasMoreFromServer, connectionBroken, appendError, loadingMore, loadNextPage, viewRows.length]);

  const totals = useMemo(() => {
    if (hasSearch) {
      let pv = 0;
      let amt = 0;
      for (const d of viewRows) {
        pv += d.pv;
        amt += d.amt;
      }
      return { pv, amt, buyers: viewRows.length };
    }
    if (activeLegOption) return { pv: activeLegOption.pv, amt: activeLegOption.amt, buyers: activeLegOption.count };
    return { pv: 0, amt: 0, buyers: viewRows.length };
  }, [viewRows, hasSearch, activeLegOption]);

  /* ---------------- touch swipe between tabs ---------------- */

  const onTouchStart = (e) => {
    if (!e.touches?.[0]) return;
    swipeRef.current = { x: e.touches[0].clientX, y: e.touches[0].clientY, active: true };
  };

  const onTouchEnd = (e) => {
    const s = swipeRef.current;
    if (!s.active || !e.changedTouches?.[0]) return;
    s.active = false;
    const dx = e.changedTouches[0].clientX - s.x;
    const dy = e.changedTouches[0].clientY - s.y;
    if (Math.abs(dx) >= 64 && Math.abs(dx) > Math.abs(dy) * 1.5) shiftScreenMode(dx < 0 ? 1 : -1);
  };

  /* ---------------- render ---------------- */

  const modeMeta = {
    active: { title: 'Active purchasers', sub: 'Members who purchased this month', count: canonicalTabs.active },
    inactive: { title: 'Inactive members', sub: 'No purchase this month', count: canonicalTabs.inactive },
    terminated: { title: 'Terminated members', sub: 'Accounts no longer active', count: canonicalTabs.terminated }
  }[screenMode];

  const selectedLabel = selectedOpt ? selectedOpt.label : formatMonthKeyLabel(monthKey);
  const selectedTag = selectedOpt?.tag || '';
  const badgeText = unreadCount > 99 ? '99+' : String(unreadCount);

  return (
    <div ref={rootRef} className="ll-card ll-sec rp-root" style={{ marginTop: 0 }}>
      <header className="rp-head">
        <h3>{modeMeta.title}</h3>
        <p>{modeMeta.sub}</p>
      </header>

      <div className="rp-seg" role="tablist" aria-label="Report view" style={{ '--i': SCREEN_MODES.indexOf(screenMode) }}>
        <span className="rp-seg-thumb" aria-hidden="true" />
        {[
          { id: 'active', label: 'Active', icon: UserCheck, count: canonicalTabs.active },
          { id: 'inactive', label: 'Inactive', icon: UserX, count: canonicalTabs.inactive },
          { id: 'terminated', label: 'Terminated', icon: ShieldAlert, count: canonicalTabs.terminated }
        ].map((t) => {
          const Icon = t.icon;
          return (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={screenMode === t.id}
              aria-label={`${t.label} ${formatNumber(t.count)}`}
              className={`rp-seg-tab ${t.id}${screenMode === t.id ? ' on' : ''}`}
              onClick={() => setScreenMode(t.id)}
            >
              {screenMode === t.id && (
                <span key={`cnt-${t.id}`} className="rp-seg-count" aria-hidden="true">
                  {formatNumber(t.count)}
                </span>
              )}
              <Icon size={15} />
              <span>{t.label}</span>
            </button>
          );
        })}
      </div>

      <div className="rp-toolbar">
        <div className="rp-monthctl">
          <button
            type="button"
            className="rp-step"
            disabled={!olderOpt}
            onClick={() => pickMonth(olderOpt)}
            aria-label="Previous month"
          >
            <ChevronLeft size={17} />
          </button>
          <button
            type="button"
            className="rp-monthbtn"
            onClick={() => setMonthOpen(true)}
            aria-haspopup="dialog"
            aria-expanded={monthOpen}
          >
            <Calendar size={15} />
            <b>{selectedLabel}</b>
            {selectedTag && <span className={`rp-tag t-${selectedTag.toLowerCase()}`}>{selectedTag}</span>}
            <ChevronDown size={15} className="rp-caret" />
          </button>
          <button
            type="button"
            className="rp-step"
            disabled={!newerOpt}
            onClick={() => pickMonth(newerOpt)}
            aria-label="Next month"
          >
            <ChevronRight size={17} />
          </button>
        </div>

        <button
          type="button"
          className={`rp-bell${unreadCount > 0 ? ' has-unread' : ''}`}
          onClick={openNotifCenter}
          aria-label={unreadCount > 0 ? `${unreadCount} new group alerts` : 'Group alerts'}
          title="Group alerts"
        >
          <Bell size={18} />
          {unreadCount > 0 && <span className="rp-bell-badge">{badgeText}</span>}
        </button>
      </div>

      <LegStrip
        options={legOptions}
        value={legFilter}
        onChange={setLegFilter}
        formatNumber={formatNumber}
      />

      <div className="rp-search">
        <Search size={16} />
        <input
          type="search"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          placeholder="Search by name, ID, mobile or district"
          aria-label="Search members"
        />
        {searchInput && (
          <button type="button" className="rp-search-x" onClick={() => setSearchInput('')} aria-label="Clear search">
            <X size={14} />
          </button>
        )}
      </div>

      <div className="rp-sum">
        <div className="rp-sc hero" title={`${formatNumber(totals.pv)} PV`}>
          <span className="k">Total PV · {formatMonthKeyLabel(monthKey)}</span>
          <span className="v">{formatCompactIndian(totals.pv, { compactFrom: 1e7 })}</span>
        </div>
        <div className="rp-sc">
          <span className="k">
            {screenMode === 'active' ? 'Active buyers' : screenMode === 'inactive' ? 'Inactive' : 'Terminated'}
          </span>
          <span className="v">{formatNumber(totals.buyers)}</span>
        </div>
        <div className="rp-sc" title={`₹ ${formatNumber(totals.amt)}`}>
          <span className="k">Total purchase</span>
          <span className="v">₹ {formatCompactIndian(totals.amt, { compactFrom: 1e7 })}</span>
        </div>
      </div>

      <p role="status" style={{ margin: '8px 0', fontSize: 12, opacity: 0.75 }}>
        {hasSearch
          ? `${formatNumber(viewRows.length)} matches`
          : `Showing ${formatNumber(viewRows.length)} of ${formatNumber(serverTotalCount)} · ${legFilter === 'all' ? 'All Legs' : `Leg ${String(legFilter).toUpperCase()} Team`}`}
      </p>

      <div className="rp-list" onTouchStart={onTouchStart} onTouchEnd={onTouchEnd}>
        {(loading || searchingTree) && viewRows.length === 0 ? (
          <div className="rp-empty">
            <span className="rp-spin" />
            <p>{searchingTree ? 'Searching your whole group…' : 'Loading records…'}</p>
          </div>
        ) : fetchError && viewRows.length === 0 ? (
          <div className="rp-empty err">
            <span className="rp-empty-ic">
              <WifiOff size={22} />
            </span>
            <p>{fetchError}</p>
            <button
              type="button"
              className="rp-btn primary"
              onClick={() => {
                setConnectionBroken(false);
                loadMatrix({ pageNum: 1, append: false, silent: false });
              }}
            >
              Retry
            </button>
          </div>
        ) : viewRows.length > 0 ? (
          <>
            {showTop10Showcase && top10Count > 0 && (
              <div className="rp-top10-banner" aria-label={`Top ${top10Count} Purchasers`}>
                <span className="rp-top10-banner-ic">
                  <Trophy size={13} />
                </span>
                <span className="rp-top10-banner-title">Top {top10Count} Purchasers</span>
                <span className="rp-top10-banner-sub">
                  {legFilter === 'all' ? 'Highest in Group' : `Highest in Leg ${legFilter}`}
                </span>
              </div>
            )}

            <VirtualRows
              items={viewRows}
              renderItem={(item, i) => (
                <>
                  {showTop10Showcase && i === 10 && (
                    <div className="rp-rest-divider" aria-hidden="true">
                      <span>
                        All Purchasers · 11+
                        {totals.buyers > 10 ? ` (${formatNumber(totals.buyers - 10)})` : ''}
                      </span>
                    </div>
                  )}
                  <Row
                    item={item}
                    rank={i + 1}
                    screenMode={screenMode}
                    showFlag={showFlags}
                    isTop10={showTop10Showcase && i < 10 && item.pv > 0}
                    onOpen={onOpenMember}
                    formatNumber={formatNumber}
                    formatCompactIndian={formatCompactIndian}
                  />
                </>
              )}
            />

            {hasMoreFromServer && (
              <div ref={sentinelRef} className="rp-more" aria-live="polite">
                {appendError ? (
                  <button type="button" className="rp-retry" onClick={loadNextPage}>
                    {appendError} ({formatNumber(loadedCount)}/{formatNumber(serverTotalCount)})
                  </button>
                ) : (
                  <>
                    {loadingMore && <span className="rp-spin sm" />}
                    <span>
                      Loaded {formatNumber(loadedCount)} of {formatNumber(serverTotalCount)}
                    </span>
                    {!loadingMore && (
                      <button type="button" className="rp-retry" onClick={loadNextPage} style={{ marginLeft: 8 }}>
                        Load more
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
            {!hasMoreFromServer && viewRows.length > BATCH_SIZE && (
              <div className="rp-more done">All {formatNumber(viewRows.length)} records shown</div>
            )}
          </>
        ) : (
          <div className="rp-empty">
            <p>
              {crawlRunning
                ? 'Your group is still updating…'
                : `No records in ${legFilter === 'all' ? 'any leg' : `Leg ${legFilter}`} for ${formatMonthKeyLabel(monthKey)}.`}
            </p>
          </div>
        )}
      </div>

      <MonthSheet
        open={monthOpen}
        options={monthOptions}
        selectedKey={String(monthKey || '')}
        onPick={pickMonth}
        onClose={closeMonth}
      />

      <NotificationCenter
        open={notifOpen}
        items={savedNotifs}
        checkingLive={checkingLive}
        liveCheckBanner={liveCheckBanner}
        onCheckLive={triggerLiveAlertCheck}
        onClose={closeNotif}
        onOpenMember={onOpenMember}
        onMarkAllRead={markAllRead}
        onClear={clearNotifs}
        formatNumber={formatNumber}
        formatCompactIndian={formatCompactIndian}
      />
    </div>
  );
}