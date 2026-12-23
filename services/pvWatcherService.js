'use strict';

/**
 * services/pvWatcherService.js
 *
 * Production-grade, RCM-portal-safe Background PV Watcher:
 *  - 1-Call Macro PV Gatekeeper (0 extra calls when leg PV is unchanged)
 *  - Silent Auto-Relogin from encrypted rcm_lifeline_credentials (with cooldown + pacing)
 *  - Wrong-Password Circuit Breaker (sets needs_relogin = 2 to protect RCM IDs)
 *  - Smart User Activity Tiers (including dormant users) + Surge Mode + Night Quiet Window (IST)
 *  - Global Rate Limit + Portal Circuit Breaker + Coalesced Deep Pruned Delta Crawl
 *  - Bottom-Up Upline Propagation via rcm_tree_members
 */

const rcmSessionService = require('./rcmSessionService');
const rcmGroupScraper = require('./rcmGroupScraper');

let socketService = null;
try { socketService = require('./socketService'); } catch {}

const TICK_INTERVAL_MS = Math.max(20000, Number(process.env.PV_WATCHER_TICK_MS) || 45000);
const BATCH_SIZE = Math.max(1, Math.min(8, Number(process.env.PV_WATCHER_BATCH_SIZE) || 4));
const DEEP_CRAWL_COOLDOWN_MS = Math.max(5 * 60 * 1000, Number(process.env.PV_WATCHER_DEEP_COOLDOWN_MS) || 10 * 60 * 1000);
const RELOGIN_COOLDOWN_MS = Math.max(5 * 60 * 1000, Number(process.env.PV_WATCHER_RELOGIN_COOLDOWN_MS) || 25 * 60 * 1000);
const MIN_LOGIN_GAP_MS = Math.max(2000, Number(process.env.PV_WATCHER_MIN_LOGIN_GAP_MS) || 4000);
const MAX_RELOGINS_PER_TICK = Math.max(1, Math.min(3, Number(process.env.PV_WATCHER_MAX_RELOGINS_PER_TICK) || 2));
const CIRCUIT_PAUSE_MS = 3 * 60 * 1000;
const SLOW_PORTAL_MS = 4500;
const PV_EPS = 0.05;

let watcherTimer = null;
let tickRunning = false;
let consecutivePortalErrors = 0;
let reconcileBootTimer = null;
let reconcileSweepTimer = null;
let gapReconcileDebounceTimer = null;
const gapHunterService = require('./gapHunterService');
let reconcileSweepRunning = false;
let lastReconcileSweepAt = Date.now() - 60 * 60 * 1000;
const RECONCILE_SWEEP_MS = Math.max(60000, Number(process.env.PV_WATCHER_RECONCILE_MS) || 5 * 60 * 1000);
const RECONCILE_OWNER_COOLDOWN_MS = 10 * 60 * 1000;
const MAX_RECONCILE_PER_SWEEP = 2;
const lastReconcileAtMap = new Map();
let circuitOpenUntil = 0;

const lastDeepCrawlAtMap = new Map();
const lastReloginAttemptMap = new Map();
const blockedReloginIds = new Set();

function getSequelize() {
  try {
    const models = require('../models');
    return models && models.sequelize ? models.sequelize : null;
  } catch {
    return null;
  }
}

function getLifelineCore() {
  try {
    return require('./lifelineCore');
  } catch {
    return null;
  }
}

function getDecryptSecret() {
  try {
    const adminCtrl = require('../controllers/adminLifelinesController');
    if (adminCtrl && typeof adminCtrl.decryptSecret === 'function') return adminCtrl.decryptSecret;
  } catch {}
  try {
    const cryptoSvc = require('./credentialCrypto');
    if (cryptoSvc && typeof cryptoSvc.decryptSecret === 'function') return cryptoSvc.decryptSecret;
  } catch {}
  return null;
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isCredentialError(err) {
  if (!err) return false;
  if (err.name === 'RcmAuthError' || err.status === 401) return true;
  const msg = String(err.message || '');
  return /password|credential|invalid|incorrect|unauthori|wrong/i.test(msg);
}

function withTimeout(promise, ms, fallback) {
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([
    Promise.resolve(promise)
      .catch((err) => {
        const msg = String(err?.message || '');
        if (msg === 'SESSION_EXPIRED' || err?.status === 401 || err?.status === 403 || err?.name === 'RcmAuthError') {
          return { ok: false, sessionExpired: true, error: msg };
        }
        return { ...fallback, error: msg };
      })
      .finally(() => {
        if (timer) clearTimeout(timer);
      }),
    timeoutPromise
  ]);
}

function getIstParts() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(new Date());
  const pick = (t, d) => Number(parts.find((p) => p.type === t)?.value) || d;
  const year = pick('year', new Date().getFullYear());
  const month = pick('month', new Date().getMonth() + 1);
  const day = pick('day', new Date().getDate());
  const hour = pick('hour', 12);
  const minute = pick('minute', 0);
  const monthKey = `${year}${String(month).padStart(2, '0')}`;
  return { year, month, day, hour, minute, monthKey };
}

