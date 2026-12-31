'use strict';
/* rcm-patch-v1 */

/**
 * services/pvWatcherService.js
 *
 * Background PV watcher:
 *  - IST night shield (no checks / no logins) + morning ramp-up
 *  - Activity tiers, hourly login budget, no dormant auto-relogin
 *  - portalGovernor integration with a local fallback breaker
 *  - Set-based write-through into rcm_active_view (uplines + reconcile sweep)
 *
 * Schema (verified on production TiDB):
 *  - rcm_active_view PK (owner_id, month_key, buyer_id), parent_id BIGINT, member_state 'A'
 *  - rcm_tree_members PK (owner_id, buyer_id)
 *  - rcm_downline_nodes PK (buyer_id), parent_id VARCHAR, timestamp column last_synced_at
 */

const rcmSessionService = require('./rcmSessionService');
const rcmGroupScraper = require('./rcmGroupScraper');
const gapHunterService = require('./gapHunterService');

function optional(path) {
  try { return require(path); } catch { return null; }
}
const socketService = optional('./socketService');

const envNum = (name, def, min, max) => {
  const raw = process.env[name];
  const n = raw === undefined || raw === '' ? def : Number(raw);
  return Math.min(max, Math.max(min, Number.isFinite(n) ? n : def));
};
const envMinutes = (name, def) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(process.env[name] || '');
  return m && +m[1] < 24 && +m[2] < 60 ? +m[1] * 60 + +m[2] : def;
};

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const CFG = {
  tickMs: envNum('PV_WATCHER_TICK_MS', 45000, 20000, 10 * MIN),
  batch: envNum('PV_WATCHER_BATCH_SIZE', 4, 1, 8),
  nightStart: envMinutes('PV_WATCHER_NIGHT_START', 23 * 60),
  nightEnd: envMinutes('PV_WATCHER_NIGHT_END', 6 * 60 + 30),
  rampMins: envNum('PV_WATCHER_RAMP_MINUTES', 30, 0, 120),
  closingSurge: String(process.env.PV_WATCHER_CLOSING_SURGE || 'false').toLowerCase() === 'true',
  deepCooldownMs: envNum('PV_WATCHER_DEEP_COOLDOWN_MS', 10 * MIN, 5 * MIN, 6 * HOUR),
  reloginCooldownMs: envNum('PV_WATCHER_RELOGIN_COOLDOWN_MS', 25 * MIN, 5 * MIN, DAY),
  loginGapMs: envNum('PV_WATCHER_MIN_LOGIN_GAP_MS', 5000, 5000, 60000),
  loginsPerTick: envNum('PV_WATCHER_MAX_RELOGINS_PER_TICK', 2, 1, 2),
  loginsPerHour: envNum('PV_WATCHER_MAX_RELOGINS_PER_HOUR', 15, 0, 15),
  fetchTimeoutMs: envNum('PV_WATCHER_FETCH_TIMEOUT_MS', 30000, 10000, 60000),
  sweepMs: envNum('PV_WATCHER_RECONCILE_MS', 5 * MIN, MIN, HOUR),
  lookbackMs: envNum('PV_WATCHER_BOOT_LOOKBACK_HOURS', 24, 1, 24 * 31) * HOUR,
  maxPagesPerSweep: envNum('PV_WATCHER_SWEEP_MAX_PAGES', 40, 1, 1000),
  maxReconcile: envNum('PV_WATCHER_MAX_RECONCILE', 2, 0, 20),
};
const PV_EPS = 0.05;
const BLOCK_PAUSE_MS = 15 * MIN;
const ALERT_MAX_AGE_MS = 15 * MIN;
const MAX_PENDING_RECONCILE = 5000;

const EXCLUDED = String(process.env.PV_WATCHER_EXCLUDED_OWNERS || '8917422')
  .split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0);
if (EXCLUDED.length === 0) EXCLUDED.push(0);

/* ───────────── bounded LRU + TTL ───────────── */
class TtlLru {
  constructor(max, ttlMs) { this.max = max; this.ttlMs = ttlMs; this.map = new Map(); }
  get(key) {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.exp <= Date.now()) { this.map.delete(key); return undefined; }
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }
  has(key) { return this.get(key) !== undefined; }
  set(key, value) {
    this.map.delete(key);
    this.map.set(key, { value, exp: Date.now() + this.ttlMs });
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value);
  }
  delete(key) { this.map.delete(key); }
  get size() { return this.map.size; }
}

const deepCrawlAt = new TtlLru(5000, CFG.deepCooldownMs);
const reloginAt = new TtlLru(5000, CFG.reloginCooldownMs);
const blocked = new TtlLru(20000, 7 * DAY);
const reconcileAt = new TtlLru(5000, 10 * MIN);
const uplineBumpAt = new TtlLru(5000, 10 * MIN);
const inflight = new Set();
const pendingReconcile = new Set();

let loginTimes = [];
let lastLoginAt = 0;
let timers = [];
let debounceTimer = null;
let started = false;
let stopped = false;
let tickRunning = false;
let sweepRunning = false;
let localFailures = 0;
let localOpenUntil = 0;
let blockedUntil = 0;
let syncChain = Promise.resolve();
let bootBackfill = true;
let watermark = Date.now() - CFG.lookbackMs;
let sweepState = null;
let onPurchaseDelta = null;

