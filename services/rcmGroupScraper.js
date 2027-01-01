'use strict';
/* rcm-patch-v3 */
/* rcm-patch-v1 */

/**
 * rcmGroupScraper.js  (hardened build)
 * Priority 3-Pass Delta Sync + Atomic Per-Owner Branch Checkpoints + Mid-Crawl Live Streaming.
 *
 * Fixes in this build:
 *  - 2-step PV drop verification (no Math.max stale PV; returns/cancellations are applied once confirmed).
 *  - rcm_active_view + rcm_sync_state.buyers finalized in ONE transaction; stale/zero-PV buyers are removed.
 *  - Branch checkpoint counter bug fixed (self-amt item decremented the wrong node).
 *  - Per-session 401/403 handling (no more global 30m pause from a single user's bad session);
 *    local network errors are retried and never counted against the portal.
 *  - Global crawl semaphore, bounded TTL caches, heap-based work queue, writer backpressure,
 *    explicit event-loop yielding, iterative nested-set rebuild.
 * All exported names/signatures are unchanged.
 */

const axios = require('axios');
const portalGovernor = require('./portalGovernor');
const isPortalStop = (m) => m === 'PORTAL_PAUSED' || m === 'PORTAL_BLOCKED';
let models = {};
try {
  models = require('../models');
} catch (e) {
  console.warn('[MODEL LOAD NOTICE]:', e.message);
}

const { DownlineNode, MemberMonthlySnapshot, RcmIdentity, RcmMonthlyTurnoverHistory, sequelize } = models;
const { mirrorAvatarToCloudinary, sanitizePhotoUrl } = require('./rcmAvatarService');

let invalidateTreeCache = null;

const RETRYABLE_DB_RE =
  /ECONNRESET|ETIMEDOUT|EPIPE|PROTOCOL_CONNECTION_LOST|Connection lost|Deadlock|Lock wait timeout|Write conflict|9007|8028|1213|1205/i;

const dbRetry =
  typeof models.withDbRetry === 'function'
    ? models.withDbRetry
    : async (fn, retries = 3, baseDelayMs = 300) => {
        let lastErr;
        for (let attempt = 1; attempt <= retries; attempt++) {
          try {
            return await fn();
          } catch (err) {
            lastErr = err;
            const msg = `${err?.code || ''} ${err?.message || ''}`;
            if (!RETRYABLE_DB_RE.test(msg) || attempt === retries) {
              throw err;
            }
            await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, attempt - 1) + Math.random() * 150));
          }
        }
        throw lastErr;
      };

let alertService = null;
try {
  alertService = require('./rcmAlertService');
} catch (e) {
  console.warn('[ALERT SERVICE NOTICE]:', e.message);
}

let activeView = null;
try {
  activeView = require('./rcmActiveView');
} catch (e) {
  console.warn('[ACTIVE VIEW NOTICE]:', e.message);
}

const ECOM_BASE = 'https://ecomapi.rcmworld.com/api';
const DOWNLINE_API_URL = `${ECOM_BASE}/user/profile/get-distributor-downline`;
const DIST_INFO_URL = `${ECOM_BASE}/user/profile/get-distributor-info`;
const PERSONAL_INFO_URL = `${ECOM_BASE}/user/profile/get-personal-info`;
const USER_DATA_URL = `${ECOM_BASE}/user/cart/user-data`;

const envNum = (key, fallback) => {
  const raw = process.env[key];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
};

const CRAWL_CONCURRENCY = Math.max(1, Math.min(5, envNum('RCM_CRAWL_CONCURRENCY', 3)));
const NODE_DELAY_MIN_MS = Math.max(50, envNum('RCM_NODE_DELAY_MIN_MS', 80));
const NODE_DELAY_MAX_MS = Math.max(NODE_DELAY_MIN_MS, envNum('RCM_NODE_DELAY_MAX_MS', 200));
const FETCH_TRIES = Math.max(1, Math.min(5, envNum('RCM_FETCH_TRIES', 3)));
const BACKOFF_STEP_MS = Math.max(250, envNum('RCM_BACKOFF_STEP_MS', 600));

const GAP_START_MS = Math.max(60, envNum('RCM_GAP_START_MS', 110));
const GAP_MIN_MS = Math.max(50, envNum('RCM_GAP_MIN_MS', 70));
const GAP_MAX_MS = Math.max(1000, envNum('RCM_GAP_MAX_MS', 3500));
const SKELETON_WORKERS = Math.max(1, Math.min(6, envNum('RCM_SKELETON_WORKERS', 4)));
const PV_PAGE_SIZE = Math.max(10, Math.min(50, envNum('RCM_PV_PAGE_SIZE', 25)));
const MAX_PV_PAGES = Math.max(100, envNum('RCM_MAX_PV_PAGES', 5000));
const MONEY_EPS = 0.05;
const DELTA_SCAN_LIMIT = Math.max(100, Math.min(3000, envNum('RCM_DELTA_SCAN_LIMIT', 800)));

const STREAM_BATCH_SIZE = 25;
const STREAM_FLUSH_MS = 1000;
const COUNT_REFRESH_MS = 1500;
const FULL_RECONCILE_INTERVAL_MS = 24 * 60 * 60 * 1000;

const MAX_VIEW_ROWS = Math.max(1000, envNum('RCM_MAX_VIEW_ROWS', 25000));
const MAX_RATIOS = Math.max(100, envNum('RCM_MAX_RATIOS', 2000));
const MAX_NESTED_SET_NODES = Math.max(5000, envNum('RCM_MAX_NESTED_SET_NODES', 150000));
const MAX_SKELETON_MS = Math.max(15000, envNum('RCM_MAX_SKELETON_MS', 600000));
const MAX_STRUCTURE_MS = Math.max(15000, envNum('RCM_MAX_STRUCTURE_MS', 240000));
const MAX_ACTIVE_CRAWL_ENTRIES = 2000;
const MAX_CONCURRENT_CRAWLS = Math.max(1, Math.min(6, envNum('RCM_MAX_CONCURRENT_CRAWLS', 2)));
const WRITER_CONCURRENCY = Math.max(1, Math.min(6, envNum('RCM_WRITER_CONCURRENCY', 3)));
const WRITER_MAX_QUEUE = Math.max(100, envNum('RCM_WRITER_MAX_QUEUE', 400));

const activeCrawls = new Map();

// ---------------------------------------------------------------------------
// Small utilities: TTL cache (bounded), event-loop yield, max-heap, crawl semaphore
// ---------------------------------------------------------------------------
class TtlCache {
  constructor(max = 5000) {
    this.max = max;
    this.m = new Map();
  }
  get(k) {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (e.exp <= Date.now()) {
      this.m.delete(k);
      return undefined;
    }
    return e.v;
  }
  set(k, v, ttlMs) {
    if (this.m.size >= this.max) {
      this.sweep();
      while (this.m.size >= this.max) this.m.delete(this.m.keys().next().value);
    }
    this.m.delete(k);
    this.m.set(k, { v, exp: Date.now() + ttlMs });
  }
  sweep() {
    const now = Date.now();
    for (const [k, e] of this.m) if (e.exp <= now) this.m.delete(k);
  }
}

const yieldLoop = () => new Promise((resolve) => setImmediate(resolve));

class MaxHeap {
  constructor() {
    this.a = [];
  }
  get length() {
    return this.a.length;
  }
  _s(i) {
    const x = this.a[i];
    return x.priorityScore ?? (x.type === 'amt' ? 1e12 + (x.selfPv || 0) : x.groupPv || 0);
  }
  push(...items) {
    for (const it of items) {
      this.a.push(it);
      let i = this.a.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (this._s(i) <= this._s(p)) break;
        [this.a[i], this.a[p]] = [this.a[p], this.a[i]];
        i = p;
      }
    }
  }
  pop() {
    const a = this.a;
    if (!a.length) return null;
    const top = a[0];
    const last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      const n = a.length;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let mx = i;
        if (l < n && this._s(l) > this._s(mx)) mx = l;
        if (r < n && this._s(r) > this._s(mx)) mx = r;
        if (mx === i) break;
        [a[i], a[mx]] = [a[mx], a[i]];
        i = mx;
      }
    }
    return top;
  }
}

let runningCrawls = 0;
const crawlWaiters = [];
async function acquireCrawlSlot() {
  if (runningCrawls < MAX_CONCURRENT_CRAWLS) {
    runningCrawls += 1;
    return;
  }
  await new Promise((resolve) => crawlWaiters.push(resolve)); // slot handed over, counter unchanged
}
function releaseCrawlSlot() {
  const next = crawlWaiters.shift();
  if (next) next();
  else runningCrawls = Math.max(0, runningCrawls - 1);
}

function setCacheInvalidator(fn) { invalidateTreeCache = typeof fn === 'function' ? fn : null; }
function triggerCacheRefresh(rootId) { try { if (typeof invalidateTreeCache === 'function') invalidateTreeCache(String(rootId)); } catch {} }

function pruneFinishedCrawls() {
  if (activeCrawls.size <= MAX_ACTIVE_CRAWL_ENTRIES) return;
  const now = Date.now();
  for (const [key, val] of activeCrawls.entries()) {
    if (!val.running && val.finishedAt && now - new Date(val.finishedAt).getTime() > 15 * 60 * 1000) {
      activeCrawls.delete(key);
    }
    if (activeCrawls.size <= MAX_ACTIVE_CRAWL_ENTRIES) break;
  }
}

const parseNum = (v) => {
  if (v === null || v === undefined) return 0;
  const cleaned = String(v).replace(/,/g, '').trim();
  const num = parseFloat(cleaned);
  return Number.isNaN(num) ? 0 : num;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const randomBetween = (min, max) => Math.floor(min + Math.random() * (max - min + 1));
const jitter = (max = 200) => randomBetween(0, Math.max(0, max));
const round2 = (n) => Math.round(n * 100) / 100;
const round1 = (n) => Math.round(n * 10) / 10;
const legLabel = (i) => (i < 26 ? String.fromCharCode(65 + i) : `L${i + 1}`);

function getIstCalendarParts(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(d);
    const year = Number(parts.find((p) => p.type === 'year')?.value);
    const month = Number(parts.find((p) => p.type === 'month')?.value);
    const day = Number(parts.find((p) => p.type === 'day')?.value);
    if (year && month && day) {
      return {
        year,
        month,
        day,
        monthKey: `${year}${String(month).padStart(2, '0')}`,
        isoDate: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
      };
    }
  } catch {}
  const ist = new Date(d.getTime() + 19800000);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth() + 1;
  const day = ist.getUTCDate();
  return {
    year,
    month,
    day,
    monthKey: `${year}${String(month).padStart(2, '0')}`,
    isoDate: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
  };
}

function buildMonthKey(month, year) {
  const ist = getIstCalendarParts(new Date());
  const m = Number(month) || ist.month;
  const y = Number(year) || ist.year;
  return `${y}${String(m).padStart(2, '0')}`;
}