function computeNextCheckIntervalMs(lastActiveAt, ist) {
  const ageMs = Math.max(0, Date.now() - (new Date(lastActiveAt).getTime() || 0));
  const isSurgeDay = ist.day <= 3 || ist.day >= 28;
  const minsOfDay = ist.hour * 60 + ist.minute;

  // Night Quiet Window: 00:30 - 06:30 IST
  if (minsOfDay >= 30 && minsOfDay <= 390) {
    return (ageMs > 7 * 24 * 60 * 60 * 1000 ? 360 : 90) * 60 * 1000;
  }

  // Tier 1: Active now (< 30 min)
  if (ageMs <= 30 * 60 * 1000) {
    return (isSurgeDay ? 2.5 : 4) * 60 * 1000;
  }
  // Tier 2: Daily active (< 48h)
  if (ageMs <= 48 * 60 * 60 * 1000) {
    return (isSurgeDay ? 8 : 25) * 60 * 1000;
  }
  // Tier 3: Weekly active (2-7 days)
  if (ageMs <= 7 * 24 * 60 * 60 * 1000) {
    return (isSurgeDay ? 60 : 180) * 60 * 1000;
  }
  // Tier 4: Dormant (> 7 days) - slow check so live updates stay fresh without load
  return (isSurgeDay ? 180 : 360) * 60 * 1000;
}

/**
 * Silent auto-relogin using encrypted rcm_lifeline_credentials ONLY.
 * Returns { session, reason } where reason is 'ok'|'deferred'|'cooldown'|'blocked'|'no_cred'|'bad_cred'|'portal_err'.
 */
async function tryAutoRelogin(buyerId, tickState) {
  if (blockedReloginIds.has(buyerId)) {
    return { session: null, reason: 'blocked' };
  }

  const nowMs = Date.now();
  const prevAttempt = lastReloginAttemptMap.get(buyerId) || 0;
  if (nowMs - prevAttempt < RELOGIN_COOLDOWN_MS) {
    return { session: null, reason: 'cooldown' };
  }

  if (tickState.relogins >= MAX_RELOGINS_PER_TICK) {
    return { session: null, reason: 'deferred' };
  }

  const seq = getSequelize();
  const decryptSecret = getDecryptSecret();
  if (!seq || !decryptSecret) return { session: null, reason: 'portal_err' };

  const [credRows] = await seq.query(
    `SELECT password_enc
       FROM rcm_lifeline_credentials
      WHERE CAST(buyer_id AS UNSIGNED) = :buyerId
        AND password_enc IS NOT NULL
        AND password_enc <> ''
      ORDER BY updated_at DESC
      LIMIT 1`,
    { replacements: { buyerId } }
  ).catch(() => [[]]);

  const rawEnc = credRows && credRows[0] ? credRows[0].password_enc : '';
  if (!rawEnc) {
    await rcmSessionService.updateWatcherSessionMeta(buyerId, { needsRelogin: 1 });
    return { session: null, reason: 'no_cred' };
  }

  const password = decryptSecret(rawEnc);
  if (!password) {
    blockedReloginIds.add(buyerId);
    await rcmSessionService.clearSession(buyerId, { skipMeta: true }).catch(() => {});
    await rcmSessionService.updateWatcherSessionMeta(buyerId, {
      needsRelogin: 2,
      ensureRow: true,
      nextCheckAt: new Date(nowMs + 24 * 60 * 60 * 1000)
    });
    console.warn(`[PV-WATCHER] Auto-relogin PAUSED (decrypt failed, needs_relogin=2) buyerId=${buyerId}`);
    return { session: null, reason: 'bad_cred' };
  }

  if (tickState.lastLoginAt > 0) {
    const waitMs = MIN_LOGIN_GAP_MS - (Date.now() - tickState.lastLoginAt);
    if (waitMs > 0) await sleep(waitMs);
  }

  tickState.relogins += 1;
  tickState.lastLoginAt = Date.now();
  lastReloginAttemptMap.set(buyerId, tickState.lastLoginAt);
  if (lastReloginAttemptMap.size > 3000) lastReloginAttemptMap.clear();

  try {
    const session = rcmSessionService.createRcmSession({
      buyerId: String(buyerId),
      password,
      options: { timeout: 20000, requestDelayMin: 250, requestDelayMax: 400, maxRetries: 1, retryBackoffMs: 500 }
    });
    await session.login();
    await rcmSessionService.saveSession(String(buyerId), session);
    blockedReloginIds.delete(buyerId);
    consecutivePortalErrors = 0;
    console.log(`[PV-WATCHER] Auto-relogin OK buyerId=${buyerId}`);
    return { session, reason: 'ok' };
  } catch (err) {
    if (isCredentialError(err)) {
      blockedReloginIds.add(buyerId);
      await rcmSessionService.clearSession(buyerId, { skipMeta: true }).catch(() => {});
      await rcmSessionService.updateWatcherSessionMeta(buyerId, {
        needsRelogin: 2,
        ensureRow: true,
        nextCheckAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
      });
      console.warn(`[PV-WATCHER] Auto-relogin PAUSED (bad credentials, needs_relogin=2) buyerId=${buyerId}`);
      return { session: null, reason: 'bad_cred' };
    }

    consecutivePortalErrors += 1;
    if (consecutivePortalErrors >= 3) {
      circuitOpenUntil = Date.now() + CIRCUIT_PAUSE_MS;
      console.warn(`[PV-WATCHER] Circuit breaker open for ${CIRCUIT_PAUSE_MS / 1000}s due to relogin/portal errors`);
    }
    await rcmSessionService.updateWatcherSessionMeta(buyerId, {
      needsRelogin: 1,
      ensureRow: true,
      nextCheckAt: new Date(Date.now() + 30 * 60 * 1000)
    });
    console.warn(`[PV-WATCHER] Auto-relogin portal error buyerId=${buyerId}: ${err.message}`);
    return { session: null, reason: 'portal_err' };
  }
}