const stats = {
  ticks: 0, usersChecked: 0, logins: 0, skippedDormant: 0,
  fastUpsertedRows: 0, sweeps: 0, portalErrors: 0, lastError: null,
};

/* ───────────── small helpers ───────────── */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms) => Math.floor(Math.random() * ms);
const round2 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : 0);

function warn(tag, err) {
  stats.lastError = `${tag}: ${err && err.message ? err.message : err}`;
  console.warn(`[PV-WATCHER ${tag}]`, err && err.message ? err.message : err);
}

function getSequelize() {
  const models = optional('../models');
  return models && models.sequelize ? models.sequelize : null;
}

// Throws on failure, so a DB error is never mistaken for "no rows".
async function q(sql, replacements) {
  const seq = getSequelize();
  if (!seq) throw new Error('DB unavailable');
  const [rows] = await seq.query(sql, { replacements });
  return rows;
}

function getDecryptSecret() {
  for (const p of ['../controllers/adminLifelinesController', './credentialCrypto']) {
    const m = optional(p);
    if (m && typeof m.decryptSecret === 'function') return m.decryptSecret;
  }
  return null;
}

function addPending(ownerId) {
  pendingReconcile.delete(ownerId);
  pendingReconcile.add(ownerId);
  while (pendingReconcile.size > MAX_PENDING_RECONCILE) {
    pendingReconcile.delete(pendingReconcile.values().next().value);
  }
}

/* ───────────── IST time ───────────── */
const istFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

function getIstParts(date = new Date()) {
  const parts = istFormat.formatToParts(date);
  const pick = (type) => {
    const n = Number(parts.find((p) => p.type === type)?.value);
    if (!Number.isFinite(n)) throw new Error(`IST ${type} parse failed`);
    return n;
  };
  const year = pick('year');
  const month = pick('month');
  const day = pick('day');
  const hour = pick('hour') % 24;
  const minute = pick('minute');
  return {
    year, month, day, hour, minute,
    minsOfDay: hour * 60 + minute,
    lastDay: new Date(Date.UTC(year, month, 0)).getUTCDate(),
    monthKey: `${year}${String(month).padStart(2, '0')}`,
  };
}

function inRange(t, start, end) {
  if (start === end) return false;
  return start < end ? t >= start && t < end : t >= start || t < end;
}

function getMode(ist = getIstParts()) {
  if (CFG.closingSurge && ist.day === ist.lastDay && ist.minsOfDay >= 23 * 60 + 50) return 'closing';
  if (inRange(ist.minsOfDay, CFG.nightStart, CFG.nightEnd)) return 'night';
  if (CFG.rampMins > 0 && inRange(ist.minsOfDay, CFG.nightEnd, (CFG.nightEnd + CFG.rampMins) % 1440)) return 'ramp';
  return 'day';
}

/* ───────────── portal safety ───────────── */
const governor = () => optional('./portalGovernor');
const ENGINE = { engine: 'pv-watcher', priority: 'background' };
const governorOpts = () => ({ ...ENGINE, allowClosing: getMode() === 'closing' });

function portalAllowed() {
  if (getMode() === 'night') return false;
  if (Date.now() < blockedUntil || Date.now() < localOpenUntil) return false;
  const g = governor();
  if (g && typeof g.canRunBackground === 'function') {
    const r = g.canRunBackground(governorOpts());
    if (r === false || r?.allowed === false || r?.ok === false) return false;
  }
  return true;
}

function errorStatus(err) {
  return Number(err?.status || err?.statusCode || err?.response?.status) || 0;
}
const isBlockStatus = (s) => s === 403 || s === 429;
const isPaused = (err) => String(err?.message).startsWith('PORTAL_PAUSED');
const isSessionExpired = (err) => !isBlockStatus(errorStatus(err))
  && (errorStatus(err) === 401 || String(err?.message) === 'SESSION_EXPIRED');

function isCredentialError(err) {
  const msg = String(err?.message || '');
  if (isBlockStatus(errorStatus(err))) return false;
  return errorStatus(err) === 401 || err?.name === 'RcmAuthError'
    || /(invalid|incorrect|wrong)\s+(user(name|\s?id)?|password|credential|login)/i.test(msg);
}

function notePortalFailure(err) {
  if (isPaused(err)) return; // our own shield refused the call; the portal did not fail
  stats.portalErrors += 1;
  localFailures += 1;
  if (isBlockStatus(errorStatus(err)) || String(err?.message) === 'PORTAL_BLOCKED') {
    blockedUntil = Date.now() + BLOCK_PAUSE_MS;
    warn('PORTAL BLOCK (403/429), pausing 15m', err);
  }
  if (!governor() && localFailures >= 3) localOpenUntil = Date.now() + 3 * MIN;
}

// ONLY for session.login(). PV fetches are already governed inside rcmGroupScraper.safeGet();
// wrapping them again would take two governor slots per request and deadlock.
async function governedLogin(fn) {
  const g = governor();
  try {
    const out = g?.executePortalCall ? await g.executePortalCall(fn, governorOpts()) : await fn();
    localFailures = 0;
    return out;
  } catch (err) {
    if (!isCredentialError(err)) notePortalFailure(err);
    throw err;
  }
}

