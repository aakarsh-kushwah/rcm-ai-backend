'use strict';

/**
 * services/pvWatcherService.js
 *
 * Production-grade, RCM-portal-safe Background PV Watcher:
 *  - 1-Call Macro PV Gatekeeper (0 extra calls when leg PV is unchanged)
 *  - Smart User Activity Tiers + Month Start/End Surge Mode + Night Quiet Window (IST)
 *  - Global Rate Limit (jittered sequential calls) + Auto Circuit Breaker + Dead-Session Pause
 *  - Coalesced Deep Pruned Delta Crawl (min 10m cooldown per user)
 *  - Bottom-Up Upline Propagation (updates upline rcm_active_view & bumps reconcile priority)
 */

const rcmSessionService = require('./rcmSessionService');
const rcmGroupScraper = require('./rcmGroupScraper');

let socketService = null;
try { socketService = require('./socketService'); } catch {}

const TICK_INTERVAL_MS = Math.max(20000, Number(process.env.PV_WATCHER_TICK_MS) || 45000);
const BATCH_SIZE = Math.max(1, Math.min(8, Number(process.env.PV_WATCHER_BATCH_SIZE) || 4));
const DEEP_CRAWL_COOLDOWN_MS = Math.max(5 * 60 * 1000, Number(process.env.PV_WATCHER_DEEP_COOLDOWN_MS) || 10 * 60 * 1000);
const CIRCUIT_PAUSE_MS = 3 * 60 * 1000;
const SLOW_PORTAL_MS = 4500;
const PV_EPS = 0.05;

let watcherTimer = null;
let tickRunning = false;
let consecutivePortalErrors = 0;
let circuitOpenUntil = 0;

const lastDeepCrawlAtMap = new Map();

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

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function withTimeout(promise, ms, fallback) {
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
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
  // Night Quiet Window: 00:30 - 06:30 IST
  const minsOfDay = ist.hour * 60 + ist.minute;
  if (minsOfDay >= 30 && minsOfDay <= 390) {
    return 90 * 60 * 1000;
  }

  const ageMs = Math.max(0, Date.now() - (new Date(lastActiveAt).getTime() || 0));
  const isSurgeDay = ist.day <= 3 || ist.day >= 28;

  // Tier 1: Active now (< 30 min)
  if (ageMs <= 30 * 60 * 1000) {
    return (isSurgeDay ? 2.5 : 4) * 60 * 1000;
  }
  // Tier 2: Daily active (< 48h)
  if (ageMs <= 48 * 60 * 60 * 1000) {
    return (isSurgeDay ? 8 : 25) * 60 * 1000;
  }
  // Tier 3: Weekly active (2-7 days)
  return (isSurgeDay ? 60 : 180) * 60 * 1000;
}

/**
 * Bottom-Up Upline Propagation (Zero Extra RCM Portal Calls):
 * When a downline user's PV changes, immediately:
 *  1. Propagate updated buyer PV/amount into registered uplines' rcm_active_view
 *  2. Pull uplines' next_check_at to NOW so their official macro PV reconciles next tick
 */
async function propagateUpdateToUplines(downlineBuyerId, monthKey) {
  const seq = getSequelize();
  if (!seq) return;
  const numId = Number(downlineBuyerId);
  if (!Number.isFinite(numId) || numId <= 0) return;

  try {
    const [uplineRows] = await seq.query(
      `SELECT DISTINCT root_buyer_id AS upline_id
         FROM rcm_downline_nodes
        WHERE buyer_id = :downlineId
          AND root_buyer_id IS NOT NULL
          AND root_buyer_id <> :downlineId
        LIMIT 10`,
      { replacements: { downlineId: numId } }
    ).catch(() => [[]]);

    if (!Array.isArray(uplineRows) || uplineRows.length === 0) return;

    const now = new Date();
    for (const row of uplineRows) {
      const uplineId = Number(row.upline_id);
      if (!Number.isFinite(uplineId) || uplineId <= 0) continue;

      // 1. Update matching buyers already in upline's rcm_active_view (preserves exact upline leg)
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

      // 2. If we know downline user's exact leg in upline's active view, insert newly active members too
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

      // 3. Pull upline's next check to NOW so official macro PV reconciles immediately
      await rcmSessionService.bumpSessionCheckNow(uplineId).catch(() => {});
    }
  } catch (err) {
    console.warn('[PV-WATCHER UPLINE PROP WARN]:', err.message);
  }
}

async function checkSingleUser(row, ist) {
  const buyerId = Number(row.buyer_id);
  const nextIntervalMs = computeNextCheckIntervalMs(row.last_active_at, ist);
  const jitterMs = Math.floor(Math.random() * 25000);
  const nextCheckAt = new Date(Date.now() + nextIntervalMs + jitterMs);

  const session = await rcmSessionService.getSession(buyerId, { fromWatcher: true });
  if (!session) {
    await rcmSessionService.updateWatcherSessionMeta(buyerId, { needsRelogin: true });
    return;
  }

  const startedAt = Date.now();
  const pvSnap = typeof rcmGroupScraper.fetchPvOnlyFull === 'function'
    ? await withTimeout(rcmGroupScraper.fetchPvOnlyFull(session, buyerId, ist.month, ist.year), 5000, { ok: false, timeout: true })
    : { ok: false };
  const elapsedMs = Date.now() - startedAt;

  // Handle expired session cleanly ? zero retry loops
  if (pvSnap && (pvSnap.sessionExpired || pvSnap.status === 401 || pvSnap.status === 403)) {
    await rcmSessionService.clearSession(buyerId).catch(() => {});
    await rcmSessionService.updateWatcherSessionMeta(buyerId, { needsRelogin: true });
    return;
  }

  // Circuit breaker on slow or failing RCM portal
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

  // Save watcher schedule & macro PV
  await rcmSessionService.updateWatcherSessionMeta(buyerId, {
    nextCheckAt,
    lastMacroPv: livePv > 0 ? livePv : prevMacroPv
  });

  // Gatekeeper: Zero change & zero gap -> STOP (0 extra portal calls)
  if (!pvChanged && !hasGap) {
    return;
  }

  // Fast Lane: Update rcm_sync_state macro PV immediately + push live socket tick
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

  // Deep Delta Lane: Coalesced pruned crawl (max once per DEEP_CRAWL_COOLDOWN_MS per user)
  const lastDeepAt = lastDeepCrawlAtMap.get(buyerId) || 0;
  if (Date.now() - lastDeepAt >= DEEP_CRAWL_COOLDOWN_MS) {
    lastDeepCrawlAtMap.set(buyerId, Date.now());
    if (lastDeepCrawlAtMap.size > 3000) lastDeepCrawlAtMap.clear();
    const core = getLifelineCore();
    if (core && typeof core.triggerBackgroundDeltaCrawl === 'function') {
      core.triggerBackgroundDeltaCrawl(session, buyerId, { totalPv: livePv, selfPv: liveSelfPv });
    }
  }

  // Bottom-up propagation to registered uplines (zero extra portal calls)
  if (pvChanged) {
    await propagateUpdateToUplines(buyerId, ist.monthKey);
  }
}

async function runWatcherTick() {
  if (tickRunning) return;
  if (Date.now() < circuitOpenUntil) return;
  tickRunning = true;
  try {
    const dueUsers = await rcmSessionService.getDueWatcherSessions(BATCH_SIZE);
    if (!dueUsers || dueUsers.length === 0) return;

    const ist = getIstParts();
    for (const row of dueUsers) {
      if (Date.now() < circuitOpenUntil) break;
      try {
        await checkSingleUser(row, ist);
      } catch (err) {
        console.warn(`[PV-WATCHER USER ${row.buyer_id} WARN]:`, err.message);
      }
      // Gentle jitter (1.3s - 2.3s) between users so RCM portal stays completely safe
      await sleep(1300 + Math.floor(Math.random() * 1000));
    }
  } catch (err) {
    console.warn('[PV-WATCHER TICK WARN]:', err.message);
  } finally {
    tickRunning = false;
  }
}

function initPvWatcher() {
  if (watcherTimer) return;
  if (String(process.env.ENABLE_PV_WATCHER || 'false').toLowerCase() !== 'true') {
    console.log('?? [PV-WATCHER] Disabled via ENABLE_PV_WATCHER=false');
    return;
  }
  const role = String(process.env.SERVER_ROLE || 'all').toLowerCase();
  if (role === 'api') {
    console.log('?? [PV-WATCHER] Skipped on SERVER_ROLE=api (handled by worker device)');
    return;
  }

  rcmSessionService.ensureSessionTable().catch(() => {});
  watcherTimer = setInterval(() => {
    runWatcherTick().catch(() => {});
  }, TICK_INTERVAL_MS);
  if (typeof watcherTimer.unref === 'function') watcherTimer.unref();
  console.log(`??? [PV-WATCHER] Started (role=${role}, tick=${TICK_INTERVAL_MS / 1000}s, batch=${BATCH_SIZE})`);
}

function stopPvWatcher() {
  if (watcherTimer) {
    clearInterval(watcherTimer);
    watcherTimer = null;
  }
}

module.exports = {
  initPvWatcher,
  stopPvWatcher,
  propagateUpdateToUplines
};