/**
 * Bottom-Up Upline Propagation via rcm_tree_members (Zero Extra RCM Portal Calls)
 */
async function propagateUpdateToUplines(downlineBuyerId, monthKey) {
  const seq = getSequelize();
  if (!seq) return;
  const numId = Number(downlineBuyerId);
  if (!Number.isFinite(numId) || numId <= 0) return;

  try {
    const [uplineRows] = await seq.query(
      `SELECT DISTINCT owner_id AS upline_id
         FROM rcm_tree_members
        WHERE buyer_id = :downlineId
          AND owner_id IS NOT NULL
          AND owner_id <> :downlineId
        LIMIT 20`,
      { replacements: { downlineId: numId } }
    ).catch(() => [[]]);

    if (!Array.isArray(uplineRows) || uplineRows.length === 0) return;

    const now = new Date();
    for (const row of uplineRows) {
      const uplineId = Number(row.upline_id);
      if (!Number.isFinite(uplineId) || uplineId <= 0) continue;

      await seq.query(
        `UPDATE rcm_active_view AS up
         INNER JOIN rcm_active_view AS dn
                 ON dn.owner_id = :downlineId
                AND dn.month_key = :monthKey
                AND dn.buyer_id = up.buyer_id
            SET up.self_pv = GREATEST(up.self_pv, dn.self_pv),
                up.amt = GREATEST(up.amt, dn.amt),
                up.purchase_count = GREATEST(up.purchase_count, dn.purchase_count),
                up.last_added_pv = IF(dn.self_pv > up.self_pv, ROUND(dn.self_pv - up.self_pv, 2), up.last_added_pv),
                up.updated_at = :now
          WHERE up.owner_id = :uplineId
            AND up.month_key = :monthKey
            AND (dn.self_pv > up.self_pv OR dn.amt > up.amt)`,
        { replacements: { downlineId: numId, uplineId, monthKey, now } }
      ).catch(() => {});

      const [legRows] = await seq.query(
        `SELECT leg FROM rcm_active_view
          WHERE owner_id = :uplineId AND month_key = :monthKey AND buyer_id = :downlineId AND leg IS NOT NULL AND leg <> ''
          LIMIT 1`,
        { replacements: { uplineId, monthKey, downlineId: numId } }
      ).catch(() => [[]]);

      const uplineLeg = legRows && legRows[0] ? String(legRows[0].leg).trim() : '';
      if (uplineLeg) {
        await seq.query(
          `INSERT IGNORE INTO rcm_active_view
             (owner_id, month_key, buyer_id, parent_id, leg, depth, name, self_pv, amt, amt_known,
              member_state, purchase_count, prev_pv, last_added_pv, first_purchase_at, last_purchase_at,
              reactivated, run_seq, updated_at)
           SELECT :uplineId, month_key, buyer_id, parent_id, :uplineLeg, depth, name, self_pv, amt, amt_known,
                  member_state, purchase_count, prev_pv, last_added_pv, first_purchase_at, last_purchase_at,
                  reactivated, run_seq, :now
             FROM rcm_active_view
            WHERE owner_id = :downlineId AND month_key = :monthKey AND self_pv > 0`,
          { replacements: { uplineId, uplineLeg, downlineId: numId, monthKey, now } }
        ).catch(() => {});
      }

      await rcmSessionService.bumpSessionCheckNow(uplineId).catch(() => {});
    }
  } catch (err) {
    console.warn('[PV-WATCHER UPLINE PROP WARN]:', err.message);
  }
}