// The timeout aborts the signal. A call that ignores it stays "inflight", so the same user is not hit again.
function withDeadline(key, ms, start) {
  const controller = new AbortController();
  let timer;
  inflight.add(key);
  const work = Promise.resolve()
    .then(() => start(controller.signal))
    .finally(() => inflight.delete(key));
  work.catch(() => {});
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(Object.assign(new Error('Portal call timeout'), { code: 'TIMEOUT' }));
    }, ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

async function fetchPv(session, buyerId, ist) {
  try {
    const snap = await withDeadline(`pv:${buyerId}`, CFG.fetchTimeoutMs, (signal) =>
      rcmGroupScraper.fetchPvOnlyFull(session, buyerId, ist.month, ist.year, { signal }));
    const status = errorStatus(snap);
    if (!isBlockStatus(status) && (snap?.sessionExpired || status === 401)) return { sessionExpired: true };
    if (!snap?.ok || !Number.isFinite(Number(snap.groupPv))) {
      throw Object.assign(new Error(snap?.error || 'PV fetch failed'), { status });
    }
    localFailures = 0;
    return snap;
  } catch (err) {
    if (isSessionExpired(err)) return { sessionExpired: true };
    notePortalFailure(err);
    return { ok: false, error: err.message };
  }
}

/* ───────────── login ───────────── */
const meta = (buyerId, data) => rcmSessionService.updateWatcherSessionMeta(buyerId, data);
const pushOut = (buyerId, ms, extra = {}) =>
  meta(buyerId, { ...extra, nextCheckAt: new Date(Date.now() + ms + jitter(30000)) });

function loginsLastHour() {
  loginTimes = loginTimes.filter((t) => Date.now() - t < HOUR);
  return loginTimes.length;
}

async function tryAutoRelogin(buyerId, tick, tier) {
  if (tier === 4) return { session: null, reason: 'dormant' };

  const rows = await q(
    `SELECT password_enc, updated_at FROM rcm_lifeline_credentials
      WHERE buyer_id = :buyerId AND password_enc IS NOT NULL AND password_enc <> ''
      ORDER BY updated_at DESC LIMIT 1`,
    { buyerId: String(buyerId) }
  );
  const cred = rows[0];
  if (!cred) {
    await pushOut(buyerId, DAY, { needsRelogin: 1 });
    return { session: null, reason: 'no_cred' };
  }
  const credUpdatedAt = String(cred.updated_at);
  const block = blocked.get(buyerId);
  if (block) {
    if (block.credUpdatedAt === credUpdatedAt) {
      await pushOut(buyerId, DAY);
      return { session: null, reason: 'blocked' };
    }
    blocked.delete(buyerId);
    reloginAt.delete(buyerId);
  }

  const mode = getMode();
  const perTick = mode === 'ramp' ? 1 : CFG.loginsPerTick;
  const lowPriorityFull = tier === 3 && (tick.logins > 0 || loginsLastHour() >= Math.floor(CFG.loginsPerHour / 2));
  if (reloginAt.has(buyerId)) return { session: null, reason: 'cooldown' };
  if (tick.logins >= perTick || loginsLastHour() >= CFG.loginsPerHour || lowPriorityFull) {
    return { session: null, reason: 'deferred' };
  }

  const decrypt = getDecryptSecret();
  if (!decrypt) return { session: null, reason: 'deferred' };
  let password = null;
  try { password = decrypt(cred.password_enc); } catch (err) { warn('DECRYPT', err); }
  if (!password) {
    // Could be a server-side key problem, so do not permanently flag the user in the DB.
    blocked.set(buyerId, { blockedAt: Date.now(), credUpdatedAt });
    await pushOut(buyerId, DAY);
    return { session: null, reason: 'blocked' };
  }

  const gap = lastLoginAt + CFG.loginGapMs + jitter(mode === 'ramp' ? 8000 : 2000) - Date.now();
  if (gap > 0) await sleep(gap);
  if (halted(tick) || !portalAllowed()) return { session: null, reason: 'deferred' };

  tick.logins += 1;
  stats.logins += 1;
  lastLoginAt = Date.now();
  loginTimes.push(lastLoginAt);
  reloginAt.set(buyerId, lastLoginAt);

  try {
    const session = rcmSessionService.createRcmSession({
      buyerId: String(buyerId),
      password,
      options: { timeout: 20000, requestDelayMin: 250, requestDelayMax: 400, maxRetries: 0 },
    });
    await governedLogin(() => withDeadline(`login:${buyerId}`, 25000, () => session.login()));
    await rcmSessionService.saveSession(String(buyerId), session);
    return { session, reason: 'ok' };
  } catch (err) {
    if (isPaused(err)) {
      reloginAt.delete(buyerId);
      return { session: null, reason: 'deferred' };
    }
    if (isCredentialError(err)) {
      blocked.set(buyerId, { blockedAt: Date.now(), credUpdatedAt });
      await rcmSessionService.clearSession(buyerId, { skipMeta: true }).catch((e) => warn('CLEAR', e));
      await pushOut(buyerId, DAY, { needsRelogin: 2, ensureRow: true });
      return { session: null, reason: 'bad_cred' };
    }
    await pushOut(buyerId, 30 * MIN, { needsRelogin: 1, ensureRow: true });
    return { session: null, reason: 'portal_err' };
  }
}

/* ───────────── write-through sync (DB only, no portal calls) ───────────── */
function locked(fn) {
  const run = syncChain.then(fn, fn);
  syncChain = run.catch(() => {});
  return run;
}

function invalidate(ownerIds, monthKey) {
  const av = optional('./rcmActiveView');
  for (const id of ownerIds) {
    try { av?.invalidateReportCaches?.(id, { force: true }); } catch (e) { warn('CACHE', e); }
    try { av?.invalidateCountCache?.(`${id}:${monthKey}`); } catch (e) { warn('CACHE', e); }
  }
}

// Assignment order matters: every IF() that compares the old self_pv runs before self_pv is overwritten.
// member_state is deliberately absent from the UPDATE list, so the existing value is preserved.
const upsertSql = (where) => `
INSERT INTO rcm_active_view
  (owner_id, month_key, buyer_id, parent_id, leg, depth, name, self_pv, amt, amt_known,
   member_state, purchase_count, prev_pv, last_added_pv, first_purchase_at, last_purchase_at,
   reactivated, run_seq, updated_at)
SELECT tm.owner_id, n.month_key, n.buyer_id,
       CASE WHEN n.parent_id REGEXP '^[0-9]{1,18}$' THEN CAST(n.parent_id AS UNSIGNED) ELSE 0 END,
       tm.leg, tm.depth,
       LEFT(COALESCE(NULLIF(TRIM(n.name), ''), t.name, ''), 255),
       n.self_pv, COALESCE(n.self_repurchase_amt, 0), IF(COALESCE(n.self_repurchase_amt, 0) > 0, 1, 0),
       COALESCE(t.member_state, 'A'), COALESCE(t.purchase_count, 1), 0, n.self_pv,
       COALESCE(t.first_purchase_at, :now), :now, COALESCE(t.reactivated, 0), COALESCE(t.run_seq, 0), :now
  FROM rcm_downline_nodes n
  JOIN rcm_tree_members tm ON tm.buyer_id = n.buyer_id
  LEFT JOIN (
    SELECT buyer_id, MAX(NULLIF(TRIM(name), '')) AS name, MAX(member_state) AS member_state,
           MAX(purchase_count) AS purchase_count, MIN(first_purchase_at) AS first_purchase_at,
           MAX(reactivated) AS reactivated, MAX(run_seq) AS run_seq
      FROM rcm_active_view
     WHERE month_key = :mKey AND buyer_id IN (:buyers)
     GROUP BY buyer_id
  ) t ON t.buyer_id = n.buyer_id
 WHERE n.month_key = :mKey AND (${where})
ON DUPLICATE KEY UPDATE
  name = IF(VALUES(name) <> '', VALUES(name), rcm_active_view.name),
  purchase_count = IF(VALUES(self_pv) > rcm_active_view.self_pv + 0.05,
                      COALESCE(rcm_active_view.purchase_count, 0) + 1, rcm_active_view.purchase_count),
  prev_pv = IF(VALUES(self_pv) > rcm_active_view.self_pv + 0.05, rcm_active_view.self_pv, rcm_active_view.prev_pv),
  last_added_pv = IF(VALUES(self_pv) > rcm_active_view.self_pv + 0.05,
                     ROUND(VALUES(self_pv) - rcm_active_view.self_pv, 2), rcm_active_view.last_added_pv),
  last_purchase_at = IF(VALUES(self_pv) > rcm_active_view.self_pv + 0.05,
                        VALUES(last_purchase_at), rcm_active_view.last_purchase_at),
  amt = IF(VALUES(amt) > 0, VALUES(amt), rcm_active_view.amt),
  amt_known = IF(VALUES(amt) > 0, 1, rcm_active_view.amt_known),
  self_pv = VALUES(self_pv),
  leg = IF(rcm_active_view.buyer_id = rcm_active_view.owner_id, 'SELF', COALESCE(VALUES(leg), rcm_active_view.leg)),
  depth = IF(VALUES(depth) > 0, VALUES(depth), rcm_active_view.depth),
  updated_at = VALUES(updated_at)`;

function pairPredicate(rows) {
  const params = {};
  const where = rows.map((r, i) => {
    params[`o${i}`] = r.owner_id;
    params[`b${i}`] = r.buyer_id;
    return `(tm.owner_id = :o${i} AND tm.buyer_id = :b${i})`;
  }).join(' OR ');
  return { where, params };
}

let _defaultAlertSvc = null;
function getDefaultPurchaseAlertHandler() {
  if (_defaultAlertSvc === null) {
    try {
      _defaultAlertSvc = require('./rcmAlertService');
    } catch (e) {
      _defaultAlertSvc = false;
      warn('HOOK', e);
    }
  }
  return _defaultAlertSvc && typeof _defaultAlertSvc.processMemberAlertDelta === 'function'
    ? (p) => _defaultAlertSvc.processMemberAlertDelta({
        ownerId: p.ownerId,
        buyerId: p.buyerId,
        leg: p.leg || '',
        newPv: p.newPv,
        prevPv: p.prevPv,
        newAmt: p.amt,
        monthKey: p.monthKey,
      })
    : null;
}

const ALERT_CONCURRENCY = 4;
const ALERT_QUEUE_MAX = 5000;
const alertQueue = [];
let alertActive = 0;

function drainAlertQueue() {
  while (alertActive < ALERT_CONCURRENCY && alertQueue.length > 0) {
    const job = alertQueue.shift();
    alertActive += 1;
    Promise.resolve()
      .then(job)
      .catch((e) => warn('HOOK', e))
      .finally(() => {
        alertActive -= 1;
        drainAlertQueue();
      });
  }
}

function emitDelta(payload) {
  const handler = onPurchaseDelta || getDefaultPurchaseAlertHandler();
  if (!handler) return;
  if (alertQueue.length >= ALERT_QUEUE_MAX) {
    warn('HOOK', new Error('alertQueue full, dropping oldest delta'));
    alertQueue.shift();
  }
  alertQueue.push(() => handler(payload));
  drainAlertQueue();
}

// Node table is the source of truth, so PV can also go DOWN (returns / cancellations).
function syncBuyers(buyerIds, monthKey, { emitAlerts = true } = {}) {
  return locked(async () => {
    const touched = new Set();
    for (let i = 0; i < buyerIds.length; i += 200) {
      const buyers = buyerIds.slice(i, i + 200);
      let lastB = 0;
      let lastO = 0;
      for (;;) {
        const diff = await q(
          `SELECT tm.owner_id, tm.buyer_id, tm.leg, n.self_pv AS new_pv, n.self_repurchase_amt AS amt,
                  av.self_pv AS prev_pv, av.buyer_id AS existing, (n.last_synced_at >= :freshSince) AS fresh
             FROM rcm_downline_nodes n
             JOIN rcm_tree_members tm ON tm.buyer_id = n.buyer_id
             LEFT JOIN rcm_active_view av
               ON av.owner_id = tm.owner_id AND av.month_key = :mKey AND av.buyer_id = tm.buyer_id
            WHERE n.month_key = :mKey AND n.buyer_id IN (:buyers)
              AND n.self_pv > :eps AND COALESCE(n.status, 1) = 1
              AND tm.owner_id <> tm.buyer_id AND tm.owner_id NOT IN (:excluded)
              AND (av.buyer_id IS NULL OR ABS(n.self_pv - COALESCE(av.self_pv, 0)) > :eps
                   OR (n.self_repurchase_amt > 0 AND ABS(n.self_repurchase_amt - COALESCE(av.amt, 0)) > :eps)
                   OR (COALESCE(av.name, '') = '' AND TRIM(COALESCE(n.name, '')) <> ''))
              AND (tm.buyer_id > :lastB OR (tm.buyer_id = :lastB AND tm.owner_id > :lastO))
            ORDER BY tm.buyer_id, tm.owner_id
            LIMIT 100`,
          { mKey: monthKey, buyers, eps: PV_EPS, excluded: EXCLUDED, lastB, lastO,
            freshSince: new Date(Date.now() - ALERT_MAX_AGE_MS) }
        );
        if (!diff.length) break;

        const { where, params } = pairPredicate(diff);
        await q(upsertSql(where), {
          mKey: monthKey, buyers: [...new Set(diff.map((r) => r.buyer_id))], now: new Date(), ...params,
        });
        stats.fastUpsertedRows += diff.length;

        const owners = new Set();
        for (const r of diff) {
          const ownerId = Number(r.owner_id);
          const prevPv = round2(r.prev_pv);
          const newPv = round2(r.new_pv);
          owners.add(ownerId);
          touched.add(ownerId);
          // New row or reactivation: let reconcileOwner refresh that owner's counters.
          if (!r.existing || prevPv <= PV_EPS) addPending(ownerId);
          if (emitAlerts && Number(r.fresh) === 1 && newPv - prevPv > PV_EPS) {
            emitDelta({
              ownerId, buyerId: Number(r.buyer_id), leg: r.leg, prevPv, newPv,
              addedPv: round2(newPv - prevPv), amt: round2(r.amt), monthKey,
            });
          }
        }
        invalidate(owners, monthKey);
        const last = diff[diff.length - 1];
        lastB = last.buyer_id;
        lastO = last.owner_id;
        if (diff.length < 100) break;
      }

      // Owner's own row. Single-table UPDATE, so assignment order is left to right.
      const self = await q(
        `SELECT av.owner_id, n.self_pv AS new_pv, COALESCE(n.self_repurchase_amt, 0) AS new_amt
           FROM rcm_active_view av
           JOIN rcm_downline_nodes n ON n.buyer_id = av.buyer_id AND n.month_key = av.month_key
          WHERE av.month_key = :mKey AND av.owner_id = av.buyer_id AND av.buyer_id IN (:buyers)
            AND av.owner_id NOT IN (:excluded)
            AND n.self_pv > :eps
            AND (ABS(n.self_pv - av.self_pv) > :eps
                 OR (COALESCE(n.self_repurchase_amt, 0) > 0 AND ABS(n.self_repurchase_amt - COALESCE(av.amt, 0)) > :eps))`,
        { mKey: monthKey, buyers, eps: PV_EPS, excluded: EXCLUDED }
      );
      for (const r of self) {
        await q(
          `UPDATE rcm_active_view
              SET purchase_count = IF(:pv > self_pv + 0.05, COALESCE(purchase_count, 0) + 1, purchase_count),
                  prev_pv = IF(:pv > self_pv + 0.05, self_pv, prev_pv),
                  last_added_pv = IF(:pv > self_pv + 0.05, ROUND(:pv - self_pv, 2), last_added_pv),
                  last_purchase_at = IF(:pv > self_pv + 0.05, :now, last_purchase_at),
                  amt = IF(:amt > 0, :amt, amt),
                  amt_known = IF(:amt > 0, 1, amt_known),
                  self_pv = :pv,
                  updated_at = :now
            WHERE month_key = :mKey AND owner_id = :id AND buyer_id = :id`,
          { mKey: monthKey, id: r.owner_id, pv: r.new_pv, amt: r.new_amt, now: new Date() }
        );
        touched.add(Number(r.owner_id));
        invalidate([Number(r.owner_id)], monthKey);
      }
    }
    return touched;
  });
}

async function bumpActiveUplines(ownerIds) {
  const ids = [...ownerIds].filter((id) => !uplineBumpAt.has(id));
  if (!ids.length) return;
  const rows = await q(
    `SELECT buyer_id FROM rcm_shared_sessions
      WHERE buyer_id IN (:ids) AND last_active_at >= :since
      ORDER BY last_active_at DESC LIMIT 10`,
    { ids, since: new Date(Date.now() - DAY) }
  );
  for (const r of rows) {
    const id = Number(r.buyer_id);
    uplineBumpAt.set(id, true);
    await rcmSessionService.bumpSessionCheckNow(id).catch((e) => warn('BUMP', e));
  }
}

async function propagateUpdateToUplines(downlineBuyerId, monthKey) {
  const id = Number(downlineBuyerId);
  if (!Number.isInteger(id) || id <= 0) return;
  try {
    const touched = new Set();
    const add = (set) => set.forEach((o) => touched.add(o));
    add(await syncBuyers([id], monthKey));
    // Only ACTIVE downline buyers; inactive (0 PV) members are never paged.
    let after = 0;
    for (;;) {
      const rows = await q(
        `SELECT DISTINCT tm.buyer_id
           FROM rcm_tree_members tm
           JOIN rcm_downline_nodes n ON n.buyer_id = tm.buyer_id
          WHERE tm.owner_id = :id AND tm.buyer_id <> :id AND tm.buyer_id > :after
            AND n.month_key = :mKey AND n.self_pv > :eps AND COALESCE(n.status, 1) = 1
          ORDER BY tm.buyer_id LIMIT 500`,
        { id, after, mKey: monthKey, eps: PV_EPS }
      );
      if (!rows.length) break;
      add(await syncBuyers(rows.map((r) => Number(r.buyer_id)), monthKey));
      after = rows[rows.length - 1].buyer_id;
      if (rows.length < 500) break;
    }
    touched.delete(id);
    await bumpActiveUplines(touched);
  } catch (err) {
    warn('UPLINE PROP', err);
  }
}

/* ───────────── watcher tick ───────────── */
const halted = (ctx) => stopped && !ctx.manual;

function tierOf(lastActiveAt) {
  const age = Date.now() - (lastActiveAt ? new Date(lastActiveAt).getTime() || 0 : 0);
  if (age <= 30 * MIN) return 1;
  if (age <= DAY) return 2;
  if (age <= 7 * DAY) return 3;
  return 4;
}

function nextInterval(tier, ist) {
  const surge = ist.day <= 3 || ist.day >= 28;
  if (tier === 1) return surge ? 2.5 * MIN : 3 * MIN + jitter(2 * MIN);
  if (tier === 2) return surge ? 10 * MIN : 20 * MIN + jitter(10 * MIN);
  if (tier === 3) return 2 * HOUR + jitter(2 * HOUR);
  return 12 * HOUR + jitter(12 * HOUR);
}

