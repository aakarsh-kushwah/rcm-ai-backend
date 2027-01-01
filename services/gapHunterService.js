
const { runRepeatBuyerFastLane } = require('./repeatBuyerFastLane');
const _fastLaneActive = new Set();
function triggerRepeatBuyerFastLane(ownerId, month, year) {
  const k = `${ownerId}_${year}${String(month).padStart(2, '0')}`;
  if (_fastLaneActive.has(k)) return;
  _fastLaneActive.add(k);
  runRepeatBuyerFastLane(Number(ownerId), Number(month), Number(year), { concurrency: 1, skipExisting: true })
    .catch((e) => console.warn('[GAP-HUNTER] fast-lane err:', e?.message))
    .finally(() => _fastLaneActive.delete(k));
}

'use strict';

let _gapAlertSvc = null;
function getGapAlertService() {
  if (_gapAlertSvc !== null) return _gapAlertSvc;
  try { _gapAlertSvc = require('./rcmAlertService'); } catch { _gapAlertSvc = false; }
  return _gapAlertSvc;
}

function fireGapAlert(seq, payload) {
  try {
    const svc = getGapAlertService();
    if (!svc || typeof svc.processMemberAlertDelta !== 'function' || !seq) return;
    const bid = Number(payload.buyerId);
    const pid = Number(payload.parentId);
    if (!Number.isFinite(bid) || bid <= 0) return;

    (async () => {
      const targetId = payload.isNewJoining && Number.isFinite(pid) && pid > 0 ? pid : bid;
      const [owners] = await seq.query(
        `SELECT DISTINCT owner_id, leg, level
           FROM rcm_tree_members
          WHERE buyer_id = :tid AND owner_id <> :bid
          LIMIT 40`,
        { replacements: { tid: targetId, bid } }
      ).catch(() => [[]]);

      if (!Array.isArray(owners) || owners.length === 0) return;
      for (const o of owners) {
        if (typeof ownerId !== "undefined" && typeof month !== "undefined" && typeof year !== "undefined") { triggerRepeatBuyerFastLane(ownerId, month, year); }
    await svc.processMemberAlertDelta({
          ownerId: Number(o.owner_id),
          buyerId: bid,
          buyerName: payload.buyerName || '',
          leg: o.leg || '',
          level: payload.isNewJoining ? Number(o.level || 0) + 1 : Number(o.level || 0),
          newPv: Number(payload.newPv || 0),
          prevPv: payload.prevPv === null || payload.prevPv === undefined ? 0 : Number(payload.prevPv),
          newAmt: Number(payload.amt || 0),
          parentId: Number.isFinite(pid) && pid > 0 ? pid : null,
          isNewJoining: Boolean(payload.isNewJoining),
          isReactivated: Boolean(payload.isReactivated),
          monthKey: payload.mKey || ''
        }).catch(() => {});
      }
    })().catch(() => {});
  } catch {}
}
/* rcm-patch-v3 */
/* rcm-patch-v1 */

/**
 * Resumable Frontier Gap-Hunter + Missing-Amount Micro Retry + Per-Leg Audit.
 * Works purely in small, DB-committed increments so large trees never lose progress
 * on 15-minute crawl timeouts, portal 503/504 backoffs, or PM2 restarts.
 */

const TICK_MS = Math.max(30000, Number(process.env.GAP_HUNTER_TICK_MS) || 60000);
const BOOT_DELAY_MS = Math.max(60000, Number(process.env.GAP_HUNTER_BOOT_DELAY_MS) || 240000);
const FRONTIER_BATCH = Math.max(1, Math.min(8, Number(process.env.GAP_HUNTER_FRONTIER_BATCH) || 4));
const AMT_BATCH = Math.max(1, Math.min(12, Number(process.env.GAP_HUNTER_AMT_BATCH) || 6));
const LEAF_INFO_CAP_PER_PARENT = 6;
const ZERO_VERIFY_CAP_PER_PARENT = 2;
const PORTAL_PAUSE_BACKOFF_MS = 3 * 60 * 1000;
const EPS = 0.05;
const GAP_THRESHOLD = 1.0;
const MAX_UINT32 = 4294967295;
const portalGovernor = require('./portalGovernor');
const SUPER_ROOT_ID = String(process.env.GAP_HUNTER_EXCLUDED_OWNERS || '8917422')
  .split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);
if (!SUPER_ROOT_ID.length) SUPER_ROOT_ID.push(0);

let timer = null;
let bootTimer = null;
let running = false;
let pausedUntil = 0;
let onDataChangedCb = null;

// Cooldown maps: id -> { until: ms, fails: number }
const frontierCooldown = new Map();
const amtCooldown = new Map();

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const validUint32 = (v) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= MAX_UINT32;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jitter = (max = 250) => Math.floor(Math.random() * max);

function getIstParts() {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = fmt.formatToParts(new Date());
  const pick = (type, fb) => {
    const p = parts.find((x) => x.type === type);
    const n = p ? Number(p.value) : NaN;
    return Number.isFinite(n) ? n : fb;
  };
  const year = pick('year', 2026);
  const month = pick('month', 12);
  const day = pick('day', 1);
  const hour = pick('hour', 12);
  const minute = pick('minute', 0);
  return {
    year,
    month,
    day,
    hour,
    minute,
    monthKey: `${year}${String(month).padStart(2, '0')}`
  };
}

function getDb() {
  try { return require('../models').sequelize; } catch { return null; }
}
function getScraper() {
  return require('./rcmGroupScraper');
}
function getSessionSvc() {
  return require('./rcmSessionService');
}
function getActiveView() {
  try { return require('./rcmActiveView'); } catch { return null; }
}

function markCooldown(map, key, isProgress) {
  if (map.size > 5000) map.clear();
  if (isProgress) {
    map.set(key, { until: Date.now() + 5 * 60 * 1000, fails: 0 });
    return;
  }
  const prev = map.get(key) || { fails: 0 };
  const fails = prev.fails + 1;
  const backoffMs = fails === 1
    ? 15 * 60 * 1000
    : (fails === 2 ? 45 * 60 * 1000 : 2 * 60 * 60 * 1000);
  map.set(key, { until: Date.now() + backoffMs, fails });
}

function onCooldown(map, key) {
  const e = map.get(key);
  return Boolean(e && Date.now() < e.until);
}

function isHardUnfetchableInfoErr(bid, info) {
  if (!info || info.ok) return false;
  const errStr = String(info.error || '');
  const isProv10 = /^\d{10}$/.test(String(bid));
  return (
    /HTTP\s+(400|404|422)\b/.test(errStr) ||
    (isProv10 && /HTTP\s+500\b/.test(errStr))
  );
}

function invalidateOwners(activeView, ownerIds, mKey) {
  if (!activeView) return;
  for (const raw of ownerIds) {
    const oid = Number(raw);
    if (!validUint32(oid)) continue;
    if (typeof activeView.invalidateReportCaches === 'function') {
      try { activeView.invalidateReportCaches(oid, { force: true }); } catch {}
    }
    if (typeof activeView.invalidateCountCache === 'function') {
      try { activeView.invalidateCountCache(`${oid}:${mKey}`); } catch {}
    }
  }
}