async function checkSingleUser(row, ist, tickState) {
  const buyerId = Number(row.buyer_id);
  const nextIntervalMs = computeNextCheckIntervalMs(row.last_active_at, ist);
  const jitterMs = Math.floor(Math.random() * 25000);
  const nextCheckAt = new Date(Date.now() + nextIntervalMs + jitterMs);

  const rowNeedsRelogin = Number(row.needs_relogin || 0) === 1;
  const rowExpired = !row.expires_at || (new Date(row.expires_at).getTime() <= Date.now());

  let session = (!rowNeedsRelogin && !rowExpired)
    ? await rcmSessionService.getSession(buyerId, { fromWatcher: true })
    : null;
  let didRelogin = false;

  if (!session) {
    const rel = await tryAutoRelogin(buyerId, tickState);
    if (!rel.session) {
      if (rel.reason === 'deferred') {
        await rcmSessionService.updateWatcherSessionMeta(buyerId, {
          nextCheckAt: new Date(Date.now() + 2 * 60 * 1000)
        });
      } else if (rel.reason === 'cooldown') {
        await rcmSessionService.updateWatcherSessionMeta(buyerId, {
          nextCheckAt: new Date(Date.now() + 10 * 60 * 1000)
        });
      }
      return;
    }
    session = rel.session;
    didRelogin = true;
  }

  let startedAt = Date.now();
  let pvSnap = typeof rcmGroupScraper.fetchPvOnlyFull === 'function'
    ? await withTimeout(rcmGroupScraper.fetchPvOnlyFull(session, buyerId, ist.month, ist.year), 5000, { ok: false, timeout: true })
    : { ok: false };
  let elapsedMs = Date.now() - startedAt;

  // Token kicked out on RCM side (e.g. login on official RCM app): clear and auto-relogin once
  if (pvSnap && (pvSnap.sessionExpired || pvSnap.status === 401 || pvSnap.status === 403)) {
    await rcmSessionService.clearSession(buyerId, { skipMeta: true }).catch(() => {});
    if (didRelogin) {
      await rcmSessionService.updateWatcherSessionMeta(buyerId, {
        needsRelogin: 1,
        nextCheckAt: new Date(Date.now() + 30 * 60 * 1000)
      });
      return;
    }
    const rel = await tryAutoRelogin(buyerId, tickState);
    if (!rel.session) return;
    session = rel.session;
    startedAt = Date.now();
    pvSnap = await withTimeout(rcmGroupScraper.fetchPvOnlyFull(session, buyerId, ist.month, ist.year), 5000, { ok: false, timeout: true });
    elapsedMs = Date.now() - startedAt;
    if (pvSnap && (pvSnap.sessionExpired || pvSnap.status === 401 || pvSnap.status === 403)) {
      await rcmSessionService.updateWatcherSessionMeta(buyerId, {
        needsRelogin: 1,
        nextCheckAt: new Date(Date.now() + 30 * 60 * 1000)
      });
      return;
    }
  }

  if (!pvSnap || !pvSnap.ok) {
    consecutivePortalErrors += 1;
    if (consecutivePortalErrors >= 3) {
      circuitOpenUntil = Date.now() + CIRCUIT_PAUSE_MS;
      console.warn(`[PV-WATCHER] Circuit breaker open for ${CIRCUIT_PAUSE_MS / 1000}s due to portal errors/timeouts`);
    }
    await rcmSessionService.updateWatcherSessionMeta(buyerId, {
      nextCheckAt: new Date(Date.now() + 5 * 60 * 1000)
    });
    return;
  }

  if (elapsedMs > SLOW_PORTAL_MS) {
    consecutivePortalErrors += 1;
    if (consecutivePortalErrors >= 3) {
      circuitOpenUntil = Date.now() + CIRCUIT_PAUSE_MS;
      console.warn(`[PV-WATCHER] Circuit breaker open (slow portal: ${elapsedMs}ms)`);
    }
  } else {
    consecutivePortalErrors = 0;
  }

  const livePv = round2(pvSnap.groupPv || 0);
  const liveSelfPv = round2(pvSnap.selfPv || 0);
  const seq = getSequelize();

  let prevMacroPv = round2(row.last_macro_pv || 0);
  let prevProcessedPv = 0;
  if (seq) {
    const [stRows] = await seq.query(
      'SELECT macro_pv, processed_pv FROM rcm_sync_state WHERE owner_id = :owner AND month_key = :mKey LIMIT 1',
      { replacements: { owner: buyerId, mKey: ist.monthKey } }
    ).catch(() => [[]]);
    if (stRows && stRows[0]) {
      prevMacroPv = Math.max(prevMacroPv, round2(stRows[0].macro_pv || 0));
      prevProcessedPv = round2(stRows[0].processed_pv || 0);
    }
  }

  const pvChanged = livePv > 0 && Math.abs(livePv - prevMacroPv) > PV_EPS;
  const hasGap = livePv > 0 && Math.abs(livePv - prevProcessedPv) > PV_EPS;

  // Gap-aware cap: avoid sleeping 3-6h during daytime while processed_pv lags macro_pv
  const minsOfDay = ist.hour * 60 + ist.minute;
  const isNightQuiet = minsOfDay >= 30 && minsOfDay <= 390;
  const effectiveNextCheckAt = (hasGap && !isNightQuiet)
    ? new Date(Math.min(nextCheckAt.getTime(), Date.now() + 10 * 60 * 1000 + jitterMs))
    : nextCheckAt;

  await rcmSessionService.updateWatcherSessionMeta(buyerId, {
    nextCheckAt: effectiveNextCheckAt,
    lastMacroPv: livePv > 0 ? livePv : prevMacroPv,
    needsRelogin: 0
  });

  if (!pvChanged && !hasGap) {
    return;
  }

  if (livePv > 0 && seq) {
    await seq.query(
      `UPDATE rcm_sync_state
          SET macro_pv = :macroPv,
              residual_pv = GREATEST(0, ROUND(:macroPv - processed_pv, 2)),
              state = IF(ABS(:macroPv - processed_pv) > 0.05, 'BOUNDED', state),
              updated_at = :now
        WHERE owner_id = :owner AND month_key = :mKey`,
      { replacements: { macroPv: livePv, now: new Date(), owner: buyerId, mKey: ist.monthKey } }
    ).catch(() => {});

    if (socketService && typeof socketService.emitToBuyer === 'function') {
      socketService.emitToBuyer(buyerId, 'LIFELINES_PV_TICK', {
        buyerId,
        monthKey: ist.monthKey,
        totalPv: livePv,
        selfPv: liveSelfPv,
        deltaPv: round2(livePv - prevMacroPv),
        updatedAt: new Date().toISOString()
      });
    }
  }

  const lastDeepAt = lastDeepCrawlAtMap.get(buyerId) || 0;
  if (Date.now() - lastDeepAt >= DEEP_CRAWL_COOLDOWN_MS) {
    const core = getLifelineCore();
    if (core && typeof core.triggerBackgroundDeltaCrawl === 'function') {
      const started = core.triggerBackgroundDeltaCrawl(session, buyerId, { totalPv: livePv, selfPv: liveSelfPv });
      if (started !== false) {
        lastDeepCrawlAtMap.set(buyerId, Date.now());
        if (lastDeepCrawlAtMap.size > 3000) lastDeepCrawlAtMap.clear();
      } else {
        await rcmSessionService.updateWatcherSessionMeta(buyerId, {
          nextCheckAt: new Date(Date.now() + 2 * 60 * 1000)
        });
      }
    }
  }

  if (pvChanged) {
    await propagateUpdateToUplines(buyerId, ist.monthKey);
  }
}

async function runWatcherTick() {
  if (tickRunning) return;
  if (Date.now() < circuitOpenUntil) return;
  tickRunning = true;
  const tickState = { relogins: 0, lastLoginAt: 0 };
  try {
    const dueUsers = await rcmSessionService.getDueWatcherSessions(BATCH_SIZE);
    if (!dueUsers || dueUsers.length === 0) return;

    const ist = getIstParts();
    for (const row of dueUsers) {
      if (Date.now() < circuitOpenUntil) break;
      try {
        await checkSingleUser(row, ist, tickState);
      } catch (err) {
        console.warn(`[PV-WATCHER USER ${row.buyer_id} WARN]:`, err.message);
      }
      await sleep(1300 + Math.floor(Math.random() * 1000));
    }
  } catch (err) {
    console.warn('[PV-WATCHER TICK WARN]:', err.message);
  } finally {
    tickRunning = false;
  }
}

async function runDbReconcileSweep() {
  if (reconcileSweepRunning) return;
  reconcileSweepRunning = true;
  const sweepStartMs = Date.now();
  const since = new Date(lastReconcileSweepAt);
  try {
    const seq = getSequelize();
    if (!seq) return;
    let activeView = null;
    try { activeView = require('./rcmActiveView'); } catch {}
    if (!activeView || typeof activeView.reconcileOwner !== 'function') return;

    const ist = getIstParts();
    const staleSet = new Set();

    // A) Active count drift between rcm_active_view / rcm_sync_state / rcm_downline_nodes
    const [countDrift] = await seq.query(
      `SELECT m.owner_id
         FROM rcm_tree_meta m
         LEFT JOIN rcm_sync_state st ON st.owner_id = m.owner_id AND st.month_key = :mKey
         LEFT JOIN (
           SELECT owner_id,
                  COUNT(*) AS av_total,
                  SUM(CASE WHEN buyer_id <> owner_id THEN 1 ELSE 0 END) AS av_buyers
             FROM rcm_active_view
            WHERE month_key = :mKey
            GROUP BY owner_id
         ) av ON av.owner_id = m.owner_id
         LEFT JOIN (
           SELECT tm.owner_id,
                  COUNT(DISTINCT CASE WHEN n.self_pv > 0 AND n.status = 1 THEN n.buyer_id END) AS node_active
             FROM rcm_tree_members tm
             JOIN rcm_downline_nodes n ON n.buyer_id = tm.buyer_id
            GROUP BY tm.owner_id
         ) dn ON dn.owner_id = m.owner_id
        WHERE m.owner_id <> 8917422
          AND (
            COALESCE(av.av_buyers, 0) <> COALESCE(dn.node_active, 0)
            OR (st.owner_id IS NOT NULL AND COALESCE(st.buyers, 0) NOT IN (COALESCE(av.av_buyers, 0), COALESCE(av.av_total, 0)))
          )`,
      { replacements: { mKey: ist.monthKey } }
    ).catch(() => [[]]);
    for (const r of countDrift || []) staleSet.add(Number(r.owner_id));

    // B) Fast active-only membership check (no REGEXP / CAST join, avoids 30s timeout)
    const [activeNodes] = await seq.query(
      `SELECT buyer_id, parent_id
         FROM rcm_downline_nodes
        WHERE month_key = :mKey
          AND self_pv > 0.05
          AND COALESCE(status, 1) = 1
          AND parent_id IS NOT NULL`,
      { replacements: { mKey: ist.monthKey } }
    ).catch(() => [[]]);
    const [metaRows] = await seq.query(
      `SELECT owner_id FROM rcm_tree_meta WHERE owner_id <> 8917422`
    ).catch(() => [[]]);
    const metaOwnerSet = new Set((metaRows || []).map((r) => Number(r.owner_id)));

    const edges = [];
    const lookupSet = new Set();
    for (const r of activeNodes || []) {
      const bid = Number(r.buyer_id);
      const pStr = String(r.parent_id || '').trim();
      if (!Number.isFinite(bid) || bid <= 0 || !/^\d+$/.test(pStr)) continue;
      const pid = Number(pStr);
      if (!Number.isFinite(pid) || pid <= 0) continue;
      edges.push([bid, pid]);
      lookupSet.add(bid);
      lookupSet.add(pid);
    }

    if (edges.length > 0 && lookupSet.size > 0) {
      const lookupIds = [...lookupSet];
      const ownersByBuyer = new Map();
      for (let i = 0; i < lookupIds.length; i += 500) {
        const slice = lookupIds.slice(i, i + 500);
        const [memRows] = await seq.query(
          `SELECT owner_id, buyer_id
             FROM rcm_tree_members
            WHERE owner_id <> 8917422
              AND buyer_id IN (:ids)`,
          { replacements: { ids: slice } }
        ).catch(() => [[]]);
        for (const mr of memRows || []) {
          const bid = Number(mr.buyer_id);
          const oid = Number(mr.owner_id);
          let s = ownersByBuyer.get(bid);
          if (!s) { s = new Set(); ownersByBuyer.set(bid, s); }
          s.add(oid);
        }
      }
      for (const [bid, pid] of edges) {
        const childOwners = ownersByBuyer.get(bid);
        if (metaOwnerSet.has(pid) && pid !== bid && (!childOwners || !childOwners.has(pid))) {
          staleSet.add(pid);
        }
        const parentOwners = ownersByBuyer.get(pid);
        if (parentOwners) {
          for (const up of parentOwners) {
            if (up !== bid && (!childOwners || !childOwners.has(up))) {
              staleSet.add(up);
            }
          }
        }
      }
    }

    // C) Fast in-place SQL sync for active PV drift (includes owner self-rows, skips heavy reconcileOwner)
    const [pvUpdOwners] = await seq.query(
      `SELECT DISTINCT av.owner_id
         FROM rcm_active_view av
         JOIN rcm_downline_nodes n ON n.buyer_id = av.buyer_id
        WHERE av.month_key = :mKey
          AND n.month_key = :mKey
          AND av.owner_id <> 8917422
          AND COALESCE(n.self_pv, 0) > 0.05
          AND ABS(COALESCE(n.self_pv, 0) - COALESCE(av.self_pv, 0)) > 0.05`,
      { replacements: { mKey: ist.monthKey } }
    ).catch(() => [[]]);
    if (pvUpdOwners && pvUpdOwners.length > 0) {
      await seq.query(
        `UPDATE rcm_active_view av
           JOIN rcm_downline_nodes n ON n.buyer_id = av.buyer_id
            SET av.prev_pv = IF(n.self_pv > av.self_pv, av.self_pv, av.prev_pv),
                av.last_added_pv = IF(n.self_pv > av.self_pv, ROUND(n.self_pv - av.self_pv, 2), av.last_added_pv),
                av.self_pv = n.self_pv,
                av.amt = IF(COALESCE(n.self_repurchase_amt, 0) > 0, n.self_repurchase_amt, av.amt),
                av.updated_at = :now
          WHERE av.month_key = :mKey
            AND n.month_key = :mKey
            AND av.owner_id <> 8917422
            AND COALESCE(n.self_pv, 0) > 0.05
            AND ABS(COALESCE(n.self_pv, 0) - COALESCE(av.self_pv, 0)) > 0.05`,
        { replacements: { mKey: ist.monthKey, now: new Date() } }
      ).catch(() => {});
      for (const r of pvUpdOwners) {
        const oid = Number(r.owner_id);
        if (typeof activeView.invalidateReportCaches === 'function') {
          try { activeView.invalidateReportCaches(oid, { force: true }); } catch {}
        }
        if (typeof activeView.invalidateCountCache === 'function') {
          try { activeView.invalidateCountCache(`${oid}:${ist.monthKey}`); } catch {}
        }
      }
      console.log(`[DB-RECONCILE SWEEP] pvSyncOwners=[${pvUpdOwners.map((r) => r.owner_id).join(',')}]`);
    }

    // Only enqueue reconcileOwner for downline rows that dropped to zero
    const [zeroDrift] = await seq.query(
      `SELECT DISTINCT av.owner_id
         FROM rcm_active_view av
         JOIN rcm_downline_nodes n ON n.buyer_id = av.buyer_id
        WHERE av.month_key = :mKey
          AND n.month_key = :mKey
          AND av.owner_id <> 8917422
          AND av.buyer_id <> av.owner_id
          AND COALESCE(n.self_pv, 0) <= 0.05`,
      { replacements: { mKey: ist.monthKey } }
    ).catch(() => [[]]);
    for (const r of zeroDrift || []) staleSet.add(Number(r.owner_id));

    // Sync stale macro_pv upward for owners without active watcher sessions (e.g. needs_relogin=2 / null)
    await seq.query(
      `UPDATE rcm_sync_state st
         JOIN rcm_downline_nodes r ON r.buyer_id = st.owner_id
         LEFT JOIN rcm_shared_sessions s ON s.buyer_id = st.owner_id
          SET st.macro_pv = r.total_group_pv,
              st.residual_pv = GREATEST(0, ROUND(r.total_group_pv - st.processed_pv, 2)),
              st.updated_at = :now
        WHERE st.month_key = :mKey
          AND st.owner_id <> 8917422
          AND (s.buyer_id IS NULL OR s.needs_relogin <> 0)
          AND r.total_group_pv > COALESCE(st.macro_pv, 0) + 0.05`,
      { replacements: { mKey: ist.monthKey, now: new Date() } }
    ).catch(() => {});

    const nowMs = Date.now();
    const candidates = [...staleSet]
      .filter((id) => Number.isFinite(id) && id > 0 && id !== 8917422)
      .filter((id) => nowMs - (lastReconcileAtMap.get(id) || 0) >= RECONCILE_OWNER_COOLDOWN_MS)
      .slice(0, MAX_RECONCILE_PER_SWEEP);

    const reconciled = [];
    for (const oid of candidates) {
      try {
        await activeView.reconcileOwner({ ownerId: oid, monthKey: ist.monthKey, dryRun: false, force: true });
        lastReconcileAtMap.set(oid, Date.now());
        if (lastReconcileAtMap.size > 3000) lastReconcileAtMap.clear();
        reconciled.push(oid);
      } catch (err) {
        console.warn(`[DB-RECONCILE SWEEP] owner=${oid} warn: ${err.message}`);
      }
      await sleep(250);
    }

    lastReconcileSweepAt = sweepStartMs - 60 * 1000;
    if (reconciled.length > 0) {
      console.log(`[DB-RECONCILE SWEEP] reconciled=${reconciled.length} owners=[${reconciled.join(',')}] ms=${Date.now() - sweepStartMs}`);
    }
  } catch (err) {
    console.warn('[DB-RECONCILE SWEEP WARN]:', err.message);
  } finally {
    reconcileSweepRunning = false;
  }
}

function initPvWatcher() {
  if (watcherTimer) return;
  if (String(process.env.ENABLE_PV_WATCHER || 'false').toLowerCase() !== 'true') {
    console.log('[PV-WATCHER] Disabled via ENABLE_PV_WATCHER=false');
    return;
  }
  const role = String(process.env.SERVER_ROLE || 'all').toLowerCase();
  if (role === 'api') {
    console.log('[PV-WATCHER] Skipped on SERVER_ROLE=api (handled by worker device)');
    return;
  }

  rcmSessionService.ensureSessionTable().catch(() => {});
  watcherTimer = setInterval(() => {
    runWatcherTick().catch(() => {});
  }, TICK_INTERVAL_MS);
  if (typeof watcherTimer.unref === 'function') watcherTimer.unref();
  // Start DB-only fan-out reconcile sweep 3 min after boot (avoids colliding with initial GRAPH BUILD)
  reconcileBootTimer = setTimeout(() => {
    runDbReconcileSweep().catch(() => {});
  }, 180000);
  if (typeof reconcileBootTimer.unref === 'function') reconcileBootTimer.unref();
  reconcileSweepTimer = setInterval(() => {
    runDbReconcileSweep().catch(() => {});
  }, RECONCILE_SWEEP_MS);
  if (typeof reconcileSweepTimer.unref === 'function') reconcileSweepTimer.unref();
  gapHunterService.initGapHunter({
    onDataChanged: () => {
      if (gapReconcileDebounceTimer) return;
      gapReconcileDebounceTimer = setTimeout(() => {
        gapReconcileDebounceTimer = null;
        runDbReconcileSweep().catch(() => {});
      }, 5000);
      if (typeof gapReconcileDebounceTimer.unref === 'function') gapReconcileDebounceTimer.unref();
    }
  });
  console.log(`[PV-WATCHER] Started (role=${role}, tick=${TICK_INTERVAL_MS / 1000}s, batch=${BATCH_SIZE}, maxRelogins=${MAX_RELOGINS_PER_TICK}, reconcileSweep=${RECONCILE_SWEEP_MS / 1000}s)`);
}

function stopPvWatcher() {
  if (watcherTimer) {
    clearInterval(watcherTimer);
    watcherTimer = null;
  }
  if (reconcileBootTimer) {
    clearTimeout(reconcileBootTimer);
    reconcileBootTimer = null;
  }
  if (reconcileSweepTimer) {
    clearInterval(reconcileSweepTimer);
    reconcileSweepTimer = null;
  }
  if (gapReconcileDebounceTimer) {
    clearTimeout(gapReconcileDebounceTimer);
    gapReconcileDebounceTimer = null;
  }
  gapHunterService.stopGapHunter();
}

module.exports = {
  initPvWatcher,
  stopPvWatcher,
  propagateUpdateToUplines,
  runWatcherTick,
  runDbReconcileSweep
};