async function checkSingleUser(row, tick) {
  const canCall = () => !halted(tick) && portalAllowed();
  if (!canCall()) return;
  const buyerId = Number(row.buyer_id);
  const ist = getIstParts();
  const tier = tierOf(row.last_active_at);
  if (tier === 4) {
    stats.skippedDormant += 1;
    await pushOut(buyerId, nextInterval(4, ist));
    return;
  }
  if (inflight.has(`pv:${buyerId}`) || inflight.has(`login:${buyerId}`)) return pushOut(buyerId, 5 * MIN);

  const expired = !row.expires_at || new Date(row.expires_at).getTime() <= Date.now();
  let session = Number(row.needs_relogin || 0) === 0 && !expired
    ? await rcmSessionService.getSession(buyerId, { fromWatcher: true })
    : null;
  let fresh = false;

  const login = async () => {
    const r = await tryAutoRelogin(buyerId, tick, tier);
    if (r.reason === 'deferred') await pushOut(buyerId, tier === 3 ? 30 * MIN : 2 * MIN);
    if (r.reason === 'cooldown') await pushOut(buyerId, 10 * MIN);
    fresh = Boolean(r.session);
    return r.session;
  };

  if (!session) session = await login();
  if (!session || !canCall()) return;

  stats.usersChecked += 1;
  let snap = await fetchPv(session, buyerId, ist);
  if (snap.sessionExpired) {
    await rcmSessionService.clearSession(buyerId, { skipMeta: true }).catch((e) => warn('CLEAR', e));
    if (fresh) return pushOut(buyerId, 30 * MIN, { needsRelogin: 1 });
    session = await login();
    if (!session || !canCall()) return;
    snap = await fetchPv(session, buyerId, ist);
  }
  if (!snap.ok) return pushOut(buyerId, 5 * MIN);

  const livePv = round2(snap.groupPv);
  const selfPv = round2(snap.selfPv);
  const states = await q(
    'SELECT macro_pv, processed_pv FROM rcm_sync_state WHERE owner_id = :owner AND month_key = :mKey LIMIT 1',
    { owner: buyerId, mKey: ist.monthKey }
  );
  const state = states[0];
  const prevPv = round2(state ? state.macro_pv : row.last_macro_pv);
  const changed = Math.abs(livePv - prevPv) > PV_EPS;
  const hasGap = Boolean(state) && Math.abs(livePv - round2(state.processed_pv)) > PV_EPS;

  let interval = nextInterval(tier, ist);
  if (hasGap) interval = Math.min(interval, 10 * MIN);
  await pushOut(buyerId, interval, { lastMacroPv: livePv, needsRelogin: 0 });
  if (!changed && !hasGap) return;

  await q(
    `UPDATE rcm_sync_state
        SET macro_pv = :pv,
            residual_pv = GREATEST(0, ROUND(:pv - processed_pv, 2)),
            state = IF(ABS(:pv - processed_pv) > 0.05, 'BOUNDED', state),
            updated_at = :now
      WHERE owner_id = :owner AND month_key = :mKey`,
    { pv: livePv, now: new Date(), owner: buyerId, mKey: ist.monthKey }
  );
  socketService?.emitToBuyer?.(buyerId, 'LIFELINES_PV_TICK', {
    buyerId, monthKey: ist.monthKey, totalPv: livePv, selfPv,
    deltaPv: round2(livePv - prevPv), updatedAt: new Date().toISOString(),
  });

  if (!deepCrawlAt.has(buyerId) && canCall()) {
    const core = optional('./lifelineCore');
    if (core?.triggerBackgroundDeltaCrawl) {
      // Explicit background context, so the crawl obeys the night shield and RPM budget.
      const crawl = () => core.triggerBackgroundDeltaCrawl(session, buyerId, { totalPv: livePv, selfPv });
      const g = governor();
      const ok = await (g?.runWithContext
        ? g.runWithContext({ ...governorOpts(), engine: 'bg-crawl' }, crawl)
        : crawl());
      if (ok !== false) {
        deepCrawlAt.set(buyerId, true);
        requestSweep(60000);
      } else {
        await pushOut(buyerId, 2 * MIN);
      }
    }
  }
  if (changed) await propagateUpdateToUplines(buyerId, ist.monthKey);
}

async function runWatcherTick({ manual = false } = {}) {
  if (tickRunning || halted({ manual }) || !portalAllowed()) return;
  tickRunning = true;
  stats.ticks += 1;
  const tick = { logins: 0, manual };
  try {
    const size = getMode() === 'ramp' ? Math.max(1, Math.floor(CFG.batch / 2)) : CFG.batch;
    const due = await rcmSessionService.getDueWatcherSessions(size);
    for (const row of due || []) {
      if (halted(tick) || !portalAllowed()) break;
      const run = () => checkSingleUser(row, tick);
      try {
        const g = governor();
        await (g?.runWithContext ? g.runWithContext(governorOpts(), run) : run());
      } catch (err) {
        warn(`USER ${row.buyer_id}`, err);
        await pushOut(row.buyer_id, 5 * MIN).catch(() => {});
      }
      await sleep(1300 + jitter(getMode() === 'ramp' ? 3000 : 1000));
    }
  } catch (err) {
    warn('TICK', err);
  } finally {
    tickRunning = false;
  }
}

/* ───────────── incremental reconcile sweep ───────────── */
async function runDbReconcileSweep({ manual = false } = {}) {
  if (sweepRunning || halted({ manual })) return;
  sweepRunning = true;
  try {
    const { monthKey } = getIstParts();
    if (!sweepState || sweepState.monthKey !== monthKey) {
      sweepState = { monthKey, since: new Date(watermark), startedAt: Date.now(), after: 0 };
    }

    for (let page = 0; page < CFG.maxPagesPerSweep && !halted({ manual }); page += 1) {
      const rows = await q(
        `SELECT buyer_id FROM rcm_downline_nodes
          WHERE month_key = :mKey AND last_synced_at >= :since AND buyer_id > :after
          ORDER BY buyer_id LIMIT 500`,
        { mKey: monthKey, since: sweepState.since, after: sweepState.after }
      );
      if (rows.length) {
        const ids = rows.map((r) => Number(r.buyer_id));
        await syncBuyers(ids, monthKey, { emitAlerts: !bootBackfill });

        const dropped = await q(
          `SELECT DISTINCT av.owner_id FROM rcm_active_view av
             JOIN rcm_downline_nodes n ON n.buyer_id = av.buyer_id AND n.month_key = av.month_key
            WHERE av.month_key = :mKey AND av.buyer_id IN (:ids) AND av.owner_id <> av.buyer_id
              AND av.owner_id NOT IN (:excluded) AND av.self_pv > :eps
              AND (n.self_pv IS NULL OR n.self_pv <= :eps OR COALESCE(n.status, 1) <> 1)`,
          { mKey: monthKey, ids, eps: PV_EPS, excluded: EXCLUDED }
        );
        dropped.forEach((r) => addPending(Number(r.owner_id)));

        // Owners with no usable watcher session still get a fresh macro_pv.
        await q(
          `UPDATE rcm_sync_state st
             JOIN rcm_downline_nodes n ON n.buyer_id = st.owner_id AND n.month_key = st.month_key
             LEFT JOIN rcm_shared_sessions s ON s.buyer_id = st.owner_id
              SET st.macro_pv = n.total_group_pv,
                  st.residual_pv = GREATEST(0, ROUND(n.total_group_pv - st.processed_pv, 2)),
                  st.updated_at = :now
            WHERE st.month_key = :mKey AND st.owner_id IN (:ids) AND st.owner_id NOT IN (:excluded)
              AND (s.buyer_id IS NULL OR s.needs_relogin <> 0)
              AND n.total_group_pv > COALESCE(st.macro_pv, 0) + :eps`,
          { mKey: monthKey, ids, excluded: EXCLUDED, eps: PV_EPS, now: new Date() }
        );
        sweepState.after = ids[ids.length - 1];
      }
      if (rows.length < 500) {
        // Wide overlap: tree_members links can land after the node row. Re-reading is idempotent.
        watermark = sweepState.startedAt - 10 * MIN;
        sweepState = null;
        bootBackfill = false;
        break;
      }
    }

    const av = optional('./rcmActiveView');
    let done = 0;
    for (const ownerId of pendingReconcile) {
      if (done >= CFG.maxReconcile || halted({ manual }) || !av?.reconcileOwner) break;
      if (reconcileAt.has(ownerId)) continue;
      reconcileAt.set(ownerId, true);
      done += 1;
      try {
        await locked(() => av.reconcileOwner({ ownerId, monthKey, dryRun: false, force: true }));
        pendingReconcile.delete(ownerId);
        invalidate([ownerId], monthKey);
      } catch (err) {
        warn(`RECONCILE ${ownerId}`, err);
      }
    }
    stats.sweeps += 1;
  } catch (err) {
    warn('SWEEP', err); // watermark is not advanced, so the same window is retried
  } finally {
    sweepRunning = false;
  }
}

/* ───────────── lifecycle ───────────── */
function requestSweep(delayMs = 5000) {
  if (!started || debounceTimer) return;
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    runDbReconcileSweep();
  }, delayMs);
  debounceTimer.unref?.();
}

function initPvWatcher(options = {}) {
  if (typeof options.onPurchaseDelta === 'function') onPurchaseDelta = options.onPurchaseDelta;
  if (started) return;
  if (String(process.env.ENABLE_PV_WATCHER || 'false').toLowerCase() !== 'true') {
    console.log('[PV-WATCHER] Disabled via ENABLE_PV_WATCHER=false');
    return;
  }
  const role = String(process.env.SERVER_ROLE || 'all').toLowerCase();
  if (role === 'api') {
    console.log('[PV-WATCHER] Skipped on SERVER_ROLE=api');
    return;
  }
  started = true;
  stopped = false;
  bootBackfill = true;
  rcmSessionService.ensureSessionTable().catch((e) => warn('TABLE', e));
  timers = [
    setInterval(() => runWatcherTick(), CFG.tickMs),
    setTimeout(() => runDbReconcileSweep(), 3 * MIN),
    setInterval(() => runDbReconcileSweep(), CFG.sweepMs),
  ];
  timers.forEach((t) => t.unref?.());
  gapHunterService.initGapHunter({ onDataChanged: () => requestSweep() });
  console.log(`[PV-WATCHER] Started role=${role} tick=${CFG.tickMs / 1000}s batch=${CFG.batch} logins/hour=${CFG.loginsPerHour}`);
}

function stopPvWatcher() {
  stopped = true;
  started = false;
  timers.forEach((t) => clearTimeout(t));
  timers = [];
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = null;
  gapHunterService.stopGapHunter();
}

function getWatcherDiagnostics() {
  const ist = getIstParts();
  const mode = getMode(ist);
  return {
    started, tickRunning, sweepRunning, mode, ist,
    nightShield: mode === 'night',
    ...stats,
    reloginsLastHour: loginsLastHour(),
    blockedUsers: blocked.size,
    pendingReconcile: pendingReconcile.size,
    watermark: new Date(watermark).toISOString(),
    portalPausedUntil: Math.max(blockedUntil, localOpenUntil) || null,
    governor: governor()?.getStatus?.() ?? 'fallback',
  };
}

module.exports = {
  initPvWatcher,
  stopPvWatcher,
  propagateUpdateToUplines,
  runWatcherTick,
  runDbReconcileSweep,
  getWatcherDiagnostics,
};