async function loadOwnerCoverage(seq) {
  const [sessRows] = await seq.query(
    `SELECT s.buyer_id, COALESCE(m.member_count, 999999) AS member_count
       FROM rcm_shared_sessions s
       LEFT JOIN rcm_tree_meta m ON m.owner_id = s.buyer_id
      WHERE s.needs_relogin = 0
        AND s.buyer_id NOT IN (:superRoot)
        AND s.expires_at > NOW()`,
    { replacements: { superRoot: SUPER_ROOT_ID } }
  ).catch(() => [[]]);

  const activeOwnerSizes = new Map();
  for (const r of sessRows || []) {
    const oid = Number(r.buyer_id);
    if (validUint32(oid)) activeOwnerSizes.set(oid, num(r.member_count) || 999999);
  }
  return activeOwnerSizes;
}

async function getCandidateOwnerIds(seq, buyerId, activeOwnerSizes, deadSessions) {
  const list = [];
  if (activeOwnerSizes.has(buyerId) && !deadSessions.has(buyerId)) {
    list.push({ oid: buyerId, size: activeOwnerSizes.get(buyerId) });
  }
  const [rows] = await seq.query(
    `SELECT owner_id
       FROM rcm_tree_members
      WHERE buyer_id = :bid
        AND owner_id NOT IN (:superRoot)`,
    { replacements: { bid: buyerId, superRoot: SUPER_ROOT_ID } }
  ).catch(() => [[]]);

  for (const r of rows || []) {
    const oid = Number(r.owner_id);
    if (oid === buyerId) continue;
    if (activeOwnerSizes.has(oid) && !deadSessions.has(oid)) {
      list.push({ oid, size: activeOwnerSizes.get(oid) });
    }
  }
  // Prefer smallest covering tree first so load spreads naturally across active sessions
  list.sort((a, b) => a.size - b.size);
  return list.map((x) => x.oid);
}

async function acquireSession(ownerId, sessionCache, deadSessions) {
  if (deadSessions.has(ownerId)) return null;
  if (sessionCache.has(ownerId)) return sessionCache.get(ownerId);
  const sessSvc = getSessionSvc();
  const s = await sessSvc.getSession(ownerId, { fromWatcher: true }).catch(() => null);
  sessionCache.set(ownerId, s || null);
  if (!s) deadSessions.add(ownerId);
  return s || null;
}

async function syncAmtToActiveView(seq, activeView, buyerId, mKey, amt, now) {
  const [owners] = await seq.query(
    `SELECT DISTINCT owner_id
       FROM rcm_active_view
      WHERE buyer_id = :bid AND month_key = :mKey AND owner_id NOT IN (:superRoot)`,
    { replacements: { bid: buyerId, mKey, superRoot: SUPER_ROOT_ID } }
  ).catch(() => [[]]);

  if (!owners || owners.length === 0) return;
  await seq.query(
    `UPDATE rcm_active_view
        SET amt = :amt,
            amt_known = 1,
            updated_at = :now
      WHERE buyer_id = :bid
        AND month_key = :mKey
        AND owner_id NOT IN (:superRoot)`,
    { replacements: { amt: round2(amt), now, bid: buyerId, mKey, superRoot: SUPER_ROOT_ID } }
  ).catch(() => {});
  invalidateOwners(activeView, owners.map((r) => r.owner_id), mKey);
}

async function syncPvToActiveView(seq, activeView, buyerId, mKey, selfPv, now) {
  const [owners] = await seq.query(
    `SELECT DISTINCT owner_id
       FROM rcm_active_view
      WHERE buyer_id = :bid AND month_key = :mKey AND owner_id NOT IN (:superRoot)
        AND ABS(COALESCE(self_pv, 0) - :spv) > :eps`,
    { replacements: { bid: buyerId, mKey, superRoot: SUPER_ROOT_ID, spv: round2(selfPv), eps: EPS } }
  ).catch(() => [[]]);

  if (!owners || owners.length === 0) return;
  await seq.query(
    `UPDATE rcm_active_view
        SET prev_pv = IF(:spv > self_pv, self_pv, prev_pv),
            last_added_pv = IF(:spv > self_pv, ROUND(:spv - self_pv, 2), last_added_pv),
            self_pv = :spv,
            updated_at = :now
      WHERE buyer_id = :bid
        AND month_key = :mKey
        AND owner_id NOT IN (:superRoot)
        AND ABS(COALESCE(self_pv, 0) - :spv) > :eps`,
    { replacements: { spv: round2(selfPv), now, bid: buyerId, mKey, eps: EPS } }
  ).catch(() => {});
  invalidateOwners(activeView, owners.map((r) => r.owner_id), mKey);
}

async function verifyDropWithReread(scraper, session, buyerId, ist, candidatePv, storedPv) {
  if (!(storedPv > EPS) || candidatePv >= storedPv - EPS) {
    return { pv: round2(candidatePv), confirmed: true };
  }
  await sleep(350 + jitter(250));
  const check = await scraper.fetchPvOnlyFull(session, buyerId, ist.month, ist.year);
  if (check?.status === 403) throw new Error('PORTAL_BLOCKED');
  if (check && (check.sessionExpired || check.status === 401)) {
    throw new Error('SESSION_EXPIRED');
  }
  if (!check || !check.ok) {
    return { pv: round2(storedPv), confirmed: false };
  }
  const secondPv = round2(check.selfPv || 0);
  if (secondPv >= storedPv - EPS) {
    return { pv: round2(storedPv), confirmed: false };
  }
  return { pv: secondPv, confirmed: true };
}

async function backfillKnownAmountsZeroHits(seq, activeView, mKey) {
  const [owners] = await seq.query(
    `SELECT DISTINCT av.owner_id
       FROM rcm_active_view av
       JOIN rcm_downline_nodes n ON n.buyer_id = av.buyer_id
      WHERE av.month_key = :mKey
        AND n.month_key = :mKey
        AND av.owner_id NOT IN (:superRoot)
        AND av.amt_known = 0
        AND av.self_pv > :eps
        AND COALESCE(n.self_repurchase_amt, 0) > :eps`,
    { replacements: { mKey, superRoot: SUPER_ROOT_ID, eps: EPS } }
  ).catch(() => [[]]);

  if (!owners || owners.length === 0) return 0;
  const [res] = await seq.query(
    `UPDATE rcm_active_view av
       JOIN rcm_downline_nodes n ON n.buyer_id = av.buyer_id
        SET av.amt = n.self_repurchase_amt,
            av.amt_known = 1,
            av.updated_at = :now
      WHERE av.month_key = :mKey
        AND n.month_key = :mKey
        AND av.owner_id NOT IN (:superRoot)
        AND av.amt_known = 0
        AND av.self_pv > :eps
        AND COALESCE(n.self_repurchase_amt, 0) > :eps`,
    { replacements: { mKey, superRoot: SUPER_ROOT_ID, eps: EPS, now: new Date() } }
  ).catch(() => [{ affectedRows: 0 }]);

  invalidateOwners(activeView, owners.map((r) => r.owner_id), mKey);
  return num(res && res.affectedRows);
}

function orderFrontiers(list) {
  const byId = new Map(list.map((f) => [f.buyerId, f]));
  const net = new Map(list.map((f) => [f.buyerId, f.gapPv]));
  const folded = new Set();
  for (const f of list) {
    const p = f.gapPv < 0 ? byId.get(f.parentId) : null;
    if (p && p.gapPv > 0) {
      net.set(p.buyerId, net.get(p.buyerId) + f.gapPv);
      folded.add(f.buyerId); // drilling the parent refreshes this child
    }
  }
  const left = list.filter((f) => !folded.has(f.buyerId));
  const getPriorityTier = (f) => {
    if (Number.isFinite(f.priorityTier)) return f.priorityTier;
    if (f.legType && f.legType !== 'A') return 1;
    return 0;
  };
  const real = left.filter((f) => net.get(f.buyerId) > GAP_THRESHOLD)
    .sort((a, b) => (getPriorityTier(b) - getPriorityTier(a)) || (net.get(b.buyerId) - net.get(a.buyerId)));
  const repair = left.filter((f) => net.get(f.buyerId) <= GAP_THRESHOLD)
    .sort((a, b) => Math.abs(b.gapPv) - Math.abs(a.gapPv));
  list.length = 0;
  for (let i = 0, j = 0; i < real.length || j < repair.length;) {
    for (let k = 0; k < 3 && i < real.length; k += 1) list.push(real[i++]);
    if (j < repair.length) list.push(repair[j++]);
  }
}

async function scanFrontiersAndLegs(seq, mKey) {
  const [nodes] = await seq.query(
    `SELECT CAST(buyer_id AS CHAR) AS buyer_id,
            CAST(parent_id AS CHAR) AS parent_id,
            self_pv,
            total_group_pv,
            COALESCE(status, 1) AS status,
            COALESCE(UPPER(TRIM(leg_type)), '') AS leg_type
       FROM rcm_downline_nodes
      WHERE month_key = :mKey AND total_group_pv > :eps
     UNION
     SELECT CAST(buyer_id AS CHAR) AS buyer_id,
            CAST(parent_id AS CHAR) AS parent_id,
            self_pv,
            total_group_pv,
            COALESCE(status, 1) AS status,
            COALESCE(UPPER(TRIM(leg_type)), '') AS leg_type
       FROM rcm_downline_nodes
      WHERE month_key = :mKey AND self_pv > :eps`,
    { replacements: { mKey, eps: EPS } }
  ).catch(() => [[]]);

  const childSum = new Map();
  for (const r of nodes || []) {
    const pid = r.parent_id ? String(r.parent_id).trim() : '';
    if (!pid || pid === '0') continue;
    childSum.set(pid, (childSum.get(pid) || 0) + num(r.total_group_pv));
  }

  const frontiers = [];
  for (const r of nodes || []) {
    const gpv = num(r.total_group_pv);
    if (gpv <= GAP_THRESHOLD) continue;
    const spv = num(r.self_pv);
    const csum = childSum.get(r.buyer_id) || 0;
    const gap = round2(gpv - spv - csum);
    if (Math.abs(gap) > GAP_THRESHOLD) {
      frontiers.push({
        parentId: Number(r.parent_id) || 0,
        buyerId: Number(r.buyer_id),
        selfPv: round2(spv),
        groupPv: round2(gpv),
        childSum: round2(csum),
        gapPv: gap,
        legType: r.leg_type || ''
      });
    }
  }
  orderFrontiers(frontiers);

  // Per-leg invariant audit (summed head portal_pv per leg vs downline rcm_active_view sum)
  const [legRows] = await seq.query(
    `SELECT h.owner_id,
            h.leg,
            h.portal_pv,
            ROUND(COALESCE(av.sum_self_pv, 0), 2) AS reports_pv
       FROM (
         SELECT tm.owner_id,
                COALESCE(tm.leg, 'NONE') AS leg,
                ROUND(SUM(COALESCE(n.total_group_pv, 0)), 2) AS portal_pv
           FROM rcm_tree_members tm
           JOIN rcm_downline_nodes n ON n.buyer_id = tm.buyer_id
          WHERE tm.owner_id NOT IN (:superRoot)
            AND tm.depth = 1
          GROUP BY tm.owner_id, COALESCE(tm.leg, 'NONE')
         HAVING portal_pv > :thr
       ) h
       LEFT JOIN (
         SELECT owner_id,
                COALESCE(leg, 'NONE') AS leg,
                SUM(self_pv) AS sum_self_pv
           FROM rcm_active_view
          WHERE month_key = :mKey
            AND buyer_id <> owner_id
          GROUP BY owner_id, COALESCE(leg, 'NONE')
       ) av ON av.owner_id = h.owner_id AND av.leg = h.leg`,
    { replacements: { mKey, superRoot: SUPER_ROOT_ID, thr: GAP_THRESHOLD } }
  ).catch(() => [[]]);

  const legDrifts = [];
  for (const r of legRows || []) {
    const gap = round2(num(r.reports_pv) - num(r.portal_pv));
    if (Math.abs(gap) > GAP_THRESHOLD) {
      legDrifts.push(`${r.owner_id}:${r.leg}=${gap}`);
    }
  }

  // Enqueue depth-1 leg heads for any owner whose portal macro_pv drifted from DB head sums
  const existingFids = new Set(frontiers.map((f) => f.buyerId));
  const [driftHeads] = await seq.query(
    `SELECT tm.buyer_id,
            tm.owner_id,
            ROUND(COALESCE(n.self_pv, 0), 2) AS self_pv,
            ROUND(COALESCE(n.total_group_pv, 0), 2) AS group_pv,
            ROUND(st.macro_pv - COALESCE(own.self_pv, 0) - COALESCE(hs.sum_gpv, 0), 2) AS owner_gap
       FROM rcm_sync_state st
       JOIN rcm_tree_members tm ON tm.owner_id = st.owner_id AND tm.depth = 1
       JOIN rcm_downline_nodes n ON n.buyer_id = tm.buyer_id
       LEFT JOIN rcm_downline_nodes own ON own.buyer_id = st.owner_id AND own.month_key = :mKey
       LEFT JOIN (
         SELECT tm2.owner_id, SUM(COALESCE(n2.total_group_pv, 0)) AS sum_gpv
           FROM rcm_tree_members tm2
           JOIN rcm_downline_nodes n2 ON n2.buyer_id = tm2.buyer_id AND n2.month_key = :mKey
          WHERE tm2.depth = 1
          GROUP BY tm2.owner_id
       ) hs ON hs.owner_id = st.owner_id
      WHERE st.month_key = :mKey
        AND st.owner_id NOT IN (:superRoot)
        AND ABS(st.macro_pv - COALESCE(own.self_pv, 0) - COALESCE(hs.sum_gpv, 0)) > :thr`,
    { replacements: { mKey, superRoot: SUPER_ROOT_ID, thr: GAP_THRESHOLD } }
  ).catch(() => [[]]);

  let addedDrift = 0;
  for (const dh of driftHeads || []) {
    const bid = Number(dh.buyer_id);
    if (!validUint32(bid) || existingFids.has(bid)) continue;
    existingFids.add(bid);
    frontiers.push({
      parentId: Number(dh.owner_id) || 0,
      buyerId: bid,
      selfPv: round2(num(dh.self_pv)),
      groupPv: round2(num(dh.group_pv)),
      childSum: 0,
      gapPv: round2(num(dh.owner_gap))
    });
    addedDrift += 1;
  }
  if (frontiers.length > 0) {
    const [activeRows] = await seq.query(
      `SELECT DISTINCT CAST(activeBuyerId AS UNSIGNED) AS oid
         FROM NotificationTokens
        WHERE status = 'ACTIVE' AND activeBuyerId IS NOT NULL AND lifelineVerifiedAt IS NOT NULL
       UNION
       SELECT DISTINCT CAST(buyer_id AS UNSIGNED) AS oid
         FROM rcm_lifeline_credentials
        WHERE last_used_at >= NOW() - INTERVAL 3 DAY`
    ).catch(() => [[]]);
    const activeOwners = [...new Set((activeRows || []).map((r) => Number(r.oid)).filter((n) => validUint32(n)))];

    const legsByOwner = new Map();
    for (const r of legRows || []) {
      const oid = Number(r.owner_id);
      if (!oid) continue;
      if (!legsByOwner.has(oid)) legsByOwner.set(oid, []);
      legsByOwner.get(oid).push({ leg: String(r.leg || '').toUpperCase(), pv: num(r.portal_pv) });
    }
    const powerLegByOwner = new Map();
    for (const [oid, arr] of legsByOwner.entries()) {
      if (arr.length >= 2) {
        arr.sort((a, b) => b.pv - a.pv);
        powerLegByOwner.set(oid, arr[0].leg);
      }
    }

    const fids = [...new Set(frontiers.map((f) => Number(f.buyerId)).filter((n) => validUint32(n)))];
    const tierByBuyer = new Map();
    if (activeOwners.length > 0 && fids.length > 0) {
      const [tmRows] = await seq.query(
        `SELECT owner_id, buyer_id, UPPER(TRIM(COALESCE(leg, ''))) AS leg
           FROM rcm_tree_members
          WHERE owner_id IN (:activeOwners)
            AND buyer_id IN (:fids)`,
        { replacements: { activeOwners, fids } }
      ).catch(() => [[]]);
      for (const r of tmRows || []) {
        const oid = Number(r.owner_id);
        const bid = Number(r.buyer_id);
        const leg = String(r.leg || '').toUpperCase();
        const pLeg = powerLegByOwner.get(oid);
        const tier = (leg && pLeg && leg !== pLeg) ? 3 : 2;
        if (tier > (tierByBuyer.get(bid) || 0)) tierByBuyer.set(bid, tier);
      }
    }
    for (const f of frontiers) {
      const t = tierByBuyer.get(Number(f.buyerId));
      f.priorityTier = t || ((f.legType && f.legType !== 'A') ? 1 : 0);
    }
    orderFrontiers(frontiers);
  } else if (addedDrift > 0) {
    orderFrontiers(frontiers);
  }

  return { frontiers, legDrifts };
}

async function processFrontierWithSession(seq, scraper, activeView, session, frontier, ist, stats) {
  const pid = frontier.buyerId;
  const pidStr = String(pid);
  const mKey = ist.monthKey;
  const now = new Date();

  const [pRows] = await seq.query(
    `SELECT buyer_id, root_buyer_id, parent_id, leg_type, level, name,
            self_pv, total_group_pv, self_repurchase_amt, month_key, COALESCE(status, 1) AS status,
            COALESCE(UPPER(TRIM(leg_type)), '') AS leg_type
       FROM rcm_downline_nodes
      WHERE buyer_id = :pid
      LIMIT 1`,
    { replacements: { pid } }
  ).catch(() => [[]]);
  const prevP = pRows && pRows[0] ? pRows[0] : null;
  const prevParentOfP = prevP && prevP.parent_id ? String(prevP.parent_id).trim() : '';
  const prevSelfP = prevP && prevP.month_key === mKey ? num(prevP.self_pv) : 0;
  const prevAmtP = prevP && prevP.month_key === mKey ? num(prevP.self_repurchase_amt) : 0;
  const isPRoot = Boolean(prevP && Number(prevP.root_buyer_id) === pid);
  const inheritLeg = null; // owner-relative legs are owned by rcmActiveView + syncOverviewFast
  const inheritRoot = prevP && validUint32(prevP.root_buyer_id) ? Number(prevP.root_buyer_id) : null;
  const parentLevel = prevP ? num(prevP.level) : 1;

  // 1) Refresh parent live macro + self PV
  const pvSnap = await scraper.fetchPvOnlyFull(session, pid, ist.month, ist.year);
  if (pvSnap?.status === 403) throw new Error('PORTAL_BLOCKED');
  if (pvSnap && (pvSnap.sessionExpired || pvSnap.status === 401)) {
    throw new Error('SESSION_EXPIRED');
  }

  let liveGroupPv = prevP ? num(prevP.total_group_pv) : frontier.groupPv;
  let liveSelfPv = prevSelfP;
  if (pvSnap && pvSnap.ok) {
    liveGroupPv = round2(pvSnap.groupPv || 0);
    const candSelf = round2(pvSnap.selfPv || 0);
    const ver = await verifyDropWithReread(scraper, session, pid, ist, candSelf, prevSelfP);
    liveSelfPv = ver.pv;
  }

  // 2) Fetch direct children list of parent
  await sleep(450 + jitter(250));
  const kids = await scraper.fetchPvChildren(session, pid, ist.month, ist.year);
  const kidsComplete = Boolean(kids && kids._complete);

  // Update parent node totals + timestamp
  await seq.query(
    `UPDATE rcm_downline_nodes
        SET total_group_pv = :gpv,
            self_pv = :spv,
            current_pv = :spv,
            pv = :ipv,
            month_key = :mKey,
            children_synced_at = :now,
            last_synced_at = :now
      WHERE buyer_id = :pid`,
    {
      replacements: {
        gpv: liveGroupPv,
        spv: liveSelfPv,
        ipv: Math.min(16777215, Math.max(0, Math.round(liveSelfPv))),
        mKey,
        now,
        pid
      }
    }
  ).catch(() => {});

  if (Math.abs(liveSelfPv - prevSelfP) > EPS) {
    await syncPvToActiveView(seq, activeView, pid, mKey, liveSelfPv, now);
  }

  // Fetch parent distributor info if its self PV changed or amount missing
  if (liveSelfPv > EPS && !onCooldown(amtCooldown, pid) && (Math.abs(liveSelfPv - prevSelfP) > EPS || prevAmtP <= EPS)) {
    await sleep(450 + jitter(200));
    const pInfo = await scraper.fetchDistributorInfo(session, pid);
    if (pInfo && pInfo.ok && num(pInfo.amt) > 0) {
      const amt = round2(pInfo.amt);
      await seq.query(
        `UPDATE rcm_downline_nodes
            SET repurchase_amt = :amt,
                self_repurchase_amt = :amt,
                kyc_status = COALESCE(:kyc, kyc_status),
                name = COALESCE(:nm, name),
                last_synced_at = :now
          WHERE buyer_id = :pid`,
        {
          replacements: {
            amt,
            kyc: pInfo.kycStatus ? String(pInfo.kycStatus).slice(0, 50) : null,
            nm: pInfo.name ? String(pInfo.name).slice(0, 100) : null,
            now,
            pid
          }
        }
      ).catch(() => {});
      await syncAmtToActiveView(seq, activeView, pid, mKey, amt, now);
      amtCooldown.delete(pid);
      stats.amtFixed += 1;
    } else if (isHardUnfetchableInfoErr(pid, pInfo)) {
      amtCooldown.set(pid, { until: Date.now() + 24 * 60 * 60 * 1000, fails: 9 });
    }
  }

  if (!Array.isArray(kids) || kids.length === 0) {
    return { progress: Math.abs(liveSelfPv - prevSelfP) > EPS, changedMembership: false };
  }

  // 3) Load existing DB children of P + any reparented rows matching kids
  const [dbKids] = await seq.query(
    `SELECT buyer_id, parent_id, name, self_pv, total_group_pv, self_repurchase_amt,
            month_key, COALESCE(status, 1) AS status,
            COALESCE(UPPER(TRIM(leg_type)), '') AS leg_type
       FROM rcm_downline_nodes
      WHERE parent_id = :pidStr`,
    { replacements: { pidStr } }
  ).catch(() => [[]]);

  const prevById = new Map();
  for (const r of dbKids || []) prevById.set(String(r.buyer_id), r);

  const missingLookup = [];
  for (const k of kids) {
    const kStr = String(k.id);
    if (!prevById.has(kStr) && validUint32(k.id)) missingLookup.push(Number(k.id));
  }
  for (let i = 0; i < missingLookup.length; i += 300) {
    const slice = missingLookup.slice(i, i + 300);
    const [extra] = await seq.query(
      `SELECT buyer_id, parent_id, name, self_pv, total_group_pv, self_repurchase_amt,
              month_key, COALESCE(status, 1) AS status,
            COALESCE(UPPER(TRIM(leg_type)), '') AS leg_type
       FROM rcm_downline_nodes
        WHERE buyer_id IN (:ids)`,
      { replacements: { ids: slice } }
    ).catch(() => [[]]);
    for (const r of extra || []) prevById.set(String(r.buyer_id), r);
  }

  const returnedIds = new Set();
  let liveKidsSum = 0;
  let localNew = 0;
  let localUpd = 0;
  let changedMembership = false;
  let leafInfoBudget = LEAF_INFO_CAP_PER_PARENT;
  let zeroVerifyBudget = ZERO_VERIFY_CAP_PER_PARENT;

  for (const k of kids) {
    const kStr = String(k.id);
    if (!validUint32(k.id)) continue;
    const kNum = Number(k.id);
    if (kNum === pid) continue;
    if (prevParentOfP && kStr === prevParentOfP) continue; // prevent parent-child inversion

    returnedIds.add(kStr);
    const kGroupPv = round2(num(k.groupPv));
    liveKidsSum += kGroupPv;

    const isLeaf =
      k.showDownLink === false ||
      k.showDownLink === 0 ||
      String(k.showDownLink).toLowerCase() === 'false' ||
      String(k.showDownLink).toUpperCase() === 'N';

    const prev = prevById.get(kStr) || null;
    const prevSameMonth = Boolean(prev && prev.month_key === mKey);
    const prevSelf = prevSameMonth ? num(prev.self_pv) : 0;
    const prevGroup = prevSameMonth ? num(prev.total_group_pv) : 0;
    const prevAmt = prevSameMonth ? num(prev.self_repurchase_amt) : 0;
    const prevStatus = prev ? Number(prev.status) : 1;
    const hasExplicitStatus = Boolean(k.statusKnown || k.terminated === true);
    const resolveSafeStatus = (selfPvVal) => {
      if (selfPvVal > EPS) return 1;
      if (hasExplicitStatus) return k.terminated ? 0 : 1;
      return prev ? prevStatus : 1;
    };
    const kStatus = resolveSafeStatus(isLeaf ? kGroupPv : prevSelf);
    const kName = k.name ? String(k.name).slice(0, 100) : null;

    if (kGroupPv <= EPS) {
      if (!prev) {
        await seq.query(
          `INSERT INTO rcm_downline_nodes
             (buyer_id, parent_id, root_buyer_id, leg_type, level, name,
              total_group_pv, self_pv, current_pv, pv, repurchase_amt, self_repurchase_amt,
              status, month_key, is_baseline, discovered_at, last_synced_at)
           VALUES
             (:bid, :pidStr, :rootId, NULL, :lvl, :nm,
              0, 0, 0, 0, 0, 0,
              :st, :mKey, 0, :now, :now)
           ON DUPLICATE KEY UPDATE
             parent_id = VALUES(parent_id),
             name = COALESCE(NULLIF(VALUES(name), ''), name),
             status = IF(:hasSt = 1, VALUES(status), status),
             month_key = VALUES(month_key),
             last_synced_at = VALUES(last_synced_at)`,
          {
            replacements: {
              bid: kNum,
              pidStr,
              rootId: inheritRoot,
              lvl: parentLevel + 1,
              nm: kName || `Associate #${kNum}`,
              st: resolveSafeStatus(0),
              hasSt: hasExplicitStatus ? 1 : 0,
              mKey,
              now
            }
          }
        ).catch(() => {});
        localNew += 1;
        stats.newChildren += 1;
        changedMembership = true;
        fireGapAlert(seq, { buyerId: kNum, parentId: Number(pidStr), buyerName: kName, prevPv: 0, newPv: 0, amt: 0, isNewJoining: true, mKey });
        continue;
      }
      if (String(prev.parent_id || '').trim() !== pidStr) {
        await seq.query(
          `UPDATE rcm_downline_nodes
              SET parent_id = :pidStr,
                  name = COALESCE(NULLIF(:nm, ''), name),
                  last_synced_at = :now
            WHERE buyer_id = :bid`,
          { replacements: { pidStr, nm: kName, now, bid: kNum } }
        ).catch(() => {});
        localUpd += 1;
        changedMembership = true;
      }
      if (prev && prevSameMonth && (prevSelf > EPS || prevGroup > EPS) && zeroVerifyBudget > 0) {
        zeroVerifyBudget -= 1;
        await sleep(350 + jitter(200));
        const zCheck = await scraper.fetchPvOnlyFull(session, kNum, ist.month, ist.year);
        if (zCheck?.status === 403) throw new Error('PORTAL_BLOCKED');
        if (zCheck && (zCheck.sessionExpired || zCheck.status === 401)) {
          throw new Error('SESSION_EXPIRED');
        }
        if (zCheck && zCheck.ok && num(zCheck.groupPv) <= EPS && num(zCheck.selfPv) <= EPS) {
          await seq.query(
            `UPDATE rcm_downline_nodes
                SET self_pv = 0, current_pv = 0, total_group_pv = 0, pv = 0,
                    status = :st, month_key = :mKey, last_synced_at = :now
              WHERE buyer_id = :bid`,
            { replacements: { st: resolveSafeStatus(0), mKey, now, bid: kNum } }
          ).catch(() => {});
          localUpd += 1;
          changedMembership = true;
        }
      }
      continue;
    }

    if (!prev) {
      const insSelf = isLeaf ? kGroupPv : round2(Math.max(0, num(k.selfPv)));
      await seq.query(
        `INSERT INTO rcm_downline_nodes
           (buyer_id, parent_id, root_buyer_id, leg_type, level, name,
            total_group_pv, self_pv, current_pv, pv, repurchase_amt, self_repurchase_amt,
            status, month_key, is_baseline, discovered_at, last_synced_at)
         VALUES
           (:bid, :pidStr, :rootId, :leg, :lvl, :nm,
            :gpv, :spv, :spv, :ipv, 0, 0,
            :st, :mKey, 0, :now, :now)
         ON DUPLICATE KEY UPDATE
           parent_id = VALUES(parent_id),
           total_group_pv = VALUES(total_group_pv),
           self_pv = IF(VALUES(self_pv) > 0, VALUES(self_pv), self_pv),
           current_pv = IF(VALUES(current_pv) > 0, VALUES(current_pv), current_pv),
           pv = IF(VALUES(pv) > 0, VALUES(pv), pv),
           name = COALESCE(VALUES(name), name),
           status = IF(VALUES(self_pv) > 0.05, 1, IF(:hasSt = 1, VALUES(status), status)),
           month_key = VALUES(month_key),
           last_synced_at = VALUES(last_synced_at)`,
        {
          replacements: {
            bid: kNum,
            pidStr,
            rootId: inheritRoot,
            leg: inheritLeg,
            lvl: parentLevel + 1,
            nm: kName || `Associate #${kNum}`,
            gpv: kGroupPv,
            spv: insSelf,
            ipv: Math.min(16777215, Math.max(0, Math.round(insSelf))),
            st: kStatus,
            hasSt: hasExplicitStatus ? 1 : 0,
            mKey,
            now
          }
        }
      ).catch(() => {});
      localNew += 1;
      stats.newChildren += 1;
      changedMembership = true;
      fireGapAlert(seq, { buyerId: kNum, parentId: Number(pidStr), buyerName: kName, prevPv: 0, newPv: insSelf, amt: 0, isNewJoining: true, mKey });

      if (isLeaf && insSelf > EPS && leafInfoBudget > 0 && !onCooldown(amtCooldown, kNum)) {
        leafInfoBudget -= 1;
        await sleep(450 + jitter(250));
        const info = await scraper.fetchDistributorInfo(session, kNum);
        if (info && info.ok && num(info.amt) > 0) {
          const amt = round2(info.amt);
          const authNewSt = insSelf > EPS ? 1 : (typeof info.terminated === 'boolean' ? (info.terminated ? 0 : 1) : null);
          await seq.query(
            `UPDATE rcm_downline_nodes
                SET repurchase_amt = :amt,
                    self_repurchase_amt = :amt,
                    status = COALESCE(:authSt, status),
                    kyc_status = COALESCE(:kyc, kyc_status),
                    name = COALESCE(:nm, name),
                    last_synced_at = :now
              WHERE buyer_id = :bid`,
            {
              replacements: {
                amt,
                authSt: authNewSt,
                kyc: info.kycStatus ? String(info.kycStatus).slice(0, 50) : null,
                nm: info.name ? String(info.name).slice(0, 100) : null,
                now,
                bid: kNum
              }
            }
          ).catch(() => {});
          amtCooldown.delete(kNum);
          stats.amtFixed += 1;
        } else if (isHardUnfetchableInfoErr(kNum, info)) {
          amtCooldown.set(kNum, { until: Date.now() + 24 * 60 * 60 * 1000, fails: 9 });
        }
      }
      continue;
    }

    // Existing DB child: compute safe self_pv update
    let nextSelf = prevSelf;
    if (isLeaf) {
      if (kGroupPv < prevSelf - EPS && prevSameMonth) {
        const ver = await verifyDropWithReread(scraper, session, kNum, ist, kGroupPv, prevSelf);
        nextSelf = ver.pv;
      } else {
        nextSelf = kGroupPv;
      }
    } else if (num(k.selfPv) > prevSelf + EPS) {
      nextSelf = round2(num(k.selfPv));
    }

    const nextStatus = resolveSafeStatus(nextSelf);
    const parentChanged = String(prev.parent_id || '').trim() !== pidStr;
    const needsDbWrite =
      !prevSameMonth ||
      parentChanged ||
      Math.abs(kGroupPv - prevGroup) > EPS ||
      Math.abs(nextSelf - prevSelf) > EPS ||
      prevStatus !== nextStatus;

    if (needsDbWrite) {
      await seq.query(
        `UPDATE rcm_downline_nodes
            SET parent_id = :pidStr,
                total_group_pv = :gpv,
                self_pv = :spv,
                current_pv = :spv,
                pv = :ipv,
                name = COALESCE(:nm, name),
                status = :st,
                month_key = :mKey,
                last_synced_at = :now
          WHERE buyer_id = :bid`,
        {
          replacements: {
            pidStr,
            gpv: kGroupPv,
            spv: nextSelf,
            ipv: Math.min(16777215, Math.max(0, Math.round(nextSelf))),
            nm: kName,
            st: nextStatus,
            mKey,
            now,
            bid: kNum
          }
        }
      ).catch(() => {});
      localUpd += 1;
      stats.updChildren += 1;

      if (Math.abs(nextSelf - prevSelf) > EPS) {
        await syncPvToActiveView(seq, activeView, kNum, mKey, nextSelf, now);
      }
      const becameActiveFromTerminated = prev && prevStatus === 0 && nextStatus === 1;
      if (nextSelf > prevSelf + EPS || becameActiveFromTerminated) {
        fireGapAlert(seq, {
          buyerId: kNum,
          parentId: Number(pidStr),
          buyerName: kName,
          prevPv: prevSelf,
          newPv: nextSelf,
          amt: prevAmt,
          isReactivated: becameActiveFromTerminated,
          mKey
        });
      }
      if (parentChanged || (prevSelf <= EPS && nextSelf > EPS) || (prevSelf > EPS && nextSelf <= EPS) || prevStatus !== nextStatus) {
        changedMembership = true;
      }
    }

    if (isLeaf && nextSelf > EPS && leafInfoBudget > 0 && !onCooldown(amtCooldown, kNum) && (Math.abs(nextSelf - prevSelf) > EPS || prevAmt <= EPS)) {
      leafInfoBudget -= 1;
      await sleep(450 + jitter(250));
      const info = await scraper.fetchDistributorInfo(session, kNum);
      if (info && info.ok && num(info.amt) > 0) {
        const amt = round2(info.amt);
        const authLeafSt = nextSelf > EPS ? 1 : (typeof info.terminated === 'boolean' ? (info.terminated ? 0 : 1) : null);
        await seq.query(
          `UPDATE rcm_downline_nodes
              SET repurchase_amt = :amt,
                  self_repurchase_amt = :amt,
                  status = COALESCE(:authSt, status),
                  kyc_status = COALESCE(:kyc, kyc_status),
                  name = COALESCE(:nm, name),
                  last_synced_at = :now
            WHERE buyer_id = :bid`,
          {
            replacements: {
              amt,
              authSt: authLeafSt,
              kyc: info.kycStatus ? String(info.kycStatus).slice(0, 50) : null,
              nm: info.name ? String(info.name).slice(0, 100) : null,
              now,
              bid: kNum
            }
          }
        ).catch(() => {});
        await syncAmtToActiveView(seq, activeView, kNum, mKey, amt, now);
        amtCooldown.delete(kNum);
        stats.amtFixed += 1;
      } else if (isHardUnfetchableInfoErr(kNum, info)) {
        amtCooldown.set(kNum, { until: Date.now() + 24 * 60 * 60 * 1000, fails: 9 });
      }
    }
  }

  // 4) Vanished 10-digit provisional ID auto-zero guard (only when kids list is complete)
  let localProvZero = 0;
  if (kidsComplete && returnedIds.size > 0) {
    for (const ch of dbKids || []) {
      const cid = String(ch.buyer_id);
      if (!/^\d{10}$/.test(cid)) continue;
      if (returnedIds.has(cid)) continue;
      if (num(ch.self_pv) > EPS || num(ch.total_group_pv) > EPS || Number(ch.status) === 1) {
        await seq.query(
          `UPDATE rcm_downline_nodes
              SET self_pv = 0, current_pv = 0, total_group_pv = 0, pv = 0,
                  status = 0, last_synced_at = :now
            WHERE buyer_id = :bid`,
          { replacements: { now, bid: Number(cid) } }
        ).catch(() => {});
        console.log(`[GAP-HUNTER PROVISIONAL AUTO-ZERO] parent=${pid} vanished=${cid}`);
        localProvZero += 1;
        stats.provZero += 1;
        changedMembership = true;
      }
    }
  }

  const afterGap = round2(liveGroupPv - liveSelfPv - liveKidsSum);
  const progress =
    localNew > 0 ||
    localUpd > 0 ||
    localProvZero > 0 ||
    Math.abs(afterGap) <= GAP_THRESHOLD ||
    Math.abs(frontier.gapPv) - Math.abs(afterGap) > 0.5;

  return { progress, changedMembership };
}

async function processUnknownAmounts(seq, scraper, activeView, activeOwnerSizes, sessionCache, deadSessions, mKey, stats) {
  const [rows] = await seq.query(
    `SELECT buyer_id, MAX(self_pv) AS max_pv
       FROM rcm_active_view
      WHERE month_key = :mKey
        AND owner_id NOT IN (:superRoot)
        AND amt_known = 0
        AND self_pv > :eps
      GROUP BY buyer_id
      ORDER BY (LENGTH(CAST(buyer_id AS CHAR)) = 10) ASC, max_pv DESC
      LIMIT 120`,
    { replacements: { mKey, superRoot: SUPER_ROOT_ID, eps: EPS } }
  ).catch(() => [[]]);

  const targets = [];
  for (const r of rows || []) {
    const bid = Number(r.buyer_id);
    if (!validUint32(bid)) continue;
    if (onCooldown(amtCooldown, bid)) continue;
    targets.push(bid);
    if (targets.length >= AMT_BATCH) break;
  }
  if (targets.length === 0) return;

  const now = new Date();
  for (const bid of targets) {
    if (Date.now() < pausedUntil) break;
    const owners = await getCandidateOwnerIds(seq, bid, activeOwnerSizes, deadSessions);
    let handled = false;
    for (const oid of owners) {
      const session = await acquireSession(oid, sessionCache, deadSessions);
      if (!session) continue;
      try {
        await sleep(550 + jitter(250));
        const info = await scraper.fetchDistributorInfo(session, bid);
        if (info && info.ok && num(info.amt) > 0) {
          const amt = round2(info.amt);
          await seq.query(
            `UPDATE rcm_downline_nodes
                SET repurchase_amt = :amt,
                    self_repurchase_amt = :amt,
                    kyc_status = COALESCE(:kyc, kyc_status),
                    name = COALESCE(:nm, name),
                    last_synced_at = :now
              WHERE buyer_id = :bid`,
            {
              replacements: {
                amt,
                kyc: info.kycStatus ? String(info.kycStatus).slice(0, 50) : null,
                nm: info.name ? String(info.name).slice(0, 100) : null,
                now,
                bid
              }
            }
          ).catch(() => {});
          await syncAmtToActiveView(seq, activeView, bid, mKey, amt, now);
          amtCooldown.delete(bid);
          stats.amtFixed += 1;
        } else if (info && info.ok) {
          // Do not lock amt_known=1 on 0; recheck in ~2h
          amtCooldown.set(bid, { until: Date.now() + 2 * 60 * 60 * 1000, fails: 3 });
        } else if (isHardUnfetchableInfoErr(bid, info)) {
          amtCooldown.set(bid, { until: Date.now() + 24 * 60 * 60 * 1000, fails: 9 });
        } else {
          markCooldown(amtCooldown, bid, false);
        }
        handled = true;
        break;
      } catch (err) {
        if ((err.message === 'PORTAL_PAUSED' || err.message === 'PORTAL_BLOCKED')) {
          pausedUntil = Date.now() + PORTAL_PAUSE_BACKOFF_MS;
          console.warn('[GAP-HUNTER] Paused (PORTAL_PAUSED during amt retry)');
          return;
        }
        if (err.message === 'SESSION_EXPIRED') {
          deadSessions.add(oid);
          sessionCache.delete(oid);
          await getSessionSvc().clearSession(oid, { skipMeta: true }).catch(() => {});
          continue;
        }
        stats.errs += 1;
        markCooldown(amtCooldown, bid, false);
        handled = true;
        break;
      }
    }
    if (!handled) markCooldown(amtCooldown, bid, false);
  }
}

async function runGapHunterTick() {
  const ctx = { engine: 'gap-hunter', priority: 'background' };
  if (!portalGovernor.canRunBackground(ctx).allowed) return;
  return portalGovernor.runWithContext(ctx, runGapHunterBody);
}

async function runGapHunterBody() {
  if (running) return;
  if (Date.now() < pausedUntil) return;

  const ist = getIstParts();
  running = true;
  const t0 = Date.now();
  const stats = { frontiers: 0, processed: 0, newChildren: 0, updChildren: 0, provZero: 0, amtBackfill: 0, amtFixed: 0, errs: 0, legDrifts: 0 };
  let triggerReconcile = false;

  try {
    const seq = getDb();
    if (!seq) return;
    const scraper = getScraper();
    const activeView = getActiveView();
    const mKey = ist.monthKey;

    // 1) Zero-portal-hit backfill for amt_known=0 already present in rcm_downline_nodes
    stats.amtBackfill = await backfillKnownAmountsZeroHits(seq, activeView, mKey);

    // 2) Scan frontier gap nodes + per-leg invariants
    const { frontiers, legDrifts } = await scanFrontiersAndLegs(seq, mKey);
    stats.frontiers = frontiers.length;
    stats.legDrifts = legDrifts.length;

    const activeOwnerSizes = await loadOwnerCoverage(seq);
    if (activeOwnerSizes.size === 0) return;

    const sessionCache = new Map();
    const deadSessions = new Set();

    const picked = [];
    for (const f of frontiers) {
      if (onCooldown(frontierCooldown, f.buyerId)) continue;
      picked.push(f);
      if (picked.length >= FRONTIER_BATCH) break;
    }

    // 3) Process highest-gap frontier nodes
    for (const f of picked) {
      if (Date.now() < pausedUntil) break;
      if (!portalGovernor.claimNode(f.buyerId, 'gap-hunter')) continue;
      try {
      const owners = await getCandidateOwnerIds(seq, f.buyerId, activeOwnerSizes, deadSessions);
      let done = false;
      for (const oid of owners) {
        const session = await acquireSession(oid, sessionCache, deadSessions);
        if (!session) continue;
        try {
          const res = await processFrontierWithSession(seq, scraper, activeView, session, f, ist, stats);
          stats.processed += 1;
          markCooldown(frontierCooldown, f.buyerId, res.progress);
          if (res.changedMembership) triggerReconcile = true;

          // FAST DRILL-DOWN: follow single active chain in the same tick (up to 60 hops)
          let chainParentId = f.buyerId;
          for (let hop = 0; hop < 60; hop++) {
            if (Date.now() < pausedUntil) break;
            const [activeKids] = await seq.query(
              `SELECT buyer_id, total_group_pv, self_pv
                 FROM rcm_downline_nodes
                WHERE parent_id = :pid
                  AND month_key = :mKey
                  AND total_group_pv > 0
                LIMIT 2`,
              { replacements: { pid: String(chainParentId), mKey } }
            ).catch(() => [[]]);

            if (!activeKids || activeKids.length !== 1) break;
            const nextKid = activeKids[0];
            const nextId = Number(nextKid.buyer_id);
            if (!nextId || nextId === chainParentId) break;
            if (Number(nextKid.self_pv || 0) > EPS && Number(nextKid.total_group_pv || 0) <= Number(nextKid.self_pv || 0)) break;
            if (onCooldown(frontierCooldown, nextId)) break;

            await sleep(350 + jitter(150));
            const nextFrontier = {
              buyerId: nextId,
              groupPv: Number(nextKid.total_group_pv || 0),
              gapPv: Number(nextKid.total_group_pv || 0),
            };
            const hopRes = await processFrontierWithSession(seq, scraper, activeView, session, nextFrontier, ist, stats);
            stats.processed += 1;
            markCooldown(frontierCooldown, nextId, hopRes.progress);
            if (hopRes.changedMembership) triggerReconcile = true;
            chainParentId = nextId;
          }

          done = true;
          break;
        } catch (err) {
          if ((err.message === 'PORTAL_PAUSED' || err.message === 'PORTAL_BLOCKED')) {
            pausedUntil = Date.now() + PORTAL_PAUSE_BACKOFF_MS;
            console.warn('[GAP-HUNTER] Paused (PORTAL_PAUSED during frontier scan)');
            done = true;
            break;
          }
          if (err.message === 'SESSION_EXPIRED') {
            deadSessions.add(oid);
            sessionCache.delete(oid);
            await getSessionSvc().clearSession(oid, { skipMeta: true }).catch(() => {});
            continue;
          }
          stats.errs += 1;
          markCooldown(frontierCooldown, f.buyerId, false);
          console.warn(`[GAP-HUNTER] frontier=${f.buyerId} owner=${oid} warn: ${err.message}`);
          done = true;
          break;
        }
      }
      if (!done) markCooldown(frontierCooldown, f.buyerId, false);
      } finally {
        portalGovernor.releaseNode(f.buyerId, 'gap-hunter');
      }
      if (Date.now() >= pausedUntil) await sleep(650 + jitter(250));
    }

    // 4) Retry missing amounts (amt_known=0) gently
    if (Date.now() >= pausedUntil) {
      await processUnknownAmounts(seq, scraper, activeView, activeOwnerSizes, sessionCache, deadSessions, mKey, stats);
    }

    if (stats.processed > 0 || stats.amtBackfill > 0 || stats.amtFixed > 0 || stats.errs > 0) {
      console.log(
        `[GAP-HUNTER] frontiers=${stats.frontiers} processed=${stats.processed} new=${stats.newChildren} upd=${stats.updChildren} provZero=${stats.provZero} amtBackfill=${stats.amtBackfill} amtFixed=${stats.amtFixed} errs=${stats.errs} legDrifts=${stats.legDrifts} ms=${Date.now() - t0}`
      );
    }
    if (legDrifts.length > 0 && (stats.processed > 0 || stats.frontiers > 0)) {
      console.log(`[LEG-AUDIT] ${legDrifts.slice(0, 10).join(' | ')}`);
    }

    if (triggerReconcile && typeof onDataChangedCb === 'function') {
      try { onDataChangedCb(); } catch {}
    }
  } catch (err) {
    console.warn('[GAP-HUNTER WARN]:', err.message);
  } finally {
    running = false;
  }
}

function initGapHunter({ onDataChanged } = {}) {
  if (timer || bootTimer) return;
  if (String(process.env.ENABLE_PV_WATCHER || 'false').toLowerCase() !== 'true') return;
  const role = String(process.env.SERVER_ROLE || 'all').toLowerCase();
  if (role === 'api') return;
  onDataChangedCb = typeof onDataChanged === 'function' ? onDataChanged : null;

  bootTimer = setTimeout(() => {
    bootTimer = null;
    runGapHunterTick().catch(() => {});
  }, BOOT_DELAY_MS);
  if (typeof bootTimer.unref === 'function') bootTimer.unref();

  timer = setInterval(() => {
    runGapHunterTick().catch(() => {});
  }, TICK_MS);
  if (typeof timer.unref === 'function') timer.unref();
  console.log(`[GAP-HUNTER] Started (tick=${TICK_MS / 1000}s, frontierBatch=${FRONTIER_BATCH}, amtBatch=${AMT_BATCH})`);
}

function stopGapHunter() {
  if (bootTimer) { clearTimeout(bootTimer); bootTimer = null; }
  if (timer) { clearInterval(timer); timer = null; }
}

module.exports = {
  initGapHunter,
  stopGapHunter,
  runGapHunterTick,
  backfillKnownAmountsZeroHits,
  scanFrontiersAndLegs
};