function getPrevMonthKey(currentMonthKey) {
  const clean = String(currentMonthKey || '').replace('-', '').trim();
  if (!/^\d{6}$/.test(clean)) {
    const ist = getIstCalendarParts(new Date());
    const prev = new Date(Date.UTC(ist.year, ist.month - 2, 1));
    return `${prev.getUTCFullYear()}${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
  }
  const y = parseInt(clean.slice(0, 4), 10);
  const m = parseInt(clean.slice(4, 6), 10);
  const prev = new Date(Date.UTC(y, m - 2, 1));
  return `${prev.getUTCFullYear()}${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Portal throttle + circuit breaker
// 401/403 are per-session. Only an IP-level pattern (3 different sessions in 60s) or 429 opens the
// global circuit. Local network errors (status 0) are retried but never counted against the portal.
// ---------------------------------------------------------------------------
let gapMs = GAP_START_MS;
let okStreak = 0;
let nextRequestSlot = 0;
let consecutivePortalErrors = 0;
let portalCircuitOpenUntil = 0;
let portalBackoffStep = 0;
const PORTAL_BACKOFF_STEPS_MS = [90 * 1000, 3 * 60 * 1000, 10 * 60 * 1000, 15 * 60 * 1000];
const recent403 = new Map();
const sessionKeyOf = (s) => String(s?.buyerId || s?.distNo || s?.token || 'anon').slice(0, 40);

function isPortalCircuitOpen() {
  return Date.now() < portalCircuitOpenUntil;
}

function notePortalStatus(status, session = null) {
  if (status === 401 || status === 0) return;
  if (status === 403) {
    const now = Date.now();
    recent403.set(sessionKeyOf(session), now);
    for (const [k, t] of recent403) if (now - t > 60000) recent403.delete(k);
    if (recent403.size >= 3) {
      portalCircuitOpenUntil = now + 30 * 60 * 1000;
      console.warn('[RCM RISK SHIELD] 403 across multiple sessions -> HARD PAUSE 30m');
    }
    return;
  }
  if (status === 429) {
    portalCircuitOpenUntil = Date.now() + 5 * 60 * 1000;
    gapMs = Math.min(GAP_MAX_MS, Math.max(gapMs * 2, 250));
    okStreak = 0;
    console.warn('[RCM RISK SHIELD] 429 -> pause 5m');
    return;
  }
  if (status >= 500) {
    consecutivePortalErrors += 1;
    gapMs = Math.min(GAP_MAX_MS, Math.max(gapMs * 2, 250));
    okStreak = 0;
    if (consecutivePortalErrors >= 4) {
      const pauseMs = PORTAL_BACKOFF_STEPS_MS[Math.min(portalBackoffStep, PORTAL_BACKOFF_STEPS_MS.length - 1)];
      portalBackoffStep = Math.min(portalBackoffStep + 1, PORTAL_BACKOFF_STEPS_MS.length - 1);
      portalCircuitOpenUntil = Date.now() + pauseMs;
      console.warn('[RCM RISK SHIELD] Backoff pause ' + Math.round(pauseMs / 1000) + 's (status:', status, ', streak:', consecutivePortalErrors, ')');
    }
    return;
  }
  if (status === 200) {
    consecutivePortalErrors = 0;
    portalBackoffStep = 0;
    okStreak += 1;
    if (okStreak >= 40) {
      okStreak = 0;
      gapMs = Math.max(GAP_MIN_MS, Math.floor(gapMs * 0.85));
    }
  }
}

async function throttle() {
  const now = Date.now();
  const slot = Math.max(now, nextRequestSlot);
  nextRequestSlot = slot + gapMs + jitter(Math.floor(gapMs * 0.3));
  const wait = slot - now;
  if (wait > 0) await sleep(wait);
}

// ---------------------------------------------------------------------------
// Per-Owner Atomic Branch Checkpoints & Member State Loaders
// ---------------------------------------------------------------------------
async function ensureUpgradeSchemaReady() {
  if (alertService && typeof alertService.ensureLifelineUpgradeSchema === 'function') {
    await alertService.ensureLifelineUpgradeSchema().catch(() => {});
  }
}

async function loadOwnerBranchCheckpoints(ownerId, monthKey) {
  const map = new Map();
  if (!sequelize) return map;
  await ensureUpgradeSchemaReady();
  const rows = await dbRetry(
    () =>
      sequelize.query(
        'SELECT CAST(node_id AS CHAR) AS node_id, group_pv, member_cnt, committed_at FROM rcm_branch_ckpt WHERE owner_id = :owner AND month_key = :monthKey',
        {
          replacements: { owner: Number(ownerId), monthKey: String(monthKey) },
          type: sequelize.QueryTypes.SELECT
        }
      ),
    2,
    200
  ).catch(() => []);

  for (const r of rows || []) {
    map.set(String(r.node_id), {
      groupPv: parseNum(r.group_pv),
      memberCnt: Number(r.member_cnt || 0),
      committedAt: r.committed_at ? new Date(r.committed_at).getTime() : 0
    });
  }
  return map;
}

async function commitBranchCheckpoint(ownerId, monthKey, nodeId, { groupPv = null, memberCnt = null } = {}) {
  if (!sequelize) return false;
  const owner = Number(ownerId);
  const node = Number(nodeId);
  if (!owner || !node) return false;

  const hasPv = groupPv !== null && groupPv !== undefined && Number.isFinite(Number(groupPv));
  const hasCnt = memberCnt !== null && memberCnt !== undefined && Number.isFinite(Number(memberCnt));
  if (!hasPv && !hasCnt) return false;

  const now = new Date();
  await dbRetry(
    () =>
      sequelize.query(
        `INSERT INTO rcm_branch_ckpt (owner_id, month_key, node_id, group_pv, member_cnt, committed_at)
         VALUES (:owner, :monthKey, :node, :groupPv, :memberCnt, :now)
         ON DUPLICATE KEY UPDATE
           group_pv = IF(:hasPv = 1, VALUES(group_pv), group_pv),
           member_cnt = IF(:hasCnt = 1, VALUES(member_cnt), member_cnt),
           committed_at = VALUES(committed_at)`,
        {
          replacements: {
            owner,
            monthKey: String(monthKey),
            node,
            groupPv: hasPv ? round2(groupPv) : 0,
            memberCnt: hasCnt ? Math.max(0, Math.floor(Number(memberCnt))) : 0,
            hasPv: hasPv ? 1 : 0,
            hasCnt: hasCnt ? 1 : 0,
            now
          }
        }
      ),
    2,
    200
  ).catch(() => {});
  return true;
}

async function loadOwnerMemberStateMap(ownerId, monthKey) {
  const map = new Map();
  if (!sequelize) return map;
  await ensureUpgradeSchemaReady();
  const rows = await dbRetry(
    () =>
      sequelize.query(
        `SELECT CAST(buyer_id AS CHAR) AS buyer_id, last_pv, last_amt, last_state,
                purchase_count, first_purchase_at, last_purchase_at, reactivated_at
           FROM rcm_member_state
          WHERE owner_id = :owner AND month_key = :monthKey`,
        {
          replacements: { owner: Number(ownerId), monthKey: String(monthKey) },
          type: sequelize.QueryTypes.SELECT
        }
      ),
    2,
    200
  ).catch(() => []);

  for (const r of rows || []) {
    map.set(String(r.buyer_id), {
      lastPv: parseNum(r.last_pv),
      lastAmt: parseNum(r.last_amt),
      lastState: String(r.last_state || 'I').toUpperCase(),
      purchaseCount: Number(r.purchase_count || 0),
      firstPurchaseAt: r.first_purchase_at || null,
      lastPurchaseAt: r.last_purchase_at || null,
      reactivatedAt: r.reactivated_at || null
    });
  }
  return map;
}

// ---------------------------------------------------------------------------
// Automatic Month-Rollover Guard (IST-aligned)
// ---------------------------------------------------------------------------
let lastRolloverVerifiedMonth = null;
let rolloverInFlight = null;
let rolloverInFlightKey = null;
let monthKeyColumnReady = false;

async function ensureMonthRolloverReset(currentMonthKey, { force = false } = {}) {
  const cleanKey = String(currentMonthKey || '').replace('-', '').trim() || getIstCalendarParts().monthKey;

  if (!sequelize) return { resetCount: 0, monthKey: cleanKey, skipped: true };
  if (!force && lastRolloverVerifiedMonth === cleanKey) {
    return { resetCount: 0, monthKey: cleanKey, skipped: true };
  }
  if (rolloverInFlight && rolloverInFlightKey === cleanKey) return rolloverInFlight;

  rolloverInFlightKey = cleanKey;
  rolloverInFlight = (async () => {
    try {
      let desc = await dbRetry(
        () => sequelize.getQueryInterface().describeTable('rcm_downline_nodes'),
        2,
        250
      );

      let justAddedMonthKey = false;
      if (!desc || !desc.month_key) {
        await dbRetry(
          () => sequelize.query('ALTER TABLE rcm_downline_nodes ADD COLUMN month_key VARCHAR(10) NULL'),
          2,
          250
        );
        justAddedMonthKey = true;
        desc = await dbRetry(
          () => sequelize.getQueryInterface().describeTable('rcm_downline_nodes'),
          2,
          250
        );
      }
      monthKeyColumnReady = Boolean(desc && desc.month_key);

      const pvCols = ['current_pv', 'self_pv', 'repurchase_amt', 'purchase_amt', 'total_group_pv']
        .filter((col) => Boolean(desc[col]));

      if (pvCols.length === 0) {
        lastRolloverVerifiedMonth = cleanKey;
        return { resetCount: 0, monthKey: cleanKey, skipped: true };
      }

      const tsCol = desc.last_synced_at ? 'last_synced_at' : (desc.updated_at ? 'updated_at' : null);
      const monthStart = `${cleanKey.slice(0, 4)}-${cleanKey.slice(4, 6)}-01 00:00:00`;
      const nonZeroExpr = pvCols.map((c) => `COALESCE(\`${c}\`, 0) > 0`).join(' OR ');
      const staleCond = (justAddedMonthKey || force || !tsCol)
        ? '(month_key IS NULL OR month_key < :cleanKey)'
        : `((month_key IS NOT NULL AND month_key < :cleanKey) OR (month_key IS NULL AND (\`${tsCol}\` IS NULL OR \`${tsCol}\` < :monthStart)))`;
      const staleWhere = `${staleCond} AND (${nonZeroExpr})`;

      const countRows = await dbRetry(
        () =>
          sequelize.query(
            `SELECT COUNT(*) AS cnt FROM rcm_downline_nodes WHERE ${staleWhere}`,
            { replacements: { cleanKey, monthStart }, type: sequelize.QueryTypes.SELECT }
          ),
        2,
        250
      );
      const staleCount = Number(countRows?.[0]?.cnt || 0);
      if (staleCount === 0) {
        lastRolloverVerifiedMonth = cleanKey;
        return { resetCount: 0, monthKey: cleanKey, skipped: false };
      }

      const prevMonthKey = getPrevMonthKey(cleanKey);
      const prevDashed = `${prevMonthKey.slice(0, 4)}-${prevMonthKey.slice(4, 6)}`;
      const snapCheck = await dbRetry(
        () =>
          sequelize.query(
            'SELECT COUNT(*) AS cnt FROM rcm_member_monthly_snapshots WHERE month_key IN (:prevMonthKey, :prevDashed)',
            { replacements: { prevMonthKey, prevDashed }, type: sequelize.QueryTypes.SELECT }
          ),
        2,
        250
      ).catch(() => [{ cnt: 0 }]);

      let snapshotLocked = Number(snapCheck?.[0]?.cnt || 0) > 0;
      if (!snapshotLocked && !force) {
        console.warn(`[MONTH ROLLOVER GUARD] Snapshot for ${prevMonthKey} not found yet. Locking ${prevMonthKey} before resetting ${cleanKey}...`);
        try {
          const closingCron = require('./closingCronService');
          if (closingCron && typeof closingCron.runMonthEndClosingJob === 'function') {
            await closingCron.runMonthEndClosingJob({
              monthKeyOverride: prevMonthKey,
              skipLiveRefresh: true,
              reason: 'auto-pre-rollover-guard'
            });
            snapshotLocked = true;
          }
        } catch (lockErr) {
          console.error(`[MONTH ROLLOVER ABORT] Could not lock ${prevMonthKey} before reset:`, lockErr.message);
          return { resetCount: 0, monthKey: cleanKey, prevMonthKey, snapshotLocked: false, aborted: true };
        }
      }

      const setExpr = [
        ...pvCols.map((c) => `\`${c}\` = 0`),
        '`month_key` = :cleanKey'
      ].join(', ');

      let totalReset = 0;
      const BATCH_LIMIT = 2000;
      for (let loop = 0; loop < 500; loop += 1) {
        const [meta] = await dbRetry(
          () =>
            sequelize.query(
              `UPDATE rcm_downline_nodes SET ${setExpr} WHERE ${staleWhere} LIMIT ${BATCH_LIMIT}`,
              { replacements: { cleanKey, monthStart } }
            ),
          3,
          300
        );
        const affected = Number(meta?.affectedRows ?? meta?.changedRows ?? 0);
        totalReset += affected;
        if (affected < BATCH_LIMIT) break;
        await sleep(50);
      }

      lastRolloverVerifiedMonth = cleanKey;
      console.log(`✅ [MONTH ROLLOVER] Reset ${totalReset} stale previous-month nodes to 0 for ${cleanKey} (previous month ${prevMonthKey} locked: ${snapshotLocked}).`);
      return { resetCount: totalReset, monthKey: cleanKey, prevMonthKey, snapshotLocked };
    } catch (err) {
      console.warn('[MONTH ROLLOVER WARN]:', err.message);
      return { resetCount: 0, monthKey: cleanKey, error: err.message };
    } finally {
      rolloverInFlight = null;
      rolloverInFlightKey = null;
    }
  })();

  return rolloverInFlight;
}

// ---------------------------------------------------------------------------
// One-time safe schema check for is_baseline & discovered_at
// ---------------------------------------------------------------------------
let discoveryColumnsReady = false;
let discoveryColumnsChecked = false;

async function ensureDiscoveryColumns() {
  if (discoveryColumnsChecked) return discoveryColumnsReady;
  discoveryColumnsChecked = true;
  if (!sequelize) return false;
  try {
    const desc = await dbRetry(() => sequelize.getQueryInterface().describeTable('rcm_downline_nodes'), 2, 250);
    if (!desc.is_baseline) {
      await dbRetry(
        () => sequelize.query('ALTER TABLE rcm_downline_nodes ADD COLUMN is_baseline TINYINT(1) NOT NULL DEFAULT 1'),
        2,
        250
      ).catch(() => {});
    }
    if (!desc.discovered_at) {
      await dbRetry(
        () => sequelize.query('ALTER TABLE rcm_downline_nodes ADD COLUMN discovered_at DATETIME NULL'),
        2,
        250
      ).catch(() => {});
    }
    if (desc.month_key) {
      monthKeyColumnReady = true;
    }
    discoveryColumnsReady = true;
  } catch (err) {
    console.warn('[DISCOVERY COLUMNS NOTICE]:', err.message);
    discoveryColumnsReady = false;
  }
  return discoveryColumnsReady;
}

async function stampDiscoveryFlags(buyerId, { isBaseline, discoveredAt }) {
  if (!sequelize || !discoveryColumnsReady) return;
  try {
    await dbRetry(
      () =>
        sequelize.query(
          `UPDATE rcm_downline_nodes
              SET is_baseline = :isBaseline,
                  discovered_at = COALESCE(discovered_at, :discoveredAt)
            WHERE buyer_id = :buyerId`,
          {
            replacements: {
              isBaseline: isBaseline ? 1 : 0,
              discoveredAt: discoveredAt || new Date(),
              buyerId: String(buyerId)
            }
          }
        ),
      2,
      200
    );
  } catch {}
}

async function findExistingNodesMap(buyerIds) {
  const map = new Map();
  const cleanIds = [...new Set((buyerIds || []).map((x) => String(x || '').trim()).filter(Boolean))];
  if (cleanIds.length === 0) return map;

  const CHUNK = 250;
  for (let i = 0; i < cleanIds.length; i += CHUNK) {
    const slice = cleanIds.slice(i, i + CHUNK);
    if (sequelize && monthKeyColumnReady) {
      try {
        const rows = await dbRetry(
          () =>
            sequelize.query(
              'SELECT buyer_id, month_key, root_buyer_id, children_count, status FROM rcm_downline_nodes WHERE buyer_id IN (:ids)',
              { replacements: { ids: slice }, type: sequelize.QueryTypes.SELECT }
            ),
          2,
          200
        );
        for (const r of rows || []) {
          map.set(String(r.buyer_id), r);
        }
        continue;
      } catch {}
    }

    if (DownlineNode && typeof DownlineNode.findAll === 'function') {
      const rows = await dbRetry(
        () => DownlineNode.findAll({ where: { buyer_id: slice }, attributes: ['buyer_id'], raw: true }),
        2,
        200
      ).catch(() => []);
      for (const r of rows || []) {
        map.set(String(r.buyer_id), r);
      }
    }
  }
  return map;
}

async function hasExistingSubtree(rootId) {
  const rootStr = String(rootId);
  const rootNum = Number(rootId);
  if (!sequelize) {
    if (!DownlineNode || typeof DownlineNode.findOne !== 'function') return false;
    const row = await dbRetry(
      () => DownlineNode.findOne({ where: { parent_id: rootStr }, attributes: ['buyer_id'], raw: true }),
      2,
      200
    ).catch(() => null);
    return Boolean(row);
  }

  const rows = await dbRetry(
    () =>
      sequelize.query(
        `SELECT 1 AS ok
           FROM rcm_downline_nodes
          WHERE parent_id = :rootStr
             OR (root_buyer_id = :rootNum AND parent_id IS NOT NULL)
             OR (buyer_id = :rootStr AND last_synced_at IS NOT NULL AND COALESCE(children_count, 0) = 0)
          LIMIT 1`,
        { replacements: { rootStr, rootNum }, type: sequelize.QueryTypes.SELECT }
      ),
    2,
    200
  ).catch(() => []);
  return Array.isArray(rows) && rows.length > 0;
}

// Iterative (no recursion => no stack overflow on deep chains) + yields to the event loop.
async function rebuildNestedSetForRoot(rootId) {
  if (!sequelize) return;
  try {
    const rootNum = Number(rootId);
    const rootStr = String(rootId);
    const rows = await dbRetry(
      () =>
        sequelize.query(
          `SELECT buyer_id, parent_id
             FROM rcm_downline_nodes
            WHERE root_buyer_id = :rootNum
            LIMIT :lim`,
          {
            replacements: { rootNum, lim: MAX_NESTED_SET_NODES },
            type: sequelize.QueryTypes.SELECT
          }
        ),
      2,
      250
    );

    if (!rows || rows.length === 0 || rows.length >= MAX_NESTED_SET_NODES) return;

    const childrenMap = new Map();
    let n = 0;
    for (const r of rows) {
      const id = String(r.buyer_id);
      if (r.parent_id !== null && r.parent_id !== undefined && String(r.parent_id) !== id) {
        const pid = String(r.parent_id);
        if (!childrenMap.has(pid)) childrenMap.set(pid, []);
        childrenMap.get(pid).push(id);
      }
      if (++n % 5000 === 0) await yieldLoop();
    }

    const updates = [];
    const lftOf = new Map();
    const visited = new Set();
    let counter = 1;
    const stack = [[rootStr, false]];
    let steps = 0;

    while (stack.length) {
      const [id, exiting] = stack.pop();
      if (exiting) {
        updates.push({ id, lft: lftOf.get(id), rgt: counter++ });
        continue;
      }
      if (visited.has(id)) continue;
      visited.add(id);
      lftOf.set(id, counter++);
      stack.push([id, true]);
      const kids = childrenMap.get(id) || [];
      for (let i = kids.length - 1; i >= 0; i -= 1) stack.push([kids[i], false]);
      if (++steps % 2000 === 0) await yieldLoop();
    }

    const BATCH_SIZE = 400;
    for (let i = 0; i < updates.length; i += BATCH_SIZE) {
      const batch = updates.slice(i, i + BATCH_SIZE);
      const caseLft = batch.map((u) => `WHEN buyer_id = ${Number(u.id)} THEN ${Number(u.lft)}`).join(' ');
      const caseRgt = batch.map((u) => `WHEN buyer_id = ${Number(u.id)} THEN ${Number(u.rgt)}`).join(' ');
      const idList = batch.map((u) => Number(u.id)).join(',');
      await dbRetry(
        () =>
          sequelize.query(
            `UPDATE rcm_downline_nodes
                SET lft = CASE ${caseLft} ELSE lft END,
                    rgt = CASE ${caseRgt} ELSE rgt END
              WHERE buyer_id IN (${idList})`
          ),
        2,
        250
      ).catch(() => {});
      await sleep(20);
    }
  } catch (err) {
    console.warn(`[NESTED SET WARN] ${rootId}:`, err.message);
  }
}

const getRawId = (obj) => {
  if (!obj) return null;
  const raw = obj.ab_no ?? obj.ab_id ?? obj.dist_no ?? obj.distno ?? obj.distributor_no ?? obj.buyer_id ?? obj.id ?? obj.key;
  return raw === undefined || raw === null || raw === '' ? null : String(raw).trim();
};

function getNodeText(item) {
  if (!item) return '';
  return String(item.text || item.title || item.label || item.dist_name || item.name || '');
}

function parseJoinDate(d) {
  if (!d) return null;
  if (typeof d === 'string' && d.includes('/')) {
    const parts = d.split('/');
    if (parts.length === 3) {
      const dt = new Date(`${parts[2]}-${parts[1]}-${parts[0]}`);
      return Number.isNaN(dt.getTime()) ? null : dt;
    }
  }
  const x = new Date(d);
  return Number.isNaN(x.getTime()) ? null : x;
}

const firstDefined = (...vals) => {
  for (const v of vals) {
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
  }
  return null;
};

function extractSponsorInfo(...sources) {
  const pick = (keys) => {
    for (const src of sources) {
      if (!src || typeof src !== 'object') continue;
      for (const k of keys) {
        const v = src[k];
        if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
      }
    }
    return null;
  };

  return {
    proposer_id: pick(['proposer_id', 'proposer_no', 'proposer_ab_no', 'proposer_distno', 'proposer']),
    proposer_name: pick(['proposer_name', 'proposer_dist_name', 'proposer_ab_name']),
    sponsor_id: pick(['sponsor_id', 'sponsor_no', 'sponsor_ab_no', 'sponsor_distno', 'sponsor', 'upline_id', 'upline_no']),
    sponsor_name: pick(['sponsor_name', 'sponsor_dist_name', 'sponsor_ab_name', 'upline_name'])
  };
}

function buildIdentityPayload(buyerId, fields) {
  const payload = { buyer_id: String(buyerId) };
  Object.keys(fields || {}).forEach((k) => {
    const v = fields[k];
    if (v !== undefined && v !== null && v !== '') payload[k] = v;
  });
  return payload;
}

function hasExplicitStatus(item) {
  if (!item || typeof item !== 'object') return false;
  if (typeof item.terminated === 'boolean') return true;
  if (item.status !== undefined && item.status !== null && String(item.status).trim() !== '') return true;
  if (item.is_terminated !== undefined && item.is_terminated !== null) return true;
  if (/terminat/i.test(item.remark || '') || /terminated/i.test(getNodeText(item))) return true;
  return false;
}

function normalizeNumericStatus(item) {
  if (!item) return 1;
  if (typeof item.terminated === 'boolean') return item.terminated ? 0 : 1;
  const isTerminated = Boolean(
    item.status === 'T' ||
    item.status === 0 ||
    item.status === '0' ||
    item.is_terminated ||
    /terminat/i.test(item.remark || '') ||
    /terminated/i.test(getNodeText(item))
  );
  return isTerminated ? 0 : 1;
}

function sanitizeName(raw) {
  return String(raw || '')
    .replace(/^terminated\s*-\s*/i, '')
    .replace(/\[.*?\]/g, '')
    .trim();
}

function parseDownlineItem(item, index) {
  const rawId = getRawId(item);
  if (rawId === null) return null;

  const selfPv = parseNum(item.self_pv ?? item.current_pv ?? 0);
  const repurchaseAmt = parseNum(item.amt ?? item.repurchase_amt ?? 0);
  const statusKnown = hasExplicitStatus(item);
  const status = normalizeNumericStatus(item);
  const sponsor = extractSponsorInfo(item);

  return {
    id: String(rawId),
    name: sanitizeName(item.title || item.name || item.dist_name),
    status,
    statusKnown,
    selfPv,
    repurchaseAmt,
    leg: item.leg || legLabel(index),
    kycStatus: item.kyc_status || 'A',
    joinDate: parseJoinDate(firstDefined(item.join_date, item.doj, item.joining_date)),
    photoUrl: sanitizePhotoUrl(firstDefined(item.user_image, item.photo_url, item.image)),
    ...sponsor
  };
}

async function safeGet(session, url, opts = {}) {
  try {
    const remain = portalCircuitOpenUntil - Date.now();
    if (remain > 0) {
      if (remain > 60000) throw new Error('PORTAL_PAUSED');
      await sleep(remain);
    }
    await throttle();
    const authHeader =
      session?.client?.defaults?.headers?.common?.['Authorization'] ||
      (session?.token ? `Bearer ${session.token}` : '');
    const cookieHeader = session?.client?.defaults?.headers?.common?.['Cookie'] || '';

    const headers = {
      'Origin': 'https://www.rcmworld.com',
      'Referer': 'https://www.rcmworld.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Resource': 'web',
      'resource': 'web',
      'x-user-type': 'ab',
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9,hi;q=0.8',
      'Connection': 'keep-alive'
    };
    if (authHeader) headers['Authorization'] = authHeader;
    if (cookieHeader) headers['Cookie'] = cookieHeader;

    let res;
    const config = { headers, timeout: 15000, validateStatus: () => true, signal: opts.signal };
    const client = session?.client || axios;
    res = await portalGovernor.executePortalCall(
      () => client.get(url, config),
      { ...portalGovernor.getContext(), signal: opts.signal }
    );
    if (res.status === 200 && typeof res.data === 'string' && /^\s*<(!doctype|html)/i.test(res.data)) {
      notePortalStatus(503, session);
      return { status: 503, data: null, error: 'HTML_MAINTENANCE_PAGE' };
    }
    notePortalStatus(res.status, session);
    return res;
  } catch (err) {
    if (isPortalStop(err.message)) throw err;
    // local network error (Wi-Fi drop, NAT reset): retried by getWithRetry, never counted against the portal
    return { status: 0, data: null, error: err.message };
  }
}

const safeGetSoft = (session, url) =>
  safeGet(session, url).catch((e) => ({ status: 0, data: null, error: e.message }));

async function getWithRetry(session, url, label, tries = FETCH_TRIES, opts = {}) {
  let lastStatus = 0;
  for (let attempt = 1; attempt <= tries; attempt++) {
    if (opts.signal?.aborted) throw new Error('ABORTED');
    const res = await safeGet(session, url, opts);
    lastStatus = res.status;

    if (res.status === 401) throw Object.assign(new Error('SESSION_EXPIRED'), { status: 401 });
    if (res.status === 403) throw Object.assign(new Error('PORTAL_BLOCKED'), { status: 403 });
    if (res.status === 200) return res;

    const retryable = res.status === 0 || res.status === 429 || res.status >= 500;
    if (!retryable) break;

    if (attempt < tries) {
      const base =
        res.status === 429 ? attempt * BACKOFF_STEP_MS * 3
        : res.status === 0 ? attempt * BACKOFF_STEP_MS * 2 + jitter(400)
        : attempt * BACKOFF_STEP_MS;
      await sleep(base + jitter());
    }
  }
  throw new Error(`FETCH_FAILED (HTTP ${lastStatus}) ${label}`);
}

function extractDownlineList(res) {
  if (!res || !res.data) return [];
  const d = res.data;
  if (Array.isArray(d.data?.downlineData)) return d.data.downlineData;
  if (Array.isArray(d.downlineData)) return d.downlineData;
  if (Array.isArray(d.data?.data)) return d.data.data;
  if (Array.isArray(d.data)) return d.data;
  if (Array.isArray(d)) return d;
  return [];
}

function extractPurchaseVolumeList(res) {
  if (!res || !res.data) return [];
  const d = res.data;
  if (Array.isArray(d.data?.data)) return d.data.data;
  if (Array.isArray(d.data)) return d.data;
  if (Array.isArray(d.data?.list)) return d.data.list;
  if (Array.isArray(d.data?.rows)) return d.data.rows;
  if (Array.isArray(d.data?.records)) return d.data.records;
  if (Array.isArray(d.data?.members)) return d.data.members;
  if (Array.isArray(d.data?.downlineData)) return d.data.downlineData;
  if (Array.isArray(d)) return d;
  return [];
}

function extractPv(obj) {
  if (!obj) return 0;
  if (typeof obj === 'number') return obj;
  return parseNum(
    obj.tot_pv ||
    obj.purchase_volume ||
    obj.pur_vol ||
    obj.pur_volume ||
    obj.tot_group_pv ||
    obj.group_pv ||
    obj.total_pv ||
    obj.tot_bv ||
    obj.total_bv ||
    obj.pv ||
    obj.self_pv ||
    obj.current_pv ||
    0
  );
}

// rethrow=true is used by the batched writer so failed writes are counted (and the run can't end falsely VERIFIED).
function isPlaceholderAssociateName(val) {
  const s = String(val || '').trim();
  return !s || /^Associate\s*#/i.test(s);
}

async function safeUpsert(model, payload, label, { rethrow = false } = {}) {
  if (!model || !model.upsert) return;
  if (model === DownlineNode && payload?.buyer_id && isPlaceholderAssociateName(payload.name) && sequelize) {
    try {
      const [found] = await sequelize.query(
        'SELECT name FROM rcm_downline_nodes WHERE buyer_id = :id LIMIT 1',
        { replacements: { id: String(payload.buyer_id) } }
      );
      let bestName = found && found[0] ? String(found[0].name || '').trim() : '';
      if (isPlaceholderAssociateName(bestName)) {
        const [idFound] = await sequelize.query(
          'SELECT name FROM rcm_identities WHERE buyer_id = :id LIMIT 1',
          { replacements: { id: String(payload.buyer_id) } }
        ).catch(() => [[]]);
        bestName = idFound && idFound[0] ? String(idFound[0].name || '').trim() : '';
      }
      if (bestName && !isPlaceholderAssociateName(bestName)) {
        payload = { ...payload, name: bestName };
      }
    } catch (_) {}
  }
  if (
    model === DownlineNode &&
    payload?.buyer_id &&
    (payload.status === undefined || payload.status === null) &&
    Number(payload.self_pv ?? payload.current_pv ?? 0) <= MONEY_EPS &&
    sequelize
  ) {
    try {
      const [exSt] = await sequelize.query(
        'SELECT status, kyc_status FROM rcm_downline_nodes WHERE buyer_id = :id LIMIT 1',
        { replacements: { id: String(payload.buyer_id) } }
      );
      if (exSt && exSt[0]) {
        payload = { ...payload, status: Number(exSt[0].status) };
        if (payload.kyc_status === undefined && exSt[0].kyc_status) {
          payload.kyc_status = exSt[0].kyc_status;
        }
      }
    } catch (_) {}
  }
  try {
    await dbRetry(() => model.upsert(payload), 3, 250);
    if (
      model === DownlineNode &&
      payload?.buyer_id &&
      payload?.month_key &&
      sequelize &&
      monthKeyColumnReady &&
      (!model.rawAttributes || !model.rawAttributes.month_key)
    ) {
      await dbRetry(
        () =>
          sequelize.query(
            'UPDATE rcm_downline_nodes SET month_key = :mk WHERE buyer_id = :id',
            { replacements: { mk: String(payload.month_key), id: String(payload.buyer_id) } }
          ),
        2,
        200
      ).catch(() => {});
    }
  } catch (err) {
    console.warn(`[DB UPSERT WARN] ${label}:`, err.message);
    if (rethrow) throw err;
  }
}

async function upsertTurnoverHistorySafe({ buyerId, yearMonth, totalPv, selfPv, legAPv, legBPv }) {
  if (!RcmMonthlyTurnoverHistory) return;
  try {
    const attrs = RcmMonthlyTurnoverHistory.rawAttributes || {};
    const monthCol = attrs.year_month ? 'year_month' : attrs.month_key ? 'month_key' : null;
    if (!monthCol) return;

    const monthVal = monthCol === 'year_month' ? yearMonth : yearMonth.replace('-', '');
    const existing = await dbRetry(
      () =>
        RcmMonthlyTurnoverHistory.findOne({
          where: { buyer_id: Number(buyerId), [monthCol]: monthVal }
        }),
      2,
      250
    );

    const data = {
      buyer_id: Number(buyerId),
      [monthCol]: monthVal,
      total_pv: round2(totalPv),
      self_pv: round2(selfPv),
      leg_a_pv: round2(legAPv),
      leg_b_pv: round2(legBPv),
      updated_at: new Date()
    };

    if (existing) await dbRetry(() => existing.update(data), 2, 250);
    else await dbRetry(() => RcmMonthlyTurnoverHistory.create(data), 2, 250);
  } catch (err) {
    console.warn(`[TURNOVER HISTORY WARN] ${buyerId} ${yearMonth}:`, err.message);
  }
}

// Writer with BACKPRESSURE: `await writer.add(fn)` blocks the producer when the queue is full
// (the old version silently dropped writes above 20000) and counts failed jobs.
function createWriter(limit = WRITER_CONCURRENCY, maxQueue = WRITER_MAX_QUEUE) {
  const queue = [];
  let active = 0;
  let failures = 0;
  let consecutiveConnFails = 0;
  let circuitOpenUntil = 0;
  let retryTimer = null;
  const idleWaiters = [];
  const spaceWaiters = [];

  const pump = () => {
    const now = Date.now();
    if (circuitOpenUntil > now) {
      if (!retryTimer && queue.length > 0) {
        retryTimer = setTimeout(() => { retryTimer = null; pump(); }, circuitOpenUntil - now);
      }
      return;
    }
    while (active < limit && queue.length > 0) {
      const fn = queue.shift();
      active += 1;
      Promise.resolve()
        .then(fn)
        .then(() => {
          consecutiveConnFails = 0;
        })
        .catch((err) => {
          failures += 1;
          const msg = String(err && err.message || '');
          if (/ETIMEDOUT|ECONNRESET|ECONNREFUSED|PROTOCOL_CONNECTION_LOST|ConnectionAcquireTimeout/i.test(msg)) {
            consecutiveConnFails += 1;
            if (consecutiveConnFails >= 5) {
              circuitOpenUntil = Date.now() + 15000;
              consecutiveConnFails = 0;
              console.warn('[WRITER CIRCUIT OPEN] 5 DB timeouts in a row; pausing writes for 15s');
            }
          }
          console.warn('[WRITER WARN]:', msg);
        })
        .finally(() => {
          active -= 1;
          if (queue.length < maxQueue) spaceWaiters.splice(0).forEach((r) => r());
          pump();
          if (active === 0 && queue.length === 0) idleWaiters.splice(0).forEach((r) => r());
        });
    }
  };

  return {
    async add(fn) {
      while (queue.length >= maxQueue) await new Promise((resolve) => spaceWaiters.push(resolve));
      queue.push(fn);
      pump();
    },
    async drain() {
      if (active === 0 && queue.length === 0) return;
      await new Promise((resolve) => idleWaiters.push(resolve));
    },
    get failures() {
      return failures;
    }
  };
}

async function persistParsedNode(parsed, parentId, level, rootId, monthKey, discoveryOpts = null) {
  const mKey = monthKey || buildMonthKey();
  const rId = String(rootId || parentId);
  const preserveLivePv = Boolean(
    discoveryOpts &&
    discoveryOpts.isNew === false &&
    String(discoveryOpts.existingMonthKey || '') === String(mKey)
  );
  const preserveOwnership = Boolean(discoveryOpts && discoveryOpts.preserveOwnership);

  if (preserveLivePv && DownlineNode && typeof DownlineNode.update === 'function') {
    const structuralUpdate = {
      level: level || 0,
      kyc_status: parsed.kycStatus || 'A',
      last_synced_at: new Date()
    };
    if (parsed.statusKnown !== false || parsed.status === 0 || round2(parsed.selfPv || 0) > MONEY_EPS) {
      structuralUpdate.status = parsed.status;
      structuralUpdate.terminated = parsed.status === 0 ? 1 : 0;
    }
    if (!isPlaceholderAssociateName(parsed.name)) {
      structuralUpdate.name = String(parsed.name).trim();
    }
    if (parentId) {
      structuralUpdate.parent_id = String(parentId);
      structuralUpdate.parent_dist_no = String(parentId);
    }
    await dbRetry(
      () => DownlineNode.update(structuralUpdate, { where: { buyer_id: String(parsed.id) } }),
      2,
      250
    ).catch((err) => console.warn(`[DB STRUCT UPDATE WARN] ${parsed.id}:`, err.message));
  } else {
    const preservedRootId =
      discoveryOpts && discoveryOpts.existingRootBuyerId
        ? Number(discoveryOpts.existingRootBuyerId)
        : Number(rId);
    const payload = {
      buyer_id: String(parsed.id),
      dist_no: String(parsed.id),
      month_key: mKey,
      name: parsed.name,
      status: parsed.status,
      terminated: parsed.status === 0 ? 1 : 0,
      self_pv: round2(parsed.selfPv || 0),
      current_pv: round2(parsed.selfPv || 0),
      repurchase_amt: round2(parsed.repurchaseAmt || 0),
      total_group_pv: round2(parsed.selfPv || 0),
      level: level || 0,
      kyc_status: parsed.kycStatus || 'A',
      last_synced_at: new Date()
    };
    if (!preserveOwnership) {
      payload.root_buyer_id = preservedRootId;
    }

    if (parentId) {
      payload.parent_id = String(parentId);
      payload.parent_dist_no = String(parentId);
    }

    await safeUpsert(DownlineNode, payload, `DownlineNode ${parsed.id}`);
  }

  if (discoveryOpts && discoveryOpts.isNew) {
    await stampDiscoveryFlags(parsed.id, {
      isBaseline: Boolean(discoveryOpts.isBaseline),
      discoveredAt: new Date()
    });
  }

  await safeUpsert(RcmIdentity, buildIdentityPayload(parsed.id, {
    name: parsed.name,
    proposer_id: parsed.proposer_id,
    proposer_name: parsed.proposer_name,
    sponsor_id: parsed.sponsor_id || (parentId ? String(parentId) : null),
    sponsor_name: parsed.sponsor_name,
    join_date: parsed.joinDate,
    kyc_status: parsed.kycStatus,
    photo_url: parsed.photoUrl
  }), `RcmIdentity ${parsed.id}`);
}

let downline404Until = 0;

function mapPvKidsToDownlineList(pvKids) {
  return (pvKids || []).map((k) => ({
    id: k.id,
    dist_no: k.id,
    distno: k.id,
    name: k.name,
    dist_name: k.name,
    sponsor_id: k.sponsor,
    self_pv: k.selfPv || 0,
    total_group_pv: k.groupPv || 0,
    ...(k.statusKnown ? { terminated: Boolean(k.terminated) } : {})
  }));
}

async function fetchDownline(session, distNo, tries = FETCH_TRIES) {
  if (Date.now() < downline404Until) {
    const ist = getIstCalendarParts();
    const pvKids = await fetchPvChildren(session, distNo, ist.month, ist.year);
    return mapPvKidsToDownlineList(pvKids);
  }
  try {
    const res = await getWithRetry(session, `${DOWNLINE_API_URL}?dist_no=${distNo}`, `downline ${distNo}`, tries);
    return extractDownlineList(res);
  } catch (err) {
    if (err.message === 'SESSION_EXPIRED') throw err;
    if (/HTTP 404/i.test(err.message || '')) {
      downline404Until = Date.now() + 10 * 60 * 1000;
      const ist = getIstCalendarParts();
      const pvKids = await fetchPvChildren(session, distNo, ist.month, ist.year);
      return mapPvKidsToDownlineList(pvKids);
    }
    throw err;
  }
}

async function fetchPvOnlyFull(session, distNo, month, year, opts = {}) {
  try {
    const url = `${ECOM_BASE}/user/business-info/your-purchase-volume/pvOnly?distno=${distNo}&month=${month}&year=${year}`;
    const res = await getWithRetry(session, url, `pvOnly ${distNo}`, 2, opts);
    const d = res.data?.data;
    if (!d || typeof d !== 'object') return { ok: false };
    const groupRaw = d.cumulative_pv ?? d.self_total_pv ?? d.total_pv ?? d.tot_pv ?? d.purchase_volume;
    if (groupRaw === undefined || groupRaw === null) return { ok: false };
    return {
      ok: true,
      groupPv: parseNum(groupRaw),
      selfPv: parseNum(d.self_pv),
      lastMonthGroupPv: parseNum(d.last_month_cumulative_pv),
      growth: parseNum(d.growth)
    };
  } catch (err) {
    if (err.message === 'SESSION_EXPIRED') throw err;
    return { ok: false, status: err.status || 0, error: err.message };
  }
}

async function fetchPvChildren(session, distNo, month, year) {
  const out = [];
  const seen = new Set(); // dedupe: overlapping pages during live changes would inflate kidsSum
  let page = 1;
  let total = null;
  let lastRowsLen = 0;

  for (;;) {
    const url = `${ECOM_BASE}/user/business-info/your-purchase-volume/all/${page}/${PV_PAGE_SIZE}?distno=${distNo}&month=${month}&year=${year}`;
    const res = await getWithRetry(session, url, `pv-list ${distNo} p${page}`);
    const rows = extractPurchaseVolumeList(res);
    lastRowsLen = rows.length;
    const t = res.data?.data?.totalCount;
    if (t !== undefined && t !== null && !Number.isNaN(Number(t))) total = Number(t);

    for (const r of rows) {
      const id = getRawId(r);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const stKnown = hasExplicitStatus(r);
      out.push({
        id,
        name: sanitizeName(r.dist_name || r.name),
        sponsor: r.sponsor ?? null,
        groupPv: parseNum(r.pv),
        selfPv: parseNum(r.self_pv ?? r.current_pv ?? 0),
        showDownLink: r.show_down_link,
        statusKnown: stKnown,
        terminated: stKnown ? normalizeNumericStatus(r) === 0 : null
      });
    }

    if (rows.length === 0) break;
    if (total !== null ? out.length >= total : rows.length < PV_PAGE_SIZE) break;
    page += 1;
    if (page > MAX_PV_PAGES) break;
  }
  const isComplete =
    out.length > 0 &&
    page <= MAX_PV_PAGES &&
    (total !== null ? out.length >= total : lastRowsLen < PV_PAGE_SIZE);
  Object.defineProperty(out, '_complete', { value: isComplete, enumerable: false });
  return out;
}

async function fetchDistributorInfo(session, distNo) {
  try {
    const res = await getWithRetry(session, `${DIST_INFO_URL}?dist_no=${distNo}`, `info ${distNo}`, 2);
    const d = res.data?.data;
    const row = Array.isArray(d) ? d[0] : d;
    if (!row) return { ok: false };
    return {
      ok: true,
      name: sanitizeName(row.dist_name || row.title),
      amt: parseNum(row.amt),
      pv: parseNum(row.pv),
      // NOTE: no `?? row.pv` fallback any more - `pv` can be cumulative/group PV and caused inflated self PV.
      selfPv: parseNum(row.self_pv ?? row.self_purchase ?? 0),
      terminated: Boolean(row.terminated),
      kycStatus: row.kyc_status || null
    };
  } catch (e) {
    if (e.message === 'SESSION_EXPIRED' || isPortalStop(e.message)) throw e;
    return { ok: false, error: e.message };
  }
}

/**
 * 2-step PV drop verification.
 * If the candidate PV is lower than what we stored (return / cancelled bill), re-read the portal once:
 *  - second read confirms the lower value  -> commit it exactly
 *  - second read is back at the old value  -> first read was flaky, keep old
 *  - second read can't be obtained         -> keep old (don't overwrite on a single flaky response)
 *  - two different lower reads             -> newest read wins
 */
async function resolveSelfPv({ session, id, month, year, candidatePv, storedPv }) {
  if (!(storedPv > MONEY_EPS) || candidatePv >= storedPv - MONEY_EPS) {
    return { pv: candidatePv, verified: true, dropped: false };
  }
  await sleep(350 + jitter(300));
  const pvOnly = await fetchPvOnlyFull(session, id, month, year);
  let second = pvOnly.ok ? pvOnly.selfPv : null;
  if (second === null) {
    const info = await fetchDistributorInfo(session, id);
    second = info.ok ? info.selfPv : null;
  }
  if (second === null) return { pv: storedPv, verified: false, dropped: false };
  if (Math.abs(second - candidatePv) <= MONEY_EPS) return { pv: candidatePv, verified: true, dropped: true };
  if (second >= storedPv - MONEY_EPS) return { pv: storedPv, verified: true, dropped: false };
  return { pv: round2(second), verified: true, dropped: true };
}

async function fetchVolumeTable(session, distNo, month, year) {
  const url = `${ECOM_BASE}/user/business-info/your-purchase-volume/all/1/10?distno=${distNo}&month=${month}&year=${year}`;
  const res = await safeGetSoft(session, url);
  if (res.status !== 200) {
    const fallbackUrl = `${ECOM_BASE}/user/business-info/your-purchase-volume?distno=${distNo}&month=${month}&year=${year}`;
    const fallbackRes = await safeGetSoft(session, fallbackUrl);
    if (fallbackRes.status !== 200) return [];
    return extractPurchaseVolumeList(fallbackRes);
  }
  return extractPurchaseVolumeList(res);
}

function findLegRow(rows, leg, index) {
  if (!rows || rows.length === 0) return null;
  const byId = rows.find((r) => {
    const rid = getRawId(r);
    return rid !== null && String(rid) === String(leg.distno);
  });
  if (byId) return byId;

  const byLegLetter = rows.find((r) => r.leg && leg.leg && String(r.leg).toUpperCase() === String(leg.leg).toUpperCase());
  if (byLegLetter) return byLegLetter;

  if (index !== undefined && rows[index]) return rows[index];
  return null;
}

async function fetchUserProfile(session, distNo, month, year) {
  try {
    const ist = getIstCalendarParts();
    const m = month || ist.month;
    const y = year || ist.year;
    const profileUrl = `${ECOM_BASE}/user/business-info/your-purchase-volume/profile?distno=${distNo}&month=${m}&year=${y}`;
    const [profileRes, personalRes, userDataRes, storeRes] = await Promise.all([
      safeGetSoft(session, profileUrl),
      safeGetSoft(session, PERSONAL_INFO_URL),
      safeGetSoft(session, USER_DATA_URL),
      safeGetSoft(session, `${ECOM_BASE}/user/profile/get-all-store`)
    ]);

    const pData = profileRes?.data?.data || {};
    const personalRaw = personalRes?.data?.data || {};
    const personal = Array.isArray(personalRaw) ? (personalRaw[0] || {}) : personalRaw;
    const uData = userDataRes?.data?.data || {};
    const pinData = uData.pin_data || {};

    const rawPhotoUrl = sanitizePhotoUrl(uData.user_image || pData.user_image || pinData.user_image || uData.photo_url || null);
    const photoUrl = rawPhotoUrl ? ((await mirrorAvatarToCloudinary(distNo, rawPhotoUrl).catch(() => null)) || rawPhotoUrl) : null;
    const currPin = pData.curr_pin || pinData.pin_description || pinData.pin || uData.curr_pin || 'ASSOCIATE BUYER';
    const maxPin = pData.max_pin || pinData.max_pin || currPin;
    const kycStatus = pData.kyc_status || personal.kyc_status || uData.kyc_status || 'A';
    const joinDate = firstDefined(personal.join_date, personal.doj, personal.joining_date, pData.join_date, uData.join_date);
    const terminated = Boolean(pData.terminated || uData.terminated);

    let associateName = firstDefined(
      pData.dist_name, pData.name,
      personal.dist_name, personal.name,
      uData.dist_name, uData.name, uData.user_name, uData.full_name,
      pinData.dist_name, pinData.name
    );
    if (!associateName) {
      const storeList = storeRes?.data?.data || [];
      if (Array.isArray(storeList) && storeList.length > 0) {
        const matched = storeList.find((s) => String(s.ab_id || s.distno) === String(distNo)) || storeList[0];
        associateName = matched?.name || matched?.dist_name || null;
      }
    }

    const sponsor = extractSponsorInfo(personal, pData, uData);
    const mobileNo = firstDefined(personal.mobile_no, personal.mobile, personal.mob_no, uData.mobile_no, uData.mobile);
    const district = firstDefined(personal.district, personal.district_name, personal.city);
    const state = firstDefined(personal.state, personal.state_name);
    const address = firstDefined(personal.address, personal.address_line);

    if (RcmIdentity) {
      const attrs = RcmIdentity.rawAttributes || {};
      const idPayload = buildIdentityPayload(distNo, {
        name: sanitizeName(associateName),
        photo_url: photoUrl,
        profile_photo_url: photoUrl,
        curr_pin: currPin,
        max_pin: maxPin,
        highest_pin: maxPin,
        join_date: parseJoinDate(joinDate),
        kyc_status: kycStatus,
        proposer_id: sponsor.proposer_id,
        proposer_name: sponsor.proposer_name,
        sponsor_id: sponsor.sponsor_id,
        sponsor_name: sponsor.sponsor_name,
        mobile_no: mobileNo,
        mobile: mobileNo,
        district,
        state,
        address
      });
      if (isPlaceholderAssociateName(idPayload.name)) delete idPayload.name;
      Object.keys(idPayload).forEach((k) => {
        if (k !== 'buyer_id' && Object.keys(attrs).length > 0 && !attrs[k]) delete idPayload[k];
      });
      if (Object.keys(idPayload).length > 1) {
        await dbRetry(() => RcmIdentity.upsert(idPayload), 2, 250).catch((err) =>
          console.warn('[IDENTITY SAVE ERROR]:', err.message)
        );
      }
    }

    const selfPv = parseNum(pData.self_purchase || pData.self_pv || pData.self_pur || uData.self_pv || 0);
    const profileGroupPv = extractPv({
      tot_group_pv: pData.tot_group_pv,
      group_pv: pData.group_pv,
      total_pv: pData.total_pv,
      tot_pv: pData.tot_pv
    });

    return {
      name: sanitizeName(associateName) || null,
      curr_pin: currPin,
      max_pin: maxPin,
      pin_level: currPin,
      kyc_status: kycStatus,
      join_date: joinDate,
      terminated,
      photo_url: photoUrl,
      mobile_no: mobileNo,
      district,
      state,
      self_pv: selfPv,
      group_pv: profileGroupPv,
      ...sponsor
    };
  } catch (err) {
    console.warn(`[USER PROFILE FETCH WARN] ${distNo}:`, err.message);
    return {};
  }
}

async function syncOverviewFast({ session, buyerId, month, year, io }) {
  await ensureDiscoveryColumns();
  await ensureUpgradeSchemaReady();
  const ist = getIstCalendarParts();
  const currentMonth = Number(month) || ist.month;
  const currentYear = Number(year) || ist.year;

  const prevDate = new Date(Date.UTC(currentYear, currentMonth - 2, 1));
  const prevMonth = prevDate.getUTCMonth() + 1;
  const prevYear = prevDate.getUTCFullYear();
  const currentMonthKey = buildMonthKey(currentMonth, currentYear);
  const currentYearMonth = `${currentYear}-${String(currentMonth).padStart(2, '0')}`;
  const prevYearMonth = `${prevYear}-${String(prevMonth).padStart(2, '0')}`;

  await ensureMonthRolloverReset(currentMonthKey);

  console.log(`[FAST SYNC] Starting overview sync for associate: ${buyerId}`);

  let downlineList = [];
  if (Date.now() >= downline404Until) {
    const downlineRes = await safeGetSoft(session, `${DOWNLINE_API_URL}?dist_no=${buyerId}`);
    if (downlineRes.status === 401) {
      throw new Error('SESSION_EXPIRED');
    }
    if (downlineRes.status === 200) {
      downlineList = extractDownlineList(downlineRes);
    } else {
      if (downlineRes.status === 404) {
        downline404Until = Date.now() + 10 * 60 * 1000;
      }
      const pvKids = await fetchPvChildren(session, buyerId, currentMonth, currentYear).catch((err) => {
        if (err.message === 'SESSION_EXPIRED') throw err;
        return null;
      });
      if (Array.isArray(pvKids)) {
        downlineList = mapPvKidsToDownlineList(pvKids);
      } else {
        throw new Error('PORTAL_PAUSED');
      }
    }
  } else {
    const pvKids = await fetchPvChildren(session, buyerId, currentMonth, currentYear).catch((err) => {
      if (err.message === 'SESSION_EXPIRED') throw err;
      return null;
    });
    if (Array.isArray(pvKids)) {
      downlineList = mapPvKidsToDownlineList(pvKids);
    } else {
      throw new Error('PORTAL_PAUSED');
    }
  }

  const parsedLegs = downlineList
    .map((item, index) => parseDownlineItem(item, index))
    .filter(Boolean);

  let directLegs = parsedLegs.map((p) => ({
    distno: p.id,
    name: p.name,
    status: p.status,
    statusLabel: p.status === 1 ? 'ACTIVE' : 'TERMINATED',
    kyc_status: p.kycStatus || 'A',
    self_pv: p.selfPv,
    repurchase_amt: p.repurchaseAmt,
    leg: p.leg,
    parsed: p
  }));

  const [profile, pvOnlyCurrent, pvOnlyPrev, currentRows, prevRows, rootInfo] = await Promise.all([
    fetchUserProfile(session, buyerId, currentMonth, currentYear),
    fetchPvOnlyFull(session, buyerId, currentMonth, currentYear),
    fetchPvOnlyFull(session, buyerId, prevMonth, prevYear),
    fetchVolumeTable(session, buyerId, currentMonth, currentYear),
    fetchVolumeTable(session, buyerId, prevMonth, prevYear),
    fetchDistributorInfo(session, buyerId)
  ]);

  const resolvedRootName =
    (!isPlaceholderAssociateName(profile.name) && profile.name) ||
    (rootInfo && rootInfo.ok && !isPlaceholderAssociateName(rootInfo.name) && rootInfo.name) ||
    null;
  const associateName = resolvedRootName || `Associate #${buyerId}`;
  const pinLevel = profile.curr_pin || 'ASSOCIATE BUYER';
  const photoUrl = profile.photo_url || null;

  const legA = directLegs.find((l) => l.leg === 'A') || directLegs[0] || null;
  const legB = directLegs.find((l) => l.leg === 'B') || directLegs[1] || null;

  const legPvFor = (rows, leg, index) => {
    if (!leg) return 0;
    const row = findLegRow(rows, leg, index);
    return row ? extractPv(row) : (leg.self_pv || 0);
  };

  const rootAmounts = {
    repurchaseAmt: rootInfo.ok ? rootInfo.amt : 0,
    selfPv: rootInfo.ok ? (rootInfo.selfPv || rootInfo.pv || 0) : 0
  };

  const selfPvCurrent = pvOnlyCurrent.ok
    ? pvOnlyCurrent.selfPv
    : (profile.self_pv || rootAmounts.selfPv || 0);
  const legACurrent = legPvFor(currentRows, legA, 0);
  const legBCurrent = legPvFor(currentRows, legB, 1);
  const computedTotalPv = legACurrent + legBCurrent + selfPvCurrent;

  // Authoritative portal value wins (no Math.max) so returns/cancellations can lower the total.
  const totalPvCurrent = pvOnlyCurrent.ok
    ? pvOnlyCurrent.groupPv
    : (computedTotalPv > 0 ? computedTotalPv : (profile.group_pv || 0));

  const selfPvPrevRow = prevRows.find((r) => String(getRawId(r)) === String(buyerId));
  const selfPvPrev = selfPvPrevRow ? parseNum(selfPvPrevRow.self_pv || selfPvPrevRow.current_pv) : 0;
  const legAPrev = legPvFor(prevRows, legA, 0);
  const legBPrev = legPvFor(prevRows, legB, 1);
  const computedTotalPvPrev = legAPrev + legBPrev + selfPvPrev;
  const totalPvPrev = pvOnlyPrev.ok ? pvOnlyPrev.groupPv : computedTotalPvPrev;

  directLegs = directLegs.map((leg, index) => {
    const row = findLegRow(currentRows, leg, index);
    const legGroupPv = row ? extractPv(row) : 0;
    const rowSelfPv = row ? parseNum(row.self_pv || row.current_pv) : 0;
    const rowRepurchase = row ? parseNum(row.repurchase_amt || row.re_purchase_amt || row.purchase_amt) : 0;
    const safeRepurchase = rowRepurchase > 0
      ? rowRepurchase
      : (rowSelfPv > 0 || legGroupPv > 0 ? leg.repurchase_amt : 0);
    return {
      ...leg,
      pv: legGroupPv,
      self_pv: rowSelfPv > 0 ? rowSelfPv : 0,
      repurchase_amt: safeRepurchase,
      pvKnown: Boolean(row)
    };
  });

  const rootIdPayload = buildIdentityPayload(buyerId, {
    ...(resolvedRootName ? { name: resolvedRootName } : {}),
    highest_pin: profile.max_pin || pinLevel,
    curr_pin: profile.curr_pin || pinLevel,
    kyc_status: profile.kyc_status || 'A',
    join_date: parseJoinDate(profile.join_date),
    profile_photo_url: photoUrl,
    proposer_id: profile.proposer_id,
    proposer_name: profile.proposer_name,
    sponsor_id: profile.sponsor_id,
    sponsor_name: profile.sponsor_name
  });
  if (isPlaceholderAssociateName(rootIdPayload.name)) delete rootIdPayload.name;
  await safeUpsert(RcmIdentity, rootIdPayload, 'RcmIdentity');

  const existingRootMap = await findExistingNodesMap([buyerId, ...directLegs.map((l) => l.distno)]);
  const existingRootRow = existingRootMap.get(String(buyerId));

  await safeUpsert(DownlineNode, {
    buyer_id: String(buyerId),
    dist_no: String(buyerId),
    root_buyer_id: existingRootRow?.root_buyer_id ? Number(existingRootRow.root_buyer_id) : Number(buyerId),
    month_key: currentMonthKey,
    name: associateName,
    status: profile.terminated ? 0 : 1,
    terminated: profile.terminated ? 1 : 0,
    self_pv: round2(selfPvCurrent),
    current_pv: round2(selfPvCurrent),
    repurchase_amt: selfPvCurrent > 0 ? round2(rootAmounts.repurchaseAmt) : 0,
    total_group_pv: round2(totalPvCurrent),
    level: 0,
    last_synced_at: new Date()
  }, 'DownlineNode root');

  for (const leg of directLegs) {
    const existingLegRow = existingRootMap.get(String(leg.distno));
    const resolvedStatus =
      leg.parsed?.statusKnown === false &&
      existingLegRow &&
      existingLegRow.status !== undefined &&
      existingLegRow.status !== null
        ? Number(existingLegRow.status)
        : leg.status;
    const payload = {
      buyer_id: String(leg.distno),
      dist_no: String(leg.distno),
      parent_id: String(buyerId),
      parent_dist_no: String(buyerId),
      root_buyer_id: existingLegRow?.root_buyer_id ? Number(existingLegRow.root_buyer_id) : Number(buyerId),
      month_key: currentMonthKey,
      name: leg.name,
      status: resolvedStatus,
      terminated: resolvedStatus === 0 ? 1 : 0,
      self_pv: round2(Number(leg.self_pv || 0)),
      current_pv: round2(Number(leg.self_pv || 0)),
      repurchase_amt: round2(leg.repurchase_amt || 0),
      total_group_pv: round2(leg.pv || 0),
      level: 1,
      last_synced_at: new Date()
    };
    const portalLeg =
      leg.leg ||
      (legA && String(leg.distno) === String(legA.distno)
        ? 'A'
        : (legB && String(leg.distno) === String(legB.distno) ? 'B' : null));
    const resolvedLeg =
      portalLeg ||
      (existingLegRow &&
      String(existingLegRow.parent_id || '') === String(buyerId) &&
      existingLegRow.leg_type
        ? String(existingLegRow.leg_type).trim().toUpperCase()
        : null);
    if (resolvedLeg) {
      payload.leg_type = resolvedLeg;
      payload.leg = resolvedLeg === 'A' ? 0 : 1;
    }

    await safeUpsert(DownlineNode, payload, `DownlineNode leg ${leg.distno}`);
  }

  const rootSnapPayload = {
    buyer_id: String(buyerId),
    month_key: currentMonthKey,
    curr_pin: pinLevel ? String(pinLevel).slice(0, 60) : null,
    pv: round2(selfPvCurrent),
    self_pv: round2(selfPvCurrent),
    total_group_pv: round2(totalPvCurrent),
    repurchase_amt: selfPvCurrent > 0 ? round2(rootAmounts.repurchaseAmt) : 0,
    status: profile.terminated ? 0 : 1,
    snapshotted_at: new Date()
  };
  if (!isPlaceholderAssociateName(associateName)) {
    rootSnapPayload.name = String(associateName).trim().slice(0, 100);
  }
  await safeUpsert(MemberMonthlySnapshot, rootSnapPayload, 'MemberMonthlySnapshot current');

  await upsertTurnoverHistorySafe({
    buyerId,
    yearMonth: currentYearMonth,
    totalPv: totalPvCurrent,
    selfPv: selfPvCurrent,
    legAPv: legACurrent,
    legBPv: legBCurrent
  });

  if (sequelize) {
    await dbRetry(
      () =>
        sequelize.query(
          `UPDATE rcm_sync_state
              SET macro_pv = :macroPv,
                  residual_pv = GREATEST(0, ROUND(:macroPv - processed_pv, 2)),
                  state = IF(ABS(:macroPv - processed_pv) > 0.05, 'BOUNDED', state),
                  updated_at = :now
            WHERE owner_id = :owner AND month_key = :monthKey`,
          {
            replacements: {
              macroPv: round2(totalPvCurrent),
              now: new Date(),
              owner: Number(buyerId),
              monthKey: currentMonthKey
            }
          }
        ),
      2,
      200
    ).catch(() => {});
  }

  if (totalPvPrev > 0 || selfPvPrev > 0) {
    await upsertTurnoverHistorySafe({
      buyerId,
      yearMonth: prevYearMonth,
      totalPv: totalPvPrev,
      selfPv: selfPvPrev,
      legAPv: legAPrev,
      legBPv: legBPrev
    });
  }

  if (alertService && typeof alertService.touchOwnerSyncTimestamp === 'function') {
    await alertService.touchOwnerSyncTimestamp(buyerId, 'fast');
  }

  triggerCacheRefresh(buyerId);

  if (io) {
    io.to(String(buyerId)).emit('overview:live-pv', {
      buyerId: String(buyerId),
      totalPv: totalPvCurrent,
      selfPv: selfPvCurrent,
      closedMonthPv: totalPvPrev,
      month: currentMonth,
      year: currentYear
    });
  }

  return {
    buyerId,
    associateName,
    currPin: profile.curr_pin || pinLevel,
    maxPin: profile.max_pin || pinLevel,
    pinLevel,
    kycStatus: profile.kyc_status || 'A',
    joinDate: profile.join_date || null,
    proposerId: profile.proposer_id || null,
    proposerName: profile.proposer_name || null,
    sponsorId: profile.sponsor_id || null,
    sponsorName: profile.sponsor_name || null,
    photoUrl,
    totalPv: totalPvCurrent,
    selfPv: selfPvCurrent,
    closedMonthPv: totalPvPrev,
    directLegs
  };
}

// ---------------------------------------------------------------------------
// Atomic finalize: rcm_active_view + rcm_sync_state.buyers in ONE transaction.
// buyers is DERIVED from rcm_active_view (never from the partial per-run counter), so
// Overview and Reports can't disagree after a run. Zero-PV / returned-bill buyers are removed here.
// ---------------------------------------------------------------------------
async function refreshBuyerCount(ownerId, monthKey) {
  if (!sequelize) return;
  try {
    await dbRetry(
      () =>
        sequelize.query(
          `UPDATE rcm_sync_state
            SET buyers = (SELECT COUNT(*) FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mk AND buyer_id <> :owner),
                inactive_members = GREATEST(0, COALESCE(total_members, 0) - COALESCE(terminated_members, 0) - (SELECT COUNT(*) FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mk AND buyer_id <> :owner)),
                updated_at = :now
          WHERE owner_id = :owner AND month_key = :mk`,
          { replacements: { owner: Number(ownerId), mk: String(monthKey), now: new Date() } }
        ),
      2,
      200
    );
  } catch {}
}

async function finalizeOwnerCounts({ root, monthKey, staleIds = [], zeroedBranchIds = [], vanishedProvisionalIds = [] }) {
  if (!sequelize) return;
  const owner = Number(root);
  const mk = String(monthKey);
  const stale = [...new Set(staleIds.map(String))];
  const zeroed = [...new Set(zeroedBranchIds.map(String))];
  const vanishedProv = [...new Set(vanishedProvisionalIds.map(String))];

  await dbRetry(
    () =>
      sequelize.transaction(async (t) => {
        // [SHRINK-GUARD] Block mass-zero (>3% or >5 active buyers) from transient portal zeros
        let allowDestructiveZero = true;
        if (zeroed.length > 0 || stale.length > 0) {
          const [curRows] = await sequelize.query(
            'SELECT COUNT(*) AS cnt FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mk',
            { replacements: { owner, mk }, transaction: t }
          );
          const curActive = Number(curRows && curRows[0] ? curRows[0].cnt : 0);
          let wouldDrop = stale.length;
          if (zeroed.length > 0) {
            const [brRows] = await sequelize.query(
              `SELECT COUNT(DISTINCT av.buyer_id) AS cnt
                 FROM rcm_active_view av
                 JOIN rcm_downline_nodes d ON d.buyer_id = av.buyer_id
                 JOIN rcm_downline_nodes a ON a.buyer_id IN (:zIds)
                WHERE av.owner_id = :owner AND av.month_key = :mk
                  AND a.lft IS NOT NULL AND a.rgt >= a.lft AND d.lft BETWEEN a.lft AND a.rgt`,
              { replacements: { owner, mk, zIds: zeroed }, transaction: t }
            );
            wouldDrop += Number(brRows && brRows[0] ? brRows[0].cnt : 0);
          }
          const maxSafeDrop = Math.max(5, Math.floor(curActive * 0.03));
          if (curActive > 0 && wouldDrop > maxSafeDrop) {
            allowDestructiveZero = false;
            console.warn(`[SHRINK-GUARD] Blocked mass-zero for owner=${owner} mk=${mk} (wouldDrop=${wouldDrop} > maxSafe=${maxSafeDrop} of ${curActive})`);
          }
        }
        // 1) whole branches whose group PV dropped to 0: zero the branch root and its subtree (needs lft/rgt)
        for (const id of (allowDestructiveZero ? zeroed : [])) {
          await sequelize.query(
            `UPDATE rcm_downline_nodes d JOIN rcm_downline_nodes a ON a.buyer_id = :id
                SET d.self_pv = 0, d.current_pv = 0, d.total_group_pv = 0
              WHERE a.lft IS NOT NULL AND a.rgt >= a.lft AND d.lft BETWEEN a.lft AND a.rgt AND (a.buyer_id = :owner OR EXISTS (SELECT 1 FROM rcm_tree_members tm WHERE tm.owner_id = :owner AND tm.buyer_id = a.buyer_id))`,
            { replacements: { id, owner }, transaction: t }
          );
        }
        // 2) explicit stale ids: zero node + remove from view (chunked)
        for (let i = 0; allowDestructiveZero && i < stale.length; i += 300) {
          const ids = stale.slice(i, i + 300);
          await sequelize.query(
            'UPDATE rcm_downline_nodes SET self_pv = 0, current_pv = 0 WHERE buyer_id IN (:ids) AND month_key = :mk',
            { replacements: { ids, mk }, transaction: t }
          );
          await sequelize.query(
            'DELETE FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mk AND buyer_id IN (:ids)',
            { replacements: { owner, mk, ids }, transaction: t }
          );
        }
        // 2b) vanished 10-digit provisional ids (KYC converted to 8-digit or removed): zero PV + deactivate
        for (let i = 0; i < vanishedProv.length; i += 300) {
          const ids = vanishedProv.slice(i, i + 300);
          await sequelize.query(
            'UPDATE rcm_downline_nodes SET self_pv = 0, current_pv = 0, total_group_pv = 0, status = 0 WHERE buyer_id IN (:ids) AND month_key = :mk',
            { replacements: { ids, mk }, transaction: t }
          );
          await sequelize.query(
            'DELETE FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mk AND buyer_id IN (:ids)',
            { replacements: { owner, mk, ids }, transaction: t }
          );
        }
        // 3) any view row whose node is no longer active this month
        await sequelize.query(
          `DELETE av FROM rcm_active_view av
             JOIN rcm_downline_nodes n ON n.buyer_id = av.buyer_id
            WHERE av.owner_id = :owner AND av.month_key = :mk AND COALESCE(n.self_pv, 0) <= :eps`,
          { replacements: { owner, mk, eps: MONEY_EPS }, transaction: t }
        );
        // 4) buyers derived from the view itself, same transaction
        await sequelize.query(
          `UPDATE rcm_sync_state
            SET buyers = (SELECT COUNT(*) FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mk AND buyer_id <> :owner),
                inactive_members = GREATEST(0, COALESCE(total_members, 0) - COALESCE(terminated_members, 0) - (SELECT COUNT(*) FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mk AND buyer_id <> :owner)),
                updated_at = :now
          WHERE owner_id = :owner AND month_key = :mk`,
          { replacements: { owner, mk, now: new Date() }, transaction: t }
        );
      }),
    3,
    300
  );
}

// ---------------------------------------------------------------------------
// Pass 1: Priority Delta Purchaser & Reactivation Sync with Atomic Checkpoints
// ---------------------------------------------------------------------------
async function runSkeletonSync({
  session,
  root,
  month,
  year,
  state,
  io,
  knownMacroPv = 0,
  allowedLegIds = null,
  forceFullDelta = false
}) {
  const ist = getIstCalendarParts();
  const m = Number(month) || ist.month;
  const y = Number(year) || ist.year;
  const isCurrentMonth = m === ist.month && y === ist.year;
  const monthKey = buildMonthKey(m, y);
  const startedAtMs = Date.now();

  await ensureUpgradeSchemaReady();
  if (isCurrentMonth) {
    await ensureMonthRolloverReset(monthKey);
  }

  const sk = {
    state: 'CALIBRATING',
    month: m,
    year: y,
    macroPv: 0,
    processedPv: 0,
    residualPv: 0,
    coveragePct: 0,
    liveNodes: 0,
    buyers: 0,
    amountsDone: 0,
    amountsFailed: 0,
    verifiedAmt: 0,
    pendingBuyerPv: 0,
    estLow: null,
    estHigh: null,
    anomalies: 0,
    pvMismatch: 0,
    failedNodes: 0,
    finishedAt: null
  };
  state.skeleton = sk;
  state.phase = 'SKELETON';

  let rootPv = await fetchPvOnlyFull(session, root, m, y);
  if (!rootPv.ok) {
    const prof = await fetchUserProfile(session, root, m, y);
    rootPv = { ok: true, groupPv: prof.group_pv || 0, selfPv: prof.self_pv || 0 };
  }
  // Portal value is authoritative (no Math.max with a possibly stale knownMacroPv).
  sk.macroPv = round2(rootPv.groupPv > 0 ? rootPv.groupPv : parseNum(knownMacroPv));

  const [ckptMap, memberStateMap, ownerMeta] = await Promise.all([
    loadOwnerBranchCheckpoints(root, monthKey),
    loadOwnerMemberStateMap(root, monthKey),
    alertService && typeof alertService.getOwnerSyncMeta === 'function'
      ? alertService.getOwnerSyncMeta(root, { bypassCache: true })
      : Promise.resolve(null)
  ]);

  const isBaselineSeedRun = !(ownerMeta && ownerMeta.alerts_enabled_at) && ckptMap.size === 0;
  const useDeltaCheckpoints = isCurrentMonth && !forceFullDelta && ckptMap.size > 0;

  const writer = createWriter();
  const ratios = [];
  const viewRows = new Map();
  const failed = [];
  const staleBuyerIds = new Set();
  const vanishedProvisionalIds = new Set();
  const zeroedBranches = [];
  const deltaNodeIds = new Set();
  let aborted = false;
  let timedOut = false;

  const streamPending = new Map();
  let lastStreamFlushMs = Date.now();
  let lastCountRefreshMs = 0;
  let streamFlushChain = Promise.resolve();

  const flushLiveStream = async (force = false) => {
    if (!activeView || typeof activeView.upsertActiveViewBatch !== 'function') return;
    if (streamPending.size === 0) return;
    if (!force && streamPending.size < STREAM_BATCH_SIZE && Date.now() - lastStreamFlushMs < STREAM_FLUSH_MS) {
      return;
    }
    const batch = [...streamPending.values()];
    streamPending.clear();
    lastStreamFlushMs = Date.now();
    streamFlushChain = streamFlushChain
      .then(() => activeView.upsertActiveViewBatch({ ownerId: root, monthKey, rows: batch, emitSocket: true }))
      .then(() => {
        // keep rcm_sync_state.buyers tightly in sync with the view during a live crawl (throttled)
        if (Date.now() - lastCountRefreshMs >= COUNT_REFRESH_MS) {
          lastCountRefreshMs = Date.now();
          return refreshBuyerCount(root, monthKey);
        }
        return null;
      })
      .catch(() => {});
    if (force) await streamFlushChain;
  };

  const queueStreamRow = (row) => {
    if (!row || parseNum(row.self_pv) <= MONEY_EPS) return;
    streamPending.set(String(row.buyer_id), row);
    if (streamPending.size >= STREAM_BATCH_SIZE || Date.now() - lastStreamFlushMs >= STREAM_FLUSH_MS) {
      flushLiveStream(false);
    }
  };

  const refresh = () => {
    sk.coveragePct = sk.macroPv > 0 ? Math.min(100, round1((sk.processedPv / sk.macroPv) * 100)) : 100;
    sk.residualPv = round2(Math.max(0, sk.macroPv - sk.processedPv));
    const unknownPv = Math.max(0, sk.pendingBuyerPv) + Math.max(0, sk.residualPv);
    if (unknownPv <= MONEY_EPS) {
      sk.estLow = sk.verifiedAmt;
      sk.estHigh = sk.verifiedAmt;
    } else if (ratios.length >= 3) {
      const sorted = [...ratios].sort((a, b) => a - b);
      const lo = sorted[Math.floor(0.1 * (sorted.length - 1))];
      const hi = sorted[Math.floor(0.9 * (sorted.length - 1))];
      sk.estLow = round2(sk.verifiedAmt + unknownPv * lo);
      sk.estHigh = round2(sk.verifiedAmt + unknownPv * hi);
    } else {
      sk.estLow = round2(sk.verifiedAmt + unknownPv * 1.6);
      sk.estHigh = round2(sk.verifiedAmt + unknownPv * 2.1);
    }
  };

  // Scoped to THIS owner's subtree via rcm_tree_members (fallback to root_buyer_id if tree_members empty).
  const prevNodeMap = new Map();
  const prevProvKidsByParent = new Map();
  if (sequelize && isCurrentMonth) {
    try {
      let [prevRows] = await sequelize.query(
        `SELECT n.buyer_id, n.self_pv, n.total_group_pv, n.repurchase_amt, n.parent_id, n.leg_type, n.level, n.name, n.status, n.root_buyer_id
           FROM (
             SELECT :root AS buyer_id
             UNION
             SELECT tm.buyer_id FROM rcm_tree_members tm WHERE tm.owner_id = :root
           ) s
           JOIN rcm_downline_nodes n ON n.buyer_id = s.buyer_id
          WHERE n.month_key = :monthKey
          LIMIT :cap`,
        { replacements: { root: Number(root), monthKey, cap: MAX_NESTED_SET_NODES } }
      ).catch(() => [[]]);
      if (!prevRows || prevRows.length <= 1) {
        [prevRows] = await sequelize.query(
          `SELECT buyer_id, self_pv, total_group_pv, repurchase_amt, parent_id, leg_type, level, name, status, root_buyer_id
             FROM rcm_downline_nodes
            WHERE month_key = :monthKey AND root_buyer_id = :root
            LIMIT :cap`,
          { replacements: { root: Number(root), monthKey, cap: MAX_NESTED_SET_NODES } }
        ).catch(() => [[]]);
      }
      let n = 0;
      for (const r of prevRows || []) {
        const bid = String(r.buyer_id);
        const rec = {
          selfPv: parseNum(r.self_pv),
          groupPv: parseNum(r.total_group_pv),
          amt: parseNum(r.repurchase_amt),
          parentId: r.parent_id ? String(r.parent_id) : null,
          leg: r.leg_type || null,
          level: Number(r.level || 0),
          name: r.name || '',
          status: r.status !== undefined && r.status !== null ? Number(r.status) : 1,
          rootBuyerId: r.root_buyer_id ? Number(r.root_buyer_id) : null
        };
        prevNodeMap.set(bid, rec);
        if (rec.parentId && /^\d{10}$/.test(bid)) {
          let list = prevProvKidsByParent.get(rec.parentId);
          if (!list) { list = []; prevProvKidsByParent.set(rec.parentId, list); }
          list.push({ id: bid, name: rec.name, selfPv: rec.selfPv, groupPv: rec.groupPv, status: rec.status });
        }
        if (++n % 1000 === 0) await yieldLoop();
      }
    } catch {}
  }

  const priorSelfOf = (id) => {
    const ms = memberStateMap.get(String(id));
    if (ms) return ms.lastPv;
    const pr = prevNodeMap.get(String(id));
    return pr ? pr.selfPv : 0;
  };

  // Atomic parent checkpoint tracking: a node's checkpoint commits ONLY after all its pending work finished.
  const branchMeta = new Map();
  const markBranchDone = async (nodeId) => {
    let cur = String(nodeId || '');
    while (cur) {
      const meta = branchMeta.get(cur);
      if (!meta) break;
      meta.pending -= 1;
      if (meta.pending <= 0) {
        branchMeta.delete(cur);
        if (!meta.failed && !aborted && !timedOut) {
          await commitBranchCheckpoint(root, monthKey, cur, {
            groupPv: meta.groupPv,
            memberCnt: meta.memberCnt
          });
        }
        cur = meta.parentId ? String(meta.parentId) : '';
      } else {
        break;
      }
    }
  };

  const failBranchAncestors = (nodeId) => {
    let cur = String(nodeId || '');
    while (cur) {
      const meta = branchMeta.get(cur);
      if (!meta) break;
      meta.failed = true;
      cur = meta.parentId ? String(meta.parentId) : '';
    }
  };

  const NODE_BATCH_SIZE = Math.max(25, Number(process.env.RCM_NODE_BATCH_SIZE || 150));
  const NODE_BATCH_MS = 1500;
  const nodeBatchMap = new Map();
  let lastNodeFlushMs = Date.now();

  const flushNodeBatch = async (force = false) => {
    if (nodeBatchMap.size === 0) return;
    if (!force && nodeBatchMap.size < NODE_BATCH_SIZE && (Date.now() - lastNodeFlushMs) < NODE_BATCH_MS) return;

    const entries = [...nodeBatchMap.values()];
    nodeBatchMap.clear();
    lastNodeFlushMs = Date.now();

    const phNameLookupIds = [...new Set(
      entries
        .filter((r) => Object.prototype.hasOwnProperty.call(r, 'name') && isPlaceholderAssociateName(r.name))
        .map((r) => String(r.buyer_id || '').trim())
        .filter(Boolean)
    )];
    if (phNameLookupIds.length > 0 && sequelize) {
      const dbNameMap = new Map();
      const existsInDb = new Set();
      try {
        const existingRows = await sequelize.query(
          'SELECT buyer_id, name FROM rcm_downline_nodes WHERE buyer_id IN (:ids)',
          { replacements: { ids: phNameLookupIds }, type: sequelize.QueryTypes.SELECT }
        ).catch(() => []);
        for (const er of (Array.isArray(existingRows) ? existingRows : [])) {
          const idKey = String(er.buyer_id || '').trim();
          existsInDb.add(idKey);
          const n = String(er.name || '').trim();
          if (n && !isPlaceholderAssociateName(n)) dbNameMap.set(idKey, n);
        }
        const stillMissing = phNameLookupIds.filter((id) => !dbNameMap.has(id));
        if (stillMissing.length > 0) {
          const idRows = await sequelize.query(
            'SELECT buyer_id, name FROM rcm_identities WHERE buyer_id IN (:ids)',
            { replacements: { ids: stillMissing }, type: sequelize.QueryTypes.SELECT }
          ).catch(() => []);
          for (const ir of (Array.isArray(idRows) ? idRows : [])) {
            const idKey = String(ir.buyer_id || '').trim();
            const n = String(ir.name || '').trim();
            if (n && !isPlaceholderAssociateName(n)) dbNameMap.set(idKey, n);
          }
        }
      } catch (_) {}
      for (const r of entries) {
        if (!Object.prototype.hasOwnProperty.call(r, 'name') || !isPlaceholderAssociateName(r.name)) continue;
        const idKey = String(r.buyer_id || '').trim();
        if (dbNameMap.has(idKey)) {
          r.name = dbNameMap.get(idKey);
        } else if (existsInDb.has(idKey)) {
          delete r.name;
        }
      }
    }

    const rawAttrs = DownlineNode && DownlineNode.rawAttributes ? DownlineNode.rawAttributes : null;
    const groups = new Map();
    for (const row of entries) {
      const sig = Object.keys(row).sort().join(',');
      let g = groups.get(sig);
      if (!g) { g = []; groups.set(sig, g); }
      g.push(row);
    }

    for (const group of groups.values()) {
      const updateCols = Object.keys(group[0]).filter(
        (k) => k !== 'buyer_id' && (!rawAttrs || Object.prototype.hasOwnProperty.call(rawAttrs, k))
      );
      let bulkOk = false;
      if (DownlineNode && typeof DownlineNode.bulkCreate === 'function' && updateCols.length > 0) {
        try {
          await dbRetry(() => DownlineNode.bulkCreate(group, { updateOnDuplicate: updateCols }), 3, 250);
          bulkOk = true;
        } catch (err) {
          console.warn(`[DB BULK UPSERT FALLBACK] (${group.length} rows):`, err.message);
        }
      }
      if (!bulkOk) {
        for (const row of group) {
          await safeUpsert(DownlineNode, row, `skeleton ${row.buyer_id}`, { rethrow: true });
        }
      }
    }

    if (sequelize && monthKeyColumnReady && (!rawAttrs || !rawAttrs.month_key)) {
      const ids = entries.map((r) => r.buyer_id).filter(Boolean);
      if (ids.length > 0) {
        await dbRetry(
          () => sequelize.query(
            'UPDATE rcm_downline_nodes SET month_key = :mk WHERE buyer_id IN (:ids)',
            { replacements: { mk: String(monthKey), ids } }
          ),
          2,
          200
        ).catch(() => {});
      }
    }
  };

  const writeNode = async (fields) => {
    const existingPrev = prevNodeMap.get(String(fields.buyer_id));
    const preservedRoot = existingPrev?.rootBuyerId ? Number(existingPrev.rootBuyerId) : Number(root);
    const payload = {
      ...fields,
      buyer_id: String(fields.buyer_id),
      dist_no: String(fields.buyer_id),
      root_buyer_id: preservedRoot,
      month_key: monthKey,
      last_synced_at: new Date()
    };
    if (
      (payload.status === undefined || payload.status === null) &&
      existingPrev &&
      Number(existingPrev.status) === 0 &&
      round2(payload.self_pv ?? payload.current_pv ?? 0) <= MONEY_EPS
    ) {
      payload.status = 0;
    }
    if (fields.parent_id) {
      payload.parent_id = String(fields.parent_id);
      payload.parent_dist_no = String(fields.parent_id);
    } else {
      delete payload.parent_id;
      delete payload.parent_dist_no;
    }
    const prevQueued = nodeBatchMap.get(payload.buyer_id);
    const mergedPayload = prevQueued ? { ...prevQueued, ...payload } : payload;
    if (prevQueued && !isPlaceholderAssociateName(prevQueued.name) && isPlaceholderAssociateName(payload.name)) {
      mergedPayload.name = prevQueued.name;
    }
    nodeBatchMap.set(payload.buyer_id, mergedPayload);
    if (nodeBatchMap.size >= NODE_BATCH_SIZE || (Date.now() - lastNodeFlushMs) >= NODE_BATCH_MS) {
      await flushNodeBatch(false);
    }
  };

  const evaluateAndRecordBuyer = async ({
    buyerId,
    name,
    leg,
    level,
    parentId,
    selfPv,
    amt,
    amtKnown,
    isTerminatedFlag,
    pvDropped = false
  }) => {
    const idStr = String(buyerId);
    const mState = memberStateMap.get(idStr) || null;
    const prevRec = prevNodeMap.get(idStr) || null;
    const priorSelfPv = mState ? mState.lastPv : (prevRec ? prevRec.selfPv : 0);
    const priorState = mState
      ? mState.lastState
      : (prevRec && prevRec.status === 0 ? 'T' : (priorSelfPv > MONEY_EPS ? 'A' : 'I'));

    let purchaseCount = mState ? Math.max(1, mState.purchaseCount) : 1;
    let prevPvOut = mState && mState.lastPv > MONEY_EPS && selfPv > mState.lastPv + MONEY_EPS
      ? mState.lastPv
      : 0;
    let lastAddedPvOut = prevPvOut > 0 ? round2(selfPv - prevPvOut) : round2(selfPv);
    let reactivatedOut = Boolean(mState?.reactivatedAt);

    if (alertService && isCurrentMonth && idStr !== String(root) && typeof alertService.recordMemberEvent === 'function') {
      const evRes = await alertService.recordMemberEvent({
        ownerId: root,
        buyerId: idStr,
        buyerName: name || (prevRec && prevRec.name) || '',
        leg: leg || (prevRec && prevRec.leg) || '',
        level: level || (prevRec && prevRec.level) || 0,
        newPv: round2(selfPv),
        newAmt: round2(amt),
        prevPv: priorSelfPv,
        prevState: priorState,
        isTerminated: Boolean(isTerminatedFlag),
        isPvDrop: Boolean(pvDropped),
        silentMode: isBaselineSeedRun || Boolean(pvDropped),
        parentId: parentId || (prevRec && prevRec.parentId) || null,
        monthKey
      });

      if (evRes && evRes.state) {
        purchaseCount = Math.max(1, Number(evRes.state.purchase_count || 1));
        prevPvOut = round2(evRes.state.prev_pv || 0);
        lastAddedPvOut = prevPvOut > 0 ? round2(selfPv - prevPvOut) : round2(selfPv);
        reactivatedOut = Boolean(evRes.state.reactivated);
        memberStateMap.set(idStr, {
          lastPv: round2(selfPv),
          lastAmt: round2(amt),
          lastState: evRes.state.last_state || 'A',
          purchaseCount,
          firstPurchaseAt: evRes.state.first_purchase_at || null,
          lastPurchaseAt: evRes.state.last_purchase_at || null,
          reactivatedAt: evRes.state.reactivated ? new Date() : null
        });
      }
    }

    if (pvDropped) {
      // A return/cancellation is NOT a purchase: never show the full PV as "last added".
      prevPvOut = 0;
      lastAddedPvOut = 0;
    }

    const viewEntry = {
      buyer_id: idStr,
      parent_id: parentId || null,
      name: name || (prevRec && prevRec.name) || `Associate #${idStr}`,
      leg: leg || (prevRec && prevRec.leg) || null,
      depth: level || 0,
      self_pv: round2(selfPv),
      amt: round2(amt),
      amt_known: amtKnown ? 1 : 0,
      member_state: 'A',
      purchase_count: purchaseCount,
      prev_pv: prevPvOut,
      last_added_pv: lastAddedPvOut,
      reactivated: reactivatedOut ? 1 : 0
    };

    if (viewRows.size < MAX_VIEW_ROWS || viewRows.has(idStr)) {
      const existingVr = viewRows.get(idStr);
      viewRows.set(idStr, { ...(existingVr || {}), ...viewEntry });
    }
    queueStreamRow(viewEntry);
  };

  const stack = new MaxHeap();
  let powerLeg = null;
  stack.push({
    type: 'live',
    id: root,
    groupPv: sk.macroPv,
    parent: null,
    level: 0,
    name: null,
    leg: null,
    priorityScore: 1e11
  });
  let inFlight = 0;

  const processLive = async (item) => {
    if (Date.now() - startedAtMs > MAX_SKELETON_MS) {
      timedOut = true;
      failBranchAncestors(item.id);
      return;
    }

    portalGovernor.claimNode(item.id, 'crawl');
    const kids = await fetchPvChildren(session, item.id, m, y)
      .finally(() => portalGovernor.releaseNode(item.id, 'crawl'));
    const kidsSum = kids.reduce((s, k) => s + k.groupPv, 0);

    // Detect vanished 10-digit provisional IDs (KYC converted to 8-digit or removed)
    if (isCurrentMonth && kids._complete === true && kids.length > 0) {
      const prevProvList = prevProvKidsByParent.get(String(item.id));
      if (prevProvList && prevProvList.length > 0) {
        const liveKidIds = new Set(kids.map((k) => String(k.id)));
        const missingProv = prevProvList.filter(
          (p) => !liveKidIds.has(p.id) && (p.selfPv > MONEY_EPS || p.groupPv > MONEY_EPS || p.status === 1)
        );
        if (missingProv.length > 0) {
          const normName = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, ' ');
          const livePermNames = new Set(
            kids
              .filter((k) => !/^\d{10}$/.test(String(k.id)) && k.name)
              .map((k) => normName(k.name))
              .filter((s) => s.length >= 5)
          );
          const matchedByName = [];
          const unmatched = [];
          for (const p of missingProv) {
            const nn = normName(p.name);
            if (nn.length >= 5 && livePermNames.has(nn)) matchedByName.push(p.id);
            else unmatched.push(p);
          }
          const confirmedGone = [...matchedByName];
          if (unmatched.length > 0 && kids.length <= 100) {
            const confirmKids = await fetchPvChildren(session, item.id, m, y).catch((e) => {
              if (e && e.message === 'SESSION_EXPIRED') throw e;
              return null;
            });
            if (confirmKids && confirmKids._complete === true && confirmKids.length > 0) {
              const confirmIds = new Set(confirmKids.map((k) => String(k.id)));
              for (const u of unmatched) {
                if (!confirmIds.has(u.id)) confirmedGone.push(u.id);
              }
            }
          }
          for (const vid of confirmedGone) {
            if (!vanishedProvisionalIds.has(vid)) {
              vanishedProvisionalIds.add(vid);
              staleBuyerIds.add(vid);
              console.log(`[PROVISIONAL AUTO-ZERO] owner=${root} parent=${item.id} vanished=${vid}`);
            }
          }
        }
      }
    }
    let selfPv = round2(item.groupPv - kidsSum);
    if (selfPv < 0) selfPv = 0;

    sk.liveNodes += 1;
    sk.processedPv = round2(sk.processedPv + selfPv);
    state.count = Math.max(state.count, sk.liveNodes);

    const payload = {
      buyer_id: item.id,
      total_group_pv: round2(item.groupPv),
      self_pv: round2(selfPv),
      current_pv: round2(selfPv),
      level: item.level,
      name: item.name || `Associate #${item.id}`
    };
    if (item.parent) payload.parent_id = String(item.parent);
    if (item.leg && Number(item.level) === 1) payload.leg_type = item.leg;
    await writer.add(() => writeNode(payload));

    const prevRec = prevNodeMap.get(String(item.id));
    const mState = memberStateMap.get(String(item.id));
    const priorSelf = mState ? mState.lastPv : (prevRec ? prevRec.selfPv : 0);
    const wasTerm = Boolean((mState && mState.lastState === 'T') || (prevRec && prevRec.status === 0));
    const knownAmt = mState ? mState.lastAmt : (prevRec ? prevRec.amt : 0);
    const needsAmtCall =
      isCurrentMonth &&
      (Math.abs(selfPv - priorSelf) > MONEY_EPS || wasTerm || knownAmt <= 0 || isBaselineSeedRun);

    const deferredWork = [];
    const deferredLeafMeta = [];

    if (selfPv <= MONEY_EPS && priorSelf > MONEY_EPS) {
      // buyer no longer has self PV (return / cancelled bill): must leave rcm_active_view
      staleBuyerIds.add(String(item.id));
    }

    if (selfPv > MONEY_EPS) {
      sk.buyers += 1;
      if (needsAmtCall) {
        sk.pendingBuyerPv = round2(sk.pendingBuyerPv + selfPv);
        deferredWork.push({
          type: 'amt',
          id: item.id,
          selfPv,
          leg: item.leg,
          level: item.level,
          parent: item.parent,
          name: item.name,
          wasTerm,
          priorityScore: 1e12 + (selfPv - priorSelf)
        });
      } else {
        sk.amountsDone += 1;
        sk.verifiedAmt = round2(sk.verifiedAmt + knownAmt);
        const reuseWrite = {
          ...payload,
          repurchase_amt: round2(knownAmt),
          status: 1,
          terminated: 0
        };
        await writer.add(() => writeNode(reuseWrite));
        await evaluateAndRecordBuyer({
          buyerId: item.id,
          name: item.name || prevRec?.name,
          leg: item.leg || prevRec?.leg,
          level: item.level,
          parentId: item.parent,
          selfPv,
          amt: knownAmt,
          amtKnown: true,
          isTerminatedFlag: false
        });
      }
    }

    const enrichedKids = kids.map((k, idx) => {
      const ckpt = ckptMap.get(String(k.id));
      const prevK = prevNodeMap.get(String(k.id));
      const baseGroupPv = ckpt ? ckpt.groupPv : (prevK ? prevK.groupPv : 0);
      const pvJump = round2(k.groupPv - baseGroupPv);
      return { k, idx, ckpt, prevK, pvJump };
    });

    if (item.id === root && enrichedKids.length >= 2) {
      let maxPv = -1;
      let maxIdx = 0;
      for (const ek of enrichedKids) {
        if (ek.k.groupPv > maxPv) { maxPv = ek.k.groupPv; maxIdx = ek.idx; }
      }
      powerLeg = legLabel(maxIdx);
    }
    enrichedKids.sort((a, b) => Math.abs(b.pvJump) - Math.abs(a.pvJump) || b.k.groupPv - a.k.groupPv);

    for (let ei = 0; ei < enrichedKids.length; ei += 1) {
      const { k, idx, ckpt, prevK, pvJump } = enrichedKids[ei];
      if (ei > 0 && ei % 200 === 0) await yieldLoop();

      if (k.groupPv <= 0) {
        // Whole branch dropped to 0 (all returned/cancelled): remove it instead of silently skipping.
        if (priorSelfOf(k.id) > MONEY_EPS || (ckpt && ckpt.groupPv > MONEY_EPS) || (prevK && prevK.groupPv > MONEY_EPS)) {
          staleBuyerIds.add(String(k.id));
          zeroedBranches.push(String(k.id));
          await commitBranchCheckpoint(root, monthKey, k.id, { groupPv: 0 });
        }
        continue;
      }
      if (item.id === root && allowedLegIds && !allowedLegIds.has(String(k.id))) {
        sk.processedPv = round2(sk.processedPv + k.groupPv);
        continue;
      }

      const leg = item.id === root ? legLabel(idx) : item.leg;
      const isLeaf =
        k.showDownLink === false ||
        k.showDownLink === 0 ||
        String(k.showDownLink).toLowerCase() === 'false' ||
        String(k.showDownLink).toUpperCase() === 'N';

      const branchHasDelta =
        !useDeltaCheckpoints ||
        !ckpt ||
        Math.abs(k.groupPv - ckpt.groupPv) > MONEY_EPS;

      if (!branchHasDelta) {
        sk.processedPv = round2(sk.processedPv + k.groupPv);
        continue;
      }

      if (isLeaf) {
        const leafSelf = round2(k.groupPv);
        sk.liveNodes += 1;
        sk.processedPv = round2(sk.processedPv + leafSelf);
        state.count = Math.max(state.count, sk.liveNodes);

        const leafPayload = {
          buyer_id: k.id,
          parent_id: String(item.id),
          total_group_pv: leafSelf,
          self_pv: leafSelf,
          current_pv: leafSelf,
          level: item.level + 1,
          name: k.name || `Associate #${k.id}`
        };
        if (leg && Number(item.level) === 0) leafPayload.leg_type = leg;
        await writer.add(() => writeNode(leafPayload));

        const leafState = memberStateMap.get(String(k.id));
        const leafPriorSelf = leafState ? leafState.lastPv : (prevK ? prevK.selfPv : 0);
        const leafWasTerm = Boolean(
          k.terminated ||
          (leafState && leafState.lastState === 'T') ||
          (prevK && prevK.status === 0)
        );
        const leafKnownAmt = leafState ? leafState.lastAmt : (prevK ? prevK.amt : 0);
        const leafNeedsAmt =
          isCurrentMonth &&
          (Math.abs(leafSelf - leafPriorSelf) > MONEY_EPS || leafWasTerm || leafKnownAmt <= 0 || isBaselineSeedRun);

        if (leafSelf > MONEY_EPS) {
          sk.buyers += 1;
          if (leafNeedsAmt) {
            sk.pendingBuyerPv = round2(sk.pendingBuyerPv + leafSelf);
            deferredLeafMeta.push({
              id: String(k.id),
              meta: {
                parentId: String(item.id),
                groupPv: leafSelf,
                memberCnt: 0,
                pending: 1,
                failed: false
              }
            });
            deferredWork.push({
              type: 'amt',
              id: k.id,
              selfPv: leafSelf,
              leg,
              level: item.level + 1,
              parent: item.id,
              name: k.name,
              wasTerm: leafWasTerm,
              isLeafNode: true,
              priorityScore: 1e12 + (leafSelf - leafPriorSelf)
            });
          } else {
            sk.amountsDone += 1;
            sk.verifiedAmt = round2(sk.verifiedAmt + leafKnownAmt);
            await evaluateAndRecordBuyer({
              buyerId: k.id,
              name: k.name || prevK?.name,
              leg: leg || prevK?.leg,
              level: item.level + 1,
              parentId: item.id,
              selfPv: leafSelf,
              amt: leafKnownAmt,
              amtKnown: true,
              isTerminatedFlag: leafWasTerm
            });
            await commitBranchCheckpoint(root, monthKey, k.id, { groupPv: leafSelf, memberCnt: 0 });
          }
        }
      } else {
        if (deltaNodeIds.size < 500) deltaNodeIds.add(String(k.id));
        deferredWork.push({
          type: 'live',
          id: k.id,
          groupPv: k.groupPv,
          parent: item.id,
          level: item.level + 1,
          name: k.name,
          leg,
          priorityScore: ((leg && powerLeg && leg !== powerLeg) ? 5e10 : 0) + Math.max(0, pvJump) * 1000 + k.groupPv
        });
      }
    }

    if (deferredWork.length > 0) {
      branchMeta.set(String(item.id), {
        parentId: item.parent ? String(item.parent) : null,
        groupPv: round2(item.groupPv),
        memberCnt: kids.length,
        pending: deferredWork.length,
        failed: false
      });
      for (const lm of deferredLeafMeta) {
        branchMeta.set(lm.id, lm.meta);
      }
      stack.push(...deferredWork);
    } else {
      await commitBranchCheckpoint(root, monthKey, item.id, {
        groupPv: round2(item.groupPv),
        memberCnt: kids.length
      });
      await markBranchDone(item.parent);
    }
  };

  const processAmt = async (item) => {
    if (Date.now() - startedAtMs > MAX_SKELETON_MS) {
      timedOut = true;
      failBranchAncestors(item.id);
      return;
    }

    const info = await fetchDistributorInfo(session, item.id);
    sk.pendingBuyerPv = round2(Math.max(0, sk.pendingBuyerPv - item.selfPv));
    if (!info.ok) {
      sk.amountsFailed += 1;
      failBranchAncestors(item.id);
      await markBranchDone(item.id);
      return;
    }

    sk.amountsDone += 1;
    sk.verifiedAmt = round2(sk.verifiedAmt + info.amt);
    if (info.pv > 0 && ratios.length < MAX_RATIOS) {
      ratios.push(info.amt / info.pv);
    }

    // 2-step PV-drop verification (returns / cancelled bills): never Math.max, never overwrite on a single flaky read.
    const priorStored = priorSelfOf(item.id);
    const candidatePv = round2(info.selfPv > 0 ? info.selfPv : item.selfPv);
    const pvRes = await resolveSelfPv({
      session,
      id: item.id,
      month: m,
      year: y,
      candidatePv,
      storedPv: priorStored
    });
    const finalPv = round2(pvRes.pv);
    if (pvRes.dropped) sk.pvMismatch += 1;
    if (!pvRes.verified) sk.anomalies += 1;

    const hasAuthTerm = Boolean(info && info.ok && typeof info.terminated === 'boolean');
    const isTermFlag = hasAuthTerm ? info.terminated : Boolean(item.wasTerm);
    const dbStatus = finalPv > MONEY_EPS ? 1 : (isTermFlag ? 0 : 1);

    const nodeWrite = {
      buyer_id: item.id,
      repurchase_amt: round2(info.amt),
      self_pv: finalPv,
      current_pv: finalPv,
      status: dbStatus,
      terminated: dbStatus === 0 ? 1 : 0
    };
    if (item.parent) nodeWrite.parent_id = String(item.parent);
    if (item.leg && Number(item.level) === 1) nodeWrite.leg_type = item.leg;
    if (info.name) nodeWrite.name = info.name;
    await writer.add(() => writeNode(nodeWrite));

    if (finalPv <= MONEY_EPS) {
      staleBuyerIds.add(String(item.id));
    } else {
      staleBuyerIds.delete(String(item.id));
      const existingVr = viewRows.get(String(item.id));
      await evaluateAndRecordBuyer({
        buyerId: item.id,
        name: info.name || item.name || existingVr?.name || '',
        leg: item.leg || existingVr?.leg || '',
        level: item.level || 0,
        parentId: item.parent || existingVr?.parent_id || null,
        selfPv: finalPv,
        amt: round2(info.amt),
        amtKnown: true,
        isTerminatedFlag: isTermFlag,
        pvDropped: pvRes.dropped
      });
    }

    const existingName = viewRows.get(String(item.id))?.name;
    await writer.add(() =>
      safeUpsert(
        MemberMonthlySnapshot,
        (() => {
          const snapName = info.name || item.name || existingName || '';
          const payload = {
            buyer_id: String(item.id),
            month_key: monthKey,
            pv: finalPv,
            self_pv: finalPv,
            repurchase_amt: round2(info.amt),
            status: dbStatus,
            snapshotted_at: new Date()
          };
          if (!isPlaceholderAssociateName(snapName)) {
            payload.name = String(snapName).trim().slice(0, 100);
          }
          return payload;
        })(),
        `MemberMonthlySnapshot ${item.id}`,
        { rethrow: true }
      )
    );

    // FIX: decrement THIS node's own counter (was item.parent for non-leaf => premature/never checkpoint commits)
    await markBranchDone(item.id);
  };

  const worker = async () => {
    while (!aborted && !timedOut) {
      const item = stack.pop();
      if (!item) {
        if (inFlight === 0) return;
        await sleep(30);
        continue;
      }
      inFlight += 1;
      try {
        if (item.type === 'amt') await processAmt(item);
        else await processLive(item);
      } catch (err) {
        failBranchAncestors(item.id);
        if (err.message === 'SESSION_EXPIRED') {
          aborted = true;
          state.error = 'SESSION_EXPIRED';
        } else if (isPortalStop(err.message)) {
          aborted = true;
          state.error = 'PORTAL_PAUSED';
        } else if (item.type === 'live') {
          failed.push(item);
          sk.failedNodes += 1;
        } else {
          sk.amountsFailed += 1;
        }
      } finally {
        inFlight -= 1;
      }
    }
  };

  if (sk.macroPv > 0) {
    await Promise.all(Array.from({ length: Math.min(SKELETON_WORKERS, 3) }, worker));
  }

  await writer.drain();
  try { await flushNodeBatch(true); } catch (err) { sk.amountsFailed += 1; console.warn('[NODE BATCH DRAIN WARN]:', err.message); }
  await flushLiveStream(true);
  if (writer.failures > 0) sk.amountsFailed += writer.failures; // failed writes => never a false VERIFIED
  refresh();

  const isExactVerified = Math.abs(sk.macroPv - sk.processedPv) <= MONEY_EPS && sk.amountsFailed === 0 && !aborted && !timedOut;
  sk.state = isExactVerified ? 'VERIFIED' : 'BOUNDED';
  sk.timedOut = Boolean(timedOut);
  sk.finishedAt = new Date();
  console.log(
    `[SKELETON DONE] owner=${root} state=${sk.state} processed=${sk.processedPv} macro=${sk.macroPv} failed=${sk.amountsFailed} timedOut=${timedOut} aborted=${aborted} vanishedProv=${vanishedProvisionalIds.size} ckptUsed=${useDeltaCheckpoints} ms=${Date.now() - startedAtMs}`
  );

  if (activeView) {
    try {
      const allViewList = [...viewRows.values()];
      if (allViewList.length > 0 || (isExactVerified && !useDeltaCheckpoints)) {
        const CHUNK = 500;
        for (let i = 0; i < Math.max(1, allViewList.length); i += CHUNK) {
          const slice = allViewList.slice(i, i + CHUNK);
          await activeView.replaceOwnerView({
            ownerId: root,
            monthKey,
            rows: slice,
            deleteStale: i === 0 && isExactVerified && !useDeltaCheckpoints && allViewList.length <= CHUNK
          });
          await yieldLoop();
        }
      }
      await activeView.saveSyncState({ ownerId: root, monthKey, sk });
    } catch (err) {
      console.warn(`[ACTIVE VIEW WARN] ${root}:`, err.message);
    }
  }

  // Atomic finalize: purge zero-PV buyers and derive rcm_sync_state.buyers from rcm_active_view (same txn).
  if (!aborted && isCurrentMonth && (!timedOut || vanishedProvisionalIds.size > 0)) {
    try {
      if (!timedOut) {
        await finalizeOwnerCounts({
          root,
          monthKey,
          staleIds: [...staleBuyerIds],
          zeroedBranchIds: zeroedBranches,
          vanishedProvisionalIds: [...vanishedProvisionalIds]
        });
      } else if (sequelize) {
        const ids = [...vanishedProvisionalIds];
        for (let i = 0; i < ids.length; i += 300) {
          const slice = ids.slice(i, i + 300);
          await sequelize.query(
            'UPDATE rcm_downline_nodes SET self_pv = 0, current_pv = 0, total_group_pv = 0, status = 0 WHERE buyer_id IN (:ids) AND month_key = :mk',
            { replacements: { ids: slice, mk: monthKey } }
          );
          await sequelize.query(
            'DELETE FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mk AND buyer_id IN (:ids)',
            { replacements: { owner: Number(root), mk: monthKey, ids: slice } }
          );
        }
        await refreshBuyerCount(root, monthKey);
      }
    } catch (err) {
      console.warn(`[FINALIZE COUNTS WARN] ${root}:`, err.message);
    }
  }

  if (!aborted && isCurrentMonth && !(ownerMeta && ownerMeta.alerts_enabled_at)) {
    if (alertService && typeof alertService.markOwnerBaselineSeeded === 'function') {
      await alertService.markOwnerBaselineSeeded(root, { enableAlerts: true });
    }
  }

  triggerCacheRefresh(root);

  state.skeletonDone = !aborted;
  if (io) {
    io.to(root).emit('tree:skeleton-complete', { ...sk, syncedCount: state.count, timedOut });
  }
  return { aborted, timedOut, skeleton: sk, deltaNodeIds: [...deltaNodeIds] };
}

let _cachedScraperRedis = undefined;
function getScraperRedis() {
  if (_cachedScraperRedis !== undefined) return _cachedScraperRedis;
  try {
    const mod = require('../config/redis');
    const client = mod?.redisClient || mod?.client || mod?.redis || (typeof mod?.getRedisClient === 'function' ? mod.getRedisClient() : mod);
    _cachedScraperRedis = client && typeof client.get === 'function' ? client : null;
  } catch {
    _cachedScraperRedis = null;
  }
  return _cachedScraperRedis;
}

const CONCURRENT_SHIELD_TTL_SEC = 45;
const BRANCH_SHIELD_TTL_SEC = Math.max(60, envNum('RCM_BRANCH_SHIELD_TTL_SEC', 600));
const PV_SIG_TTL_SEC = 300;

// Bounded TTL caches (production runs without Redis, so these must never grow unbounded).
const localShieldMap = new TtlCache(8000);
const localPvSigMap = new TtlCache(2000);
const joiningScanCooldown = new TtlCache(2000);
const inFlightBranchOwners = new Map();
const inFlightClaimTs = new Map();
const INFLIGHT_CLAIM_TTL_MS = 30 * 60 * 1000;

setInterval(() => {
  localShieldMap.sweep();
  localPvSigMap.sweep();
  joiningScanCooldown.sweep();
  const now = Date.now();
  for (const [k, ts] of inFlightClaimTs) {
    if (now - ts > INFLIGHT_CLAIM_TTL_MS) {
      inFlightClaimTs.delete(k);
      inFlightBranchOwners.delete(k);
    }
  }
}, 60 * 1000).unref();

function claimInFlightNodes(nodeIds, ownerRootId) {
  const owner = String(ownerRootId);
  const now = Date.now();
  for (const id of nodeIds || []) {
    const k = String(id || '').trim();
    if (k && !inFlightBranchOwners.has(k)) {
      inFlightBranchOwners.set(k, owner);
      inFlightClaimTs.set(k, now);
    }
  }
}

function releaseInFlightNodesByOwner(ownerRootId) {
  const owner = String(ownerRootId);
  for (const [k, v] of inFlightBranchOwners.entries()) {
    if (v === owner) {
      inFlightBranchOwners.delete(k);
      inFlightClaimTs.delete(k);
    }
  }
}

function isNodeClaimedByOtherCrawl(nodeId, selfRootId) {
  const owner = inFlightBranchOwners.get(String(nodeId));
  return Boolean(owner && owner !== String(selfRootId));
}

async function isBranchFreshlyShielded(nodeId) {
  if (localShieldMap.get(`branch:${String(nodeId)}`)) return true;

  const r = getScraperRedis();
  if (!r) return false;
  try {
    return Boolean(await r.get(`rcm:branch_shield:${String(nodeId)}`));
  } catch {
    return false;
  }
}

async function markBranchShielded(nodeIds, ttlSec = BRANCH_SHIELD_TTL_SEC) {
  const clean = [...new Set((nodeIds || []).map((x) => String(x || '').trim()).filter(Boolean))];
  if (clean.length === 0) return;
  for (let i = 0; i < Math.min(clean.length, 2000); i++) {
    localShieldMap.set(`branch:${clean[i]}`, 1, ttlSec * 1000);
  }
  const nowStr = String(Date.now());
  const r = getScraperRedis();
  if (!r) return;
  try {
    const CHUNK = 300;
    for (let i = 0; i < clean.length; i += CHUNK) {
      const slice = clean.slice(i, i + CHUNK);
      if (typeof r.pipeline === 'function') {
        const pipe = r.pipeline();
        for (const id of slice) pipe.set(`rcm:branch_shield:${id}`, nowStr, 'EX', ttlSec);
        await pipe.exec();
      } else if (typeof r.setEx === 'function') {
        await Promise.all(slice.map((id) => r.setEx(`rcm:branch_shield:${id}`, ttlSec, nowStr)));
      }
    }
  } catch {}
}

async function findActiveAncestorCrawl(rootId) {
  const startId = String(rootId);
  if (!sequelize) return null;
  const visited = new Set([startId]);
  let cur = startId;

  for (let hop = 0; hop < 35 && cur; hop++) {
    const rows = await dbRetry(
      () =>
        sequelize.query(
          `SELECT CAST(parent_id AS CHAR) AS parent_id
             FROM rcm_downline_nodes
            WHERE buyer_id = :id
            LIMIT 1`,
          { replacements: { id: cur }, type: sequelize.QueryTypes.SELECT }
        ),
      2,
      150
    ).catch(() => []);
    const pId = String(rows?.[0]?.parent_id || '').trim();
    if (!pId || pId === '0' || pId === 'null' || visited.has(pId)) break;
    visited.add(pId);

    const activeState = activeCrawls.get(pId);
    if (activeState && activeState.running) {
      return { ancestorId: pId, mode: activeState.mode || 'DELTA' };
    }
    cur = pId;
  }
  return null;
}

async function detectMissingDirectLegs(session, rootId, directLegs = [], topPvRows = []) {
  const missingLegIds = new Set();
  const allLegIds = new Set();

  for (const l of directLegs || []) {
    const id = String(l?.buyer_id || l?.dist_no || l?.id || '').trim();
    if (id && id !== String(rootId)) allLegIds.add(id);
  }
  for (const r of topPvRows || []) {
    const id = String(r?.id || '').trim();
    if (id && id !== String(rootId)) allLegIds.add(id);
  }

  let liveDownlineKids = [];
  if (allLegIds.size === 0) {
    liveDownlineKids = await fetchDownline(session, rootId).catch(() => []);
    for (let i = 0; i < liveDownlineKids.length; i++) {
      const p = parseDownlineItem(liveDownlineKids[i], i);
      if (p?.id) allLegIds.add(String(p.id));
    }
  }

  if (allLegIds.size === 0 || !sequelize) {
    return { allLegIds, missingLegIds };
  }

  const pvMap = new Map((topPvRows || []).map((r) => [String(r.id), r]));
  const idsArr = [...allLegIds];

  const dbNodes = await dbRetry(
    () =>
      sequelize.query(
        `SELECT CAST(buyer_id AS CHAR) AS buyer_id,
                COALESCE(children_count, 0) AS children_count,
                last_synced_at
           FROM rcm_downline_nodes
          WHERE buyer_id IN (:ids)`,
        { replacements: { ids: idsArr }, type: sequelize.QueryTypes.SELECT }
      ),
    2,
    200
  ).catch(() => []);

  const dbChildCounts = await dbRetry(
    () =>
      sequelize.query(
        `SELECT CAST(parent_id AS CHAR) AS parent_id, COUNT(*) AS cnt
           FROM rcm_downline_nodes
          WHERE parent_id IN (:ids)
          GROUP BY parent_id`,
        { replacements: { ids: idsArr }, type: sequelize.QueryTypes.SELECT }
      ),
    2,
    200
  ).catch(() => []);

  const nodeMap = new Map(dbNodes.map((n) => [String(n.buyer_id), n]));
  const childCountMap = new Map(dbChildCounts.map((c) => [String(c.parent_id), Number(c.cnt || 0)]));

  for (const legId of idsArr) {
    const dbRow = nodeMap.get(legId);
    const actualDbKids = childCountMap.get(legId) || 0;
    const pvRow = pvMap.get(legId);
    const hasPortalDownline =
      pvRow &&
      pvRow.groupPv > 0 &&
      !(pvRow.showDownLink === false || pvRow.showDownLink === 0 || String(pvRow.showDownLink).toLowerCase() === 'false' || String(pvRow.showDownLink).toUpperCase() === 'N');

    if (!dbRow) {
      missingLegIds.add(legId);
    } else if (actualDbKids === 0 && (Number(dbRow.children_count || 0) > 0 || hasPortalDownline || !dbRow.last_synced_at)) {
      missingLegIds.add(legId);
    }
  }

  return { allLegIds, missingLegIds };
}

async function isShieldedRecently(distNo) {
  const key = String(distNo);
  if (localShieldMap.get(key)) return true;

  const r = getScraperRedis();
  if (!r) return false;
  try {
    return Boolean(await r.get(`rcm:shield:${key}`));
  } catch {
    return false;
  }
}

async function markShielded(ids, ttlSec = CONCURRENT_SHIELD_TTL_SEC) {
  if (!Array.isArray(ids) || ids.length === 0) return;
  const nowStr = String(Date.now());

  for (let i = 0; i < Math.min(ids.length, 5000); i++) {
    localShieldMap.set(String(ids[i]), 1, ttlSec * 1000);
  }

  const r = getScraperRedis();
  if (!r) return;
  try {
    const CHUNK = 300;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      if (typeof r.pipeline === 'function') {
        const pipe = r.pipeline();
        for (const id of slice) pipe.set(`rcm:shield:${id}`, nowStr, 'EX', ttlSec);
        await pipe.exec();
      } else if (typeof r.setEx === 'function') {
        await Promise.all(slice.map((id) => r.setEx(`rcm:shield:${id}`, ttlSec, nowStr)));
      } else if (typeof r.set === 'function') {
        await Promise.all(slice.map((id) =>
          r.set(`rcm:shield:${id}`, nowStr, { EX: ttlSec })
            .catch(() => r.set(`rcm:shield:${id}`, nowStr, 'EX', ttlSec))
        ));
      }
    }
  } catch (err) {
    console.warn('[SHIELD STAMP WARN]:', err.message);
  }
}

async function getLastPvSig(distNo, monthKey) {
  const k = `${distNo}:${monthKey}`;
  const mem = localPvSigMap.get(k);
  if (mem) return mem;

  const r = getScraperRedis();
  if (!r) return null;
  try {
    return await r.get(`rcm:pv_sig:${k}`);
  } catch {
    return null;
  }
}

async function setLastPvSig(distNo, monthKey, sig, ttlSec = PV_SIG_TTL_SEC) {
  const k = `${distNo}:${monthKey}`;
  localPvSigMap.set(k, String(sig), ttlSec * 1000);

  const r = getScraperRedis();
  if (!r) return;
  try {
    if (typeof r.setEx === 'function') await r.setEx(`rcm:pv_sig:${k}`, ttlSec, String(sig));
    else if (typeof r.set === 'function') {
      await r.set(`rcm:pv_sig:${k}`, String(sig), { EX: ttlSec })
        .catch(() => r.set(`rcm:pv_sig:${k}`, String(sig), 'EX', ttlSec));
    }
  } catch {}
}

// ---------------------------------------------------------------------------
// Pass 2 & Pass 3: Structure Crawl (Skips Terminated & Zero-Delta)
// ---------------------------------------------------------------------------
async function pickDeltaCandidates(rootId, limit = DELTA_SCAN_LIMIT, excludeLegIds = null, ckptMap = null) {
  const rootStr = String(rootId);
  const candidates = [rootStr];
  if (!sequelize) return candidates;
  const maxPool = Math.max((Number(limit) || 800) * 3, 1200);

  try {
    const collected = [];
    const seenNodes = new Set([rootStr]);

    // 0) Priority: any-depth PV-gap parents inside this owner's tree (fixes deep >25 missing branches)
    const rootNum = Number(rootId);
    const gapLimit = Math.min(Math.max(120, Math.floor((Number(limit) || 800) * 0.6)), 500);
    if (Number.isFinite(rootNum) && rootNum > 0) {
      const gapRows = await dbRetry(
        () =>
          sequelize.query(
            `SELECT CAST(p.buyer_id AS CHAR) AS buyer_id,
                    (COALESCE(p.total_group_pv, 0) - COALESCE(p.self_pv, 0) - COALESCE((
                      SELECT SUM(COALESCE(c.total_group_pv, 0))
                        FROM rcm_downline_nodes c
                       WHERE c.parent_id = CAST(p.buyer_id AS CHAR)
                    ), 0)) AS gap_pv
               FROM (
                 SELECT :rootNum AS buyer_id
                 UNION ALL
                 SELECT buyer_id FROM rcm_tree_members WHERE owner_id = :rootNum
               ) scope
               JOIN rcm_downline_nodes p ON p.buyer_id = scope.buyer_id
              WHERE COALESCE(p.total_group_pv, 0) > 1
             HAVING gap_pv > 1
              ORDER BY gap_pv DESC
              LIMIT :gapLim`,
            {
              replacements: { rootNum, gapLim: gapLimit },
              type: sequelize.QueryTypes.SELECT
            }
          ),
        2,
        200
      ).catch(() => []);

      for (const gr of gapRows) {
        const gid = String(gr.buyer_id || '').trim();
        if (!gid || seenNodes.has(gid)) continue;
        if (candidates.length >= (Number(limit) || 800)) break;
        seenNodes.add(gid);
        candidates.push(gid);
      }
      if (gapRows.length > 0) {
        console.log(`[DELTA PV-GAP] root=${rootStr} prioritized=${gapRows.length} topGap=${Math.round(Number(gapRows[0].gap_pv || 0))}`);
      }
    }

    let frontier = [rootStr];

    for (let depth = 0; depth < 25 && frontier.length > 0 && collected.length < maxPool; depth++) {
      const batch = frontier.slice(0, 400);
      frontier = frontier.slice(400);

      const rows = await dbRetry(
        () =>
          sequelize.query(
            `SELECT CAST(buyer_id AS CHAR) AS buyer_id,
                    COALESCE(children_count, 0) AS children_count,
                    COALESCE(status, 1) AS status,
                    COALESCE(total_group_pv, 0) AS total_group_pv,
                    last_synced_at,
                    COALESCE(level, 0) AS level
               FROM rcm_downline_nodes
              WHERE parent_id IN (:parents)
              LIMIT 2000`,
            {
              replacements: { parents: batch },
              type: sequelize.QueryTypes.SELECT
            }
          ),
        2,
        200
      ).catch(() => []);

      for (const r of rows) {
        const id = String(r.buyer_id || '').trim();
        if (!id || seenNodes.has(id)) continue;
        if (depth === 0 && excludeLegIds && excludeLegIds.has(id)) continue;
        seenNodes.add(id);

        if (Number(r.status) === 0 && Number(r.children_count || 0) === 0 && Number(r.total_group_pv || 0) <= 0.05) continue;

        const ckpt = ckptMap ? ckptMap.get(id) : null;
        const cntMismatch = ckpt && Number(r.children_count || 0) !== Number(ckpt.memberCnt || 0) ? 0 : 1;

        collected.push({
          id,
          cntMismatch,
          hasKids: Number(r.children_count || 0) > 0 ? 0 : 1,
          syncedAt: r.last_synced_at ? new Date(r.last_synced_at).getTime() : 0,
          level: Number(r.level || 0)
        });
        if (Number(r.children_count || 0) > 0 && frontier.length < 3000) {
          frontier.push(id);
        }
      }
      await yieldLoop();
    }

    collected.sort(
      (a, b) =>
        (a.cntMismatch - b.cntMismatch) ||
        (a.hasKids - b.hasKids) ||
        (a.syncedAt - b.syncedAt) ||
        (a.level - b.level)
    );

    for (const item of collected) {
      if (candidates.length >= (Number(limit) || 800)) break;
      candidates.push(item.id);
    }
  } catch (err) {
    console.warn('[DELTA CANDIDATES WARN]:', err.message);
  }
  return candidates;
}

async function runStructureCrawl({
  session,
  root,
  month,
  year,
  state,
  io,
  fullTree = false,
  prioritySeeds = null,
  deepExpandLegIds = null,
  changedLegIds = null,
  onActivityEvent = null
}) {
  await ensureDiscoveryColumns();
  await ensureUpgradeSchemaReady();
  const hasDeepLegs = Boolean(deepExpandLegIds && deepExpandLegIds.size > 0);
  state.phase = fullTree ? 'STRUCTURE_INITIAL' : (hasDeepLegs ? 'STRUCTURE_PARTIAL_LEGS' : 'STRUCTURE_DELTA');
  const monthKey = buildMonthKey(month, year);
  const startedAtMs = Date.now();

  const [ckptMap, ownerMeta] = await Promise.all([
    loadOwnerBranchCheckpoints(root, monthKey),
    alertService && typeof alertService.getOwnerSyncMeta === 'function'
      ? alertService.getOwnerSyncMeta(root, { bypassCache: true })
      : Promise.resolve(null)
  ]);
  const isBaselineSeedRun = !(ownerMeta && ownerMeta.alerts_enabled_at) && ckptMap.size === 0;

  const deepRoots = hasDeepLegs ? [...deepExpandLegIds].map(String) : [];
  const baseSeeds = fullTree
    ? [String(root)]
    : await pickDeltaCandidates(root, DELTA_SCAN_LIMIT, deepExpandLegIds, ckptMap);

  const combinedSeeds = [
    String(root),
    ...deepRoots,
    ...(Array.isArray(prioritySeeds) ? prioritySeeds.map(String) : []),
    ...baseSeeds
  ];
  const seedIds = [...new Set(combinedSeeds)];

  const queue = seedIds.map((id) => ({
    distNo: id,
    depth: id === String(root) ? 0 : 1,
    deepBranch: Boolean(fullTree || (deepExpandLegIds && deepExpandLegIds.has(String(id))))
  }));
  const visited = new Set();
  const crawledBranchNodes = [];
  const newJoiningsFound = [];
  let aborted = false;
  let truncated = false;
  let scanned = 0;

  claimInFlightNodes(seedIds, root);

  const processNode = async (node) => {
    const key = String(node.distNo);
    if (visited.has(key)) return;
    visited.add(key);

    if (key !== String(root)) {
      if (isNodeClaimedByOtherCrawl(key, root)) {
        return;
      }
      const legPvChanged = Boolean(changedLegIds && changedLegIds.has(key));
      if (!node.deepBranch && !legPvChanged && (await isBranchFreshlyShielded(key))) {
        return;
      }
    }

    if (!node.deepBranch && scanned >= DELTA_SCAN_LIMIT) return;
    if (Date.now() - startedAtMs > MAX_STRUCTURE_MS) {
      truncated = true;
      return;
    }
    if (!node.deepBranch) scanned += 1;
    crawledBranchNodes.push(key);

    try {
      portalGovernor.claimNode(key, 'crawl');
      const children = await fetchDownline(session, key)
        .finally(() => portalGovernor.releaseNode(key, 'crawl'));
      if (DownlineNode && typeof DownlineNode.update === 'function') {
        await dbRetry(
          () => DownlineNode.update({ children_count: children.length, last_synced_at: new Date() }, { where: { buyer_id: key } }),
          2,
          200
        ).catch(() => {});
      }

      const parsedKids = [];
      for (let i = 0; i < children.length; i++) {
        const parsed = parseDownlineItem(children[i], i);
        if (parsed) parsedKids.push(parsed);
      }
      if (parsedKids.length === 0) {
        await commitBranchCheckpoint(root, monthKey, key, { memberCnt: 0 });
        return;
      }

      const existingMap = await findExistingNodesMap(parsedKids.map((p) => p.id));

      for (let pi = 0; pi < parsedKids.length; pi += 1) {
        const parsed = parsedKids[pi];
        if (pi > 0 && pi % 100 === 0) await yieldLoop();
        const childId = String(parsed.id);
        const existingNode = existingMap.get(childId) || null;
        const existedBefore = Boolean(existingNode);
        const childDeep = Boolean(node.deepBranch || (deepExpandLegIds && deepExpandLegIds.has(childId)));

        await persistParsedNode(parsed, key, node.depth + 1, root, monthKey, {
          isNew: !existedBefore,
          isBaseline: Boolean(fullTree || childDeep),
          existingMonthKey: existingNode?.month_key || null,
          existingRootBuyerId: existingNode?.root_buyer_id || null
        });

        if (!existedBefore) {
          state.count += 1;

          if (alertService && typeof alertService.recordMemberEvent === 'function' && childId !== String(root)) {
            await alertService.recordMemberEvent({
              ownerId: root,
              buyerId: childId,
              buyerName: parsed.name,
              leg: parsed.leg || '',
              level: node.depth + 1,
              newPv: round2(parsed.selfPv || 0),
              newAmt: round2(parsed.repurchaseAmt || 0),
              prevPv: 0,
              isTerminated: parsed.status === 0,
              isNewJoining: true,
              silentMode: Boolean(fullTree || childDeep || isBaselineSeedRun),
              sponsorId: parsed.sponsor_id || key,
              sponsorName: parsed.sponsor_name || '',
              parentId: key,
              joinDate: parsed.joinDate ? parsed.joinDate.toISOString().slice(0, 10) : '',
              monthKey
            });
          }

          if (!fullTree && !childDeep && !isBaselineSeedRun && newJoiningsFound.length < 500) {
            const evt = {
              type: 'NEW_JOINING',
              rootBuyerId: root,
              buyer_id: parsed.id,
              name: parsed.name,
              sponsor_id: parsed.sponsor_id || key,
              sponsor_name: parsed.sponsor_name || null,
              proposer_id: parsed.proposer_id || null,
              proposer_name: parsed.proposer_name || null,
              leg: parsed.leg || null,
              discovered_at: new Date().toISOString()
            };
            newJoiningsFound.push(evt);
            if (io) io.to(String(root)).emit('tree:new-joining', evt);
            if (typeof onActivityEvent === 'function') {
              try { await onActivityEvent(evt); } catch {}
            }
          }
        }

        // NOTE: the old `memberCntChanged` test compared children_count with ckpt.memberCnt, which are
        // written together => always equal => never true. New-joining discovery in deeper branches is now
        // driven by skeleton PV deltas (prioritySeeds) + new/deep nodes.
        const isBridgeZero =
          parsed.status === 0 && (
            childDeep ||
            node.depth === 0 ||
            Boolean(existingNode && (Number(existingNode.total_group_pv || 0) > 0.05 || Number(existingNode.children_count || 0) > 0))
          );
        if ((parsed.status !== 0 || isBridgeZero) && !visited.has(childId) && visited.size < MAX_NESTED_SET_NODES) {
          if (childDeep || !existedBefore || isBridgeZero) {
            claimInFlightNodes([childId], root);
            queue.push({ distNo: childId, depth: node.depth + 1, deepBranch: childDeep });
          }
        }
      }

      await commitBranchCheckpoint(root, monthKey, key, { memberCnt: parsedKids.length });
    } catch (err) {
      if (err.message === 'SESSION_EXPIRED') {
        aborted = true;
        state.error = 'SESSION_EXPIRED';
      } else if (isPortalStop(err.message)) {
        aborted = true;
        state.error = 'PORTAL_PAUSED';
      }
    }
  };

  while (queue.length > 0 && !aborted) {
    if (!fullTree && scanned >= DELTA_SCAN_LIMIT) break;
    if (Date.now() - startedAtMs > MAX_STRUCTURE_MS) {
      truncated = queue.length > 0;
      break;
    }
    const batch = queue.splice(0, CRAWL_CONCURRENCY);
    await Promise.all(batch.map(processNode));
    await sleep(randomBetween(NODE_DELAY_MIN_MS, NODE_DELAY_MAX_MS));
  }

  releaseInFlightNodesByOwner(root);
  state.structureTruncated = Boolean(truncated);
  if (!aborted) {
    if (fullTree || hasDeepLegs) {
      await rebuildNestedSetForRoot(root);
    }
    if (isBaselineSeedRun && alertService && typeof alertService.markOwnerBaselineSeeded === 'function') {
      await alertService.markOwnerBaselineSeeded(root, { enableAlerts: true });
    }
    triggerCacheRefresh(root);
    await markShielded([root], CONCURRENT_SHIELD_TTL_SEC);
    // an incomplete (time-truncated) crawl must NOT be shielded as if it were complete
    if (!(fullTree && truncated)) {
      await markBranchShielded(crawledBranchNodes, BRANCH_SHIELD_TTL_SEC);
    }
  }
  return { aborted, newJoiningsFound, truncated };
}

function startBackgroundTreeCrawler({
  session,
  buyerId,
  directLegs = [],
  month,
  year,
  io,
  forceFullCrawl = null,
  knownMacroPv = 0,
  onComplete = null,
  onActivityEvent = null
}) {
  pruneFinishedCrawls();
  const root = String(buyerId);
  const existing = activeCrawls.get(root);
  if (existing && existing.running) return getCrawlStatus(root);

  const state = {
    running: true,
    count: directLegs.length,
    failedNodes: [],
    startedAt: new Date(),
    finishedAt: null,
    error: null,
    phase: 'QUEUED',
    mode: forceFullCrawl === true ? 'FULL' : 'DELTA', // set early so ancestor-coalescing sees it during the skeleton phase
    skeletonDone: false,
    skeleton: null,
    structureTruncated: false
  };

  activeCrawls.set(root, state);

  setImmediate(async () => {
    // Global crawl cap: protects the event loop / DB / portal when many users sync at once.
    await acquireCrawlSlot();
    state.phase = 'STARTING';

    let aborted = false;
    let wasShieldedBeforeRun = false;
    let hasExistingTree = false;
    let changedLegIds = null;
    let missingLegIds = new Set();
    let hasMissingLegs = false;
    let skeletonDeltaIds = [];
    const ist = getIstCalendarParts();
    const m = Number(month) || ist.month;
    const y = Number(year) || ist.year;
    const monthKey = buildMonthKey(m, y);

    try {
      try {
        await ensureDiscoveryColumns();
        await ensureUpgradeSchemaReady();
        await ensureMonthRolloverReset(monthKey);

        wasShieldedBeforeRun = await isShieldedRecently(root);
        hasExistingTree = await hasExistingSubtree(root);
        claimInFlightNodes([root], root);

        // Pass 0: Macro & direct-leg delta check against per-owner checkpoints
        const [pvSnap, ckptMap, ownerMeta] = await Promise.all([
          fetchPvOnlyFull(session, root, m, y),
          loadOwnerBranchCheckpoints(root, monthKey),
          alertService && typeof alertService.getOwnerSyncMeta === 'function'
            ? alertService.getOwnerSyncMeta(root, { bypassCache: true })
            : Promise.resolve(null)
        ]);
        const effectiveMacroPv = round2(pvSnap.ok ? pvSnap.groupPv : parseNum(knownMacroPv));

        const topPvRows = effectiveMacroPv > 0
          ? await fetchPvChildren(session, root, m, y).catch((e) => {
              if (e.message === 'SESSION_EXPIRED' || isPortalStop(e.message)) throw e;
              return [];
            })
          : [];

        const detectedLegs = await detectMissingDirectLegs(session, root, directLegs, topPvRows);
        missingLegIds = detectedLegs && detectedLegs.missingLegIds ? detectedLegs.missingLegIds : new Set();
        hasMissingLegs = missingLegIds.size > 0;
        const legSigParts = topPvRows.map((r) => `${r.id}:${round2(r.groupPv)}`);
        const prevLegSig = await getLastPvSig(`${root}:legs`, monthKey);
        const currLegSig = legSigParts.join('|');

        const ckptChangedLegs = new Set();
        for (const r of topPvRows) {
          const legId = String(r.id);
          const ckpt = ckptMap.get(legId);
          if (!ckpt || Math.abs(parseNum(r.groupPv) - ckpt.groupPv) > MONEY_EPS) {
            ckptChangedLegs.add(legId);
          }
        }

        if (prevLegSig && currLegSig && prevLegSig !== currLegSig) {
          const prevMap = new Map(prevLegSig.split('|').filter(Boolean).map((p) => {
            const [id, pv] = p.split(':');
            return [id, parseNum(pv)];
          }));
          changedLegIds = new Set(
            topPvRows
              .filter((r) => Math.abs(parseNum(r.groupPv) - (prevMap.get(String(r.id)) ?? 0)) > MONEY_EPS || ckptChangedLegs.has(String(r.id)))
              .map((r) => String(r.id))
          );
        } else if (ckptChangedLegs.size > 0) {
          changedLegIds = ckptChangedLegs;
        }

        const currentSig = effectiveMacroPv > 0
          ? `${effectiveMacroPv}:${round2(pvSnap.ok ? pvSnap.selfPv : 0)}`
          : null;
        const prevSig = currentSig ? await getLastPvSig(root, monthKey) : null;

        let hasProcessedGap = true;
        if (sequelize && effectiveMacroPv > 0) {
          const stRows = await dbRetry(
            () =>
              sequelize.query(
                'SELECT state, processed_pv FROM rcm_sync_state WHERE owner_id = :owner AND month_key = :monthKey LIMIT 1',
                {
                  replacements: { owner: Number(root), monthKey },
                  type: sequelize.QueryTypes.SELECT
                }
              ),
            2,
            200
          ).catch(() => []);
          const st = stRows[0];
          if (st && st.state === 'VERIFIED' && Math.abs(effectiveMacroPv - parseNum(st.processed_pv)) <= MONEY_EPS) {
            hasProcessedGap = false;
          }
        }

        const lastFullAt = ownerMeta?.last_full_sync_at ? new Date(ownerMeta.last_full_sync_at).getTime() : 0;
        const needsDailyReconcile = lastFullAt > 0 && (Date.now() - lastFullAt > FULL_RECONCILE_INTERVAL_MS);

        const hasLegChange = Boolean(changedLegIds && changedLegIds.size > 0);
        const branchRecentlySynced = await isBranchFreshlyShielded(root);
        const activeAncestor = await findActiveAncestorCrawl(root);
        const coalescedToRunningUpline = Boolean(
          activeAncestor &&
          (
            (activeAncestor.mode === 'FULL' && !hasMissingLegs && !hasLegChange) ||
            (activeAncestor.mode === 'DELTA' && !hasMissingLegs)
          ) &&
          forceFullCrawl !== true
        );

        const pvUnchanged = Boolean(
          currentSig &&
          prevSig &&
          currentSig === prevSig &&
          hasExistingTree &&
          !hasMissingLegs &&
          !hasProcessedGap &&
          !hasLegChange &&
          !needsDailyReconcile &&
          (wasShieldedBeforeRun || branchRecentlySynced)
        );

        if ((pvUnchanged || coalescedToRunningUpline) && forceFullCrawl !== true) {
          state.phase = coalescedToRunningUpline ? 'COALESCED_TO_ACTIVE_UPLINE' : 'SKELETON_SKIPPED_PV_UNCHANGED';
          state.skeletonDone = true;
        } else {
          const targetedSkeletonLegs =
            hasExistingTree && !hasMissingLegs && !hasProcessedGap && hasLegChange && !needsDailyReconcile && forceFullCrawl !== true
              ? changedLegIds
              : null;

          const r = await runSkeletonSync({
            session,
            root,
            month: m,
            year: y,
            state,
            io,
            knownMacroPv: effectiveMacroPv,
            allowedLegIds: targetedSkeletonLegs,
            forceFullDelta: Boolean(forceFullCrawl === true || needsDailyReconcile)
          });
          aborted = r.aborted;
          skeletonDeltaIds = Array.isArray(r.deltaNodeIds) ? r.deltaNodeIds : [];
          if (!aborted && currentSig && r.skeleton?.state === 'VERIFIED') {
            await setLastPvSig(root, monthKey, currentSig);
          }
        }

        if (!aborted && currLegSig) {
          await setLastPvSig(`${root}:legs`, monthKey, currLegSig);
        }

        if (typeof onComplete === 'function') {
          try { await onComplete({ root, phase: 'SKELETON_DONE', count: state.count, isComplete: false }); } catch {}
        }
      } catch (err) {
        state.error = err.message;
        if (err.message === 'SESSION_EXPIRED' || isPortalStop(err.message)) aborted = true;
      }

      if (!aborted) {
        const isFirstTimeTree = !hasExistingTree;
        const runFull = forceFullCrawl === true || isFirstTimeTree;
        state.mode = runFull ? 'FULL' : (hasMissingLegs ? 'PARTIAL_LEGS' : 'DELTA');

        const activeAncestorAfterSkeleton = await findActiveAncestorCrawl(root);
        const skipDueToAncestorFull = Boolean(
          activeAncestorAfterSkeleton &&
          (activeAncestorAfterSkeleton.mode === 'FULL' || activeAncestorAfterSkeleton.mode === 'DELTA') &&
          !hasMissingLegs &&
          !runFull
        );

        const shouldRunStructure =
          !skipDueToAncestorFull &&
          (runFull || hasMissingLegs || !wasShieldedBeforeRun || Boolean(changedLegIds && changedLegIds.size > 0) || skeletonDeltaIds.length > 0);

        if (shouldRunStructure) {
          try {
            // Seeds = changed legs + deeper branches whose group PV moved in the skeleton pass (new joinings live there).
            const seedSet = new Set([root]);
            if (changedLegIds) for (const id of changedLegIds) seedSet.add(String(id));
            for (const id of skeletonDeltaIds.slice(0, 300)) seedSet.add(String(id));
            const prioritySeeds = seedSet.size > 1 ? [...seedSet] : null;
            await runStructureCrawl({
              session,
              root,
              month: m,
              year: y,
              state,
              io,
              fullTree: runFull,
              prioritySeeds,
              deepExpandLegIds: hasMissingLegs ? missingLegIds : null,
              changedLegIds,
              onActivityEvent
            });
          } catch (err) {
            state.error = err.message;
          }
        }

        triggerCacheRefresh(root);
        await markShielded([root], CONCURRENT_SHIELD_TTL_SEC);
        if (!state.structureTruncated) {
          await markBranchShielded([root], BRANCH_SHIELD_TTL_SEC);
        }
      }
    } catch (fatal) {
      state.error = state.error || fatal.message;
    } finally {
      releaseInFlightNodesByOwner(root);

      state.running = false;
      state.finishedAt = new Date();
      state.phase = state.error ? 'ABORTED' : 'DONE';
      releaseCrawlSlot();
    }

    if (typeof onComplete === 'function') {
      try { await onComplete({ root, phase: state.phase, count: state.count, isComplete: true, error: state.error }); } catch {}
    }
  });

  return getCrawlStatus(root);
}

async function fetchChildrenOnDemand(rootId, parentId) {
  try {
    await ensureDiscoveryColumns();
    const { getSession } = require('./rcmSessionService');
    const session = await getSession(rootId);
    if (!session) return { fetched: false, count: 0 };
    const ist = getIstCalendarParts();
    const m = ist.month;
    const y = ist.year;
    const monthKey = buildMonthKey(m, y);

    const [children, pvKids] = await Promise.all([
      fetchDownline(session, parentId).catch(() => []),
      fetchPvChildren(session, parentId, m, y).catch(() => [])
    ]);

    const pvById = new Map();
    for (const pk of pvKids) pvById.set(String(pk.id), pk);

    const parsedKids = [];
    const seenIds = new Set();
    for (let i = 0; i < children.length; i++) {
      const parsed = parseDownlineItem(children[i], i);
      if (parsed) {
        parsedKids.push(parsed);
        seenIds.add(String(parsed.id));
      }
    }
    for (let i = 0; i < pvKids.length; i++) {
      const pk = pvKids[i];
      if (!seenIds.has(String(pk.id))) {
        parsedKids.push({
          id: String(pk.id),
          name: pk.name || `Associate #${pk.id}`,
          groupPv: pk.groupPv || 0,
          selfPv: pk.selfPv || 0,
          status: pk.terminated === true ? 0 : 1,
          statusKnown: typeof pk.terminated === 'boolean'
        });
      }
    }

    const existingMap = await findExistingNodesMap(parsedKids.map((p) => p.id));
    let saved = 0;
    for (const parsed of parsedKids) {
      const existingNode = existingMap.get(String(parsed.id)) || null;
      const pvRow = pvById.get(String(parsed.id));
      if (pvRow) {
        parsed.groupPv = round2(pvRow.groupPv || 0);
        if (pvRow.selfPv > 0) parsed.selfPv = round2(pvRow.selfPv);
      }
      await persistParsedNode(parsed, parentId, 1, rootId, monthKey, {
        isNew: !existingNode,
        isBaseline: false,
        existingMonthKey: existingNode?.month_key || null,
        existingRootBuyerId: existingNode?.root_buyer_id || null,
        preserveOwnership: Boolean(existingNode?.root_buyer_id)
      });
      saved++;
    }

    const activeKids = parsedKids.filter((p) => (pvById.get(String(p.id))?.groupPv || p.groupPv || 0) > MONEY_EPS);

    const refreshKid = async (kid) => {
      try {
        const [dInfo, pFull] = await Promise.all([
          fetchDistributorInfo(session, kid.id).catch(() => ({ ok: false })),
          fetchPvOnlyFull(session, kid.id, m, y).catch(() => ({ ok: false }))
        ]);
        if (!(dInfo.ok || pFull.ok)) return;
        const existingNode = existingMap.get(String(kid.id)) || null;
        // Portal value is authoritative (no Math.max): returns/cancellations must be able to LOWER PV.
        const liveSelf = round2(pFull.ok ? pFull.selfPv : (dInfo.selfPv || 0));
        const liveGroup = round2(
          pFull.ok ? pFull.groupPv : (pvById.get(String(kid.id))?.groupPv || liveSelf)
        );
        const liveAmt = dInfo.ok ? round2(dInfo.amt || 0) : 0;
        const liveStatus = liveSelf > MONEY_EPS ? 1 : (dInfo.ok ? (dInfo.terminated ? 0 : 1) : (existingNode && Number(existingNode.status) === 0 ? 0 : 1));
        await safeUpsert(DownlineNode, {
          buyer_id: String(kid.id),
          dist_no: String(kid.id),
          root_buyer_id: existingNode?.root_buyer_id ? Number(existingNode.root_buyer_id) : Number(rootId),
          parent_id: String(parentId),
          parent_dist_no: String(parentId),
          name: dInfo.name || kid.name || `Associate #${kid.id}`,
          self_pv: liveSelf,
          current_pv: liveSelf,
          repurchase_amt: liveAmt,
          total_group_pv: liveGroup,
          status: liveStatus,
          terminated: liveStatus === 0 ? 1 : 0,
          month_key: monthKey,
          last_synced_at: new Date()
        }, `live-child ${kid.id}`);
        await safeUpsert(MemberMonthlySnapshot, {
          buyer_id: String(kid.id),
          month_key: monthKey,
          month: m,
          year: y,
          associate_name: dInfo.name || kid.name || `Associate #${kid.id}`,
          pv: liveSelf,
          self_pv: liveSelf,
          total_pv: liveGroup,
          total_group_pv: liveGroup,
          repurchase_amt: liveAmt,
          status: liveStatus,
          last_synced_at: new Date()
        }, `live-child-snap ${kid.id}`);
      } catch {}
    };

    // bounded concurrency (3) instead of a 30x2 request burst
    const liveBatch = activeKids.slice(0, 30);
    for (let i = 0; i < liveBatch.length; i += 3) {
      await Promise.all(liveBatch.slice(i, i + 3).map(refreshKid));
    }

    triggerCacheRefresh(rootId);
    return { fetched: true, count: saved };
  } catch {
    return { fetched: false, count: 0 };
  }
}

function getCrawlStatus(rootId) {
  const state = activeCrawls.get(String(rootId));
  if (!state) return { running: false, count: 0 };
  return {
    running: state.running,
    count: state.count,
    failedNodes: state.failedNodes.length,
    startedAt: state.startedAt,
    finishedAt: state.finishedAt,
    error: state.error,
    phase: state.phase,
    mode: state.mode,
    skeletonDone: state.skeletonDone,
    skeleton: state.skeleton
  };
}

async function syncRecentJoiningsGentle({ session, rootId, monthKey = null }) {
  const root = String(rootId);
  if (!session || !sequelize || isPortalCircuitOpen()) return { scanned: 0, newJoinings: 0 };

  if (joiningScanCooldown.get(root)) {
    return { scanned: 0, newJoinings: 0, cooldown: true };
  }
  joiningScanCooldown.set(root, 1, 30 * 1000);

  const ist = getIstCalendarParts();
  const mKey = monthKey || ist.monthKey;

  // Targeted queries only (the old version loaded EVERY node of the root just for a membership test).
  const [rootKids] = await sequelize.query(
    'SELECT buyer_id, leg_type, level FROM rcm_downline_nodes WHERE parent_id = :root LIMIT 5',
    { replacements: { root } }
  ).catch(() => [[]]);

  const targets = [{ id: root, leg: null, level: 0 }];
  for (const r of rootKids || []) {
    if (targets.length < 5) {
      targets.push({ id: String(r.buyer_id), leg: r.leg_type || null, level: Number(r.level || 1) });
    }
  }
  const [recentSponsors] = await sequelize.query(
    'SELECT buyer_id, leg_type, level FROM rcm_downline_nodes WHERE root_buyer_id = :root AND self_pv > 0 AND buyer_id != :root ORDER BY last_synced_at DESC LIMIT 4',
    { replacements: { root: Number(root) } }
  ).catch(() => [[]]);
  for (const r of recentSponsors || []) {
    if (!targets.some((t) => t.id === String(r.buyer_id)) && targets.length < 8) {
      targets.push({ id: String(r.buyer_id), leg: r.leg_type || null, level: Number(r.level || 1) });
    }
  }

  const justAdded = new Set();
  let scanned = 0;
  let newJoinings = 0;

  for (const target of targets) {
    if (isPortalCircuitOpen()) break;
    try {
      await sleep(260 + jitter(160));
      const rawChildren = await fetchDownline(session, target.id, 1);
      scanned += 1;

      const parsedChildren = [];
      for (let idx = 0; idx < (rawChildren || []).length; idx += 1) {
        const c = parseDownlineItem(rawChildren[idx], idx);
        if (c && c.id) parsedChildren.push({ c, idx });
      }
      if (parsedChildren.length === 0) continue;

      const existingSet = new Set();
      const idsToCheck = parsedChildren.map((p) => String(p.c.id));
      for (let i = 0; i < idsToCheck.length; i += 250) {
        const rows = await sequelize.query(
          'SELECT CAST(buyer_id AS CHAR) AS buyer_id FROM rcm_downline_nodes WHERE buyer_id IN (:ids)',
          { replacements: { ids: idsToCheck.slice(i, i + 250) }, type: sequelize.QueryTypes.SELECT }
        ).catch(() => []);
        for (const r of rows || []) existingSet.add(String(r.buyer_id));
      }

      for (const { c, idx } of parsedChildren) {
        const cid = String(c.id || '').trim();
        if (!cid || cid === root || existingSet.has(cid) || justAdded.has(cid)) continue;

        const leg = target.id === root ? legLabel(idx) : (target.leg || '');
        const lvl = target.level + 1;

        let info = { ok: false };
        if (!isPortalCircuitOpen()) {
          await sleep(220 + jitter(120));
          info = await fetchDistributorInfo(session, cid).catch(() => ({ ok: false }));
        }

        const memberName = sanitizeName(info.name || c.name) || ('Associate #' + cid);
        const selfPv = round2(info.selfPv || c.selfPv || 0);
        const amt = round2(info.amt || 0);
        const joinIso = c.joinDate ? c.joinDate.toISOString().slice(0, 10) : ist.isoDate;

        await safeUpsert(
          DownlineNode,
          {
            buyer_id: cid,
            dist_no: cid,
            parent_id: target.id,
            parent_dist_no: target.id,
            root_buyer_id: Number(root),
            name: memberName,
            leg_type: leg || null,
            level: lvl,
            self_pv: selfPv,
            current_pv: selfPv,
            total_group_pv: selfPv,
            repurchase_amt: amt,
            status: 1,
            is_baseline: 0,
            month_key: mKey,
            last_synced_at: new Date()
          },
          'new-joining ' + cid
        );

        if (RcmIdentity) {
          await safeUpsert(
            RcmIdentity,
            {
              buyer_id: Number(cid),
              name: memberName,
              sponsor_id: c.sponsor_id ? Number(c.sponsor_id) : Number(target.id),
              join_date: joinIso,
              kyc_status: info.kycStatus || 'A'
            },
            'new-joining-id ' + cid
          );
        }

        justAdded.add(cid);
        newJoinings += 1;

        if (alertService && typeof alertService.recordMemberEvent === 'function') {
          await alertService.recordMemberEvent({
            ownerId: root,
            buyerId: cid,
            buyerName: memberName,
            leg,
            level: lvl,
            newPv: selfPv,
            newAmt: amt,
            prevPv: 0,
            isNewJoining: true,
            sponsorId: c.sponsor_id || target.id,
            sponsorName: c.sponsor_name || '',
            parentId: target.id,
            parentName: '',
            joinDate: joinIso,
            monthKey: mKey
          });
        }
      }
    } catch (err) {
      if (err.message === 'SESSION_EXPIRED' || isPortalStop(err.message)) break;
    }
  }

  return { scanned, newJoinings };
}

module.exports = {
  setCacheInvalidator,
  syncRecentJoiningsGentle,
  ensureMonthRolloverReset,
  syncOverviewFast,
  startBackgroundTreeCrawler,
  getCrawlStatus,
  fetchChildrenOnDemand,
  fetchPvOnlyFull,
  fetchPvChildren,
  fetchDistributorInfo,
  rebuildNestedSetForRoot,
  syncSkeletonNow: async ({ session, buyerId, month, year, io, knownMacroPv = 0 }) => {
    const root = String(buyerId);
    const state = { count: 0, error: null, phase: 'SKELETON', skeletonDone: false, skeleton: null, failedNodes: [] };
    const r = await runSkeletonSync({ session, root, month, year, state, io, knownMacroPv });
    return { ...r.skeleton, aborted: r.aborted, timedOut: r.timedOut, error: state.error };
  }
};