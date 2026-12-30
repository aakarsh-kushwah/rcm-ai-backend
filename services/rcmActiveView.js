/* rcm-patch-v5 */
﻿'use strict';
/* rcm-patch-v3 */

/**
 * services/rcmActiveView.js  (v3.3 — patched for live rcm_ai DB)
 *
 * Stores month-scoped active buyers (self_pv > 0) with repeat-purchase progression and
 * reactivation metadata, supports mid-crawl live streaming, and keeps ONE canonical set of
 * tree counters that Overview, Leg pills and Reports all agree on.
 *
 * WHY v3 (single-row-per-buyer constraint):
 *   rcm_downline_nodes has PRIMARY KEY (buyer_id) only. When a downline leader syncs, the shared
 *   row's root_buyer_id / leg_type are overwritten with the LAST syncer's values, so those two
 *   columns are "last-writer hints", NOT tree membership. Membership is therefore derived from the
 *   parent_id edges (which every syncer writes identically) and stored per owner in
 *   rcm_tree_members (PRIMARY KEY (owner_id, buyer_id)), together with the owner-relative leg.
 *   rcm_downline_nodes is NEVER updated by this module.
 *
 * CANONICAL BUCKET RULE (current month, members of owner, owner row excluded):
 *   ACTIVE     : nodes.self_pv > 0
 *   TERMINATED : self_pv <= 0 (or NULL) AND status = 0
 *   INACTIVE   : self_pv <= 0 (or NULL) AND status is not 0 (NULL = not terminated)
 *   => Active + Inactive + Terminated = Total members, by construction.
 *
 * RECONCILE (reconcileOwner): idempotent, read-from-DB only (no portal calls), guarded:
 *   1. rebuild owner membership from parent_id edges (diff-only writes)
 *   2. heal rcm_active_view for the current month (insert missing, fix PV/leg/depth, delete rows
 *      whose node is not an active member) - owner's own self row is never touched
 *   3. refresh rcm_sync_state counters and invalidate report caches
 *   Guards: >= RCM_RECONCILE_MIN_INTERVAL_MS (default 10 min) per owner unless force, global
 *   single-flight + one-at-a-time queue, mass-delete guard, dryRun mode.
 *
 * EXPORTS (v1 names unchanged): ensureTables, invalidateCountCache, upsertActiveViewBatch,
 *   removeFromActiveView, replaceOwnerView, saveSyncState, getSummary, getBuckets, BUCKETS
 * NEW: reconcileOwner, getReconcileStatus, computeTreeCountsCached, invalidateReportCaches
 */

const models = require('../models');
const { sequelize } = models;

let dbx = null;
try {
  dbx = require('../config/db');
} catch {}

let socketService = null;
try {
  socketService = require('./socketService');
} catch {}

let alertService = null;
try {
  alertService = require('./rcmAlertService');
} catch {}

const BATCH = 400;
const MEMBER_BATCH = 1000;
const COUNT_CACHE_TTL_MS = 30 * 1000;
const countCache = new Map();

const RECONCILE_MIN_INTERVAL_MS = Math.max(0, Number(process.env.RCM_RECONCILE_MIN_INTERVAL_MS) || 10 * 60 * 1000);
const AUTO_RECONCILE = String(process.env.ACTIVE_VIEW_AUTO_RECONCILE || 'true').toLowerCase() !== 'false';
const MAX_EDGE_ROWS = Math.max(1000, Number(process.env.RCM_REBUILD_MAX_EDGES) || 1500000);
const DELETE_GUARD_RATIO = 0.3;
const DELETE_GUARD_MIN = 50;
const RECENT_WRITE_GRACE_MS = 120 * 1000;

const DDL_VIEW = `
CREATE TABLE IF NOT EXISTS rcm_active_view (
  owner_id          BIGINT NOT NULL,
  month_key         CHAR(6) NOT NULL,
  buyer_id          BIGINT NOT NULL,
  parent_id         BIGINT NULL,
  leg               CHAR(8) NULL,
  depth             SMALLINT NOT NULL DEFAULT 0,
  name              VARCHAR(255) NULL,
  self_pv           DECIMAL(14,2) NOT NULL DEFAULT 0,
  amt               DECIMAL(14,2) NOT NULL DEFAULT 0,
  amt_known         TINYINT NOT NULL DEFAULT 0,
  member_state      VARCHAR(16) NOT NULL DEFAULT 'A',
  purchase_count    INT NOT NULL DEFAULT 1,
  prev_pv           DECIMAL(14,2) NOT NULL DEFAULT 0,
  last_added_pv     DECIMAL(14,2) NOT NULL DEFAULT 0,
  first_purchase_at DATETIME(3) NULL,
  last_purchase_at  DATETIME(3) NULL,
  reactivated       TINYINT NOT NULL DEFAULT 0,
  run_seq           BIGINT NOT NULL DEFAULT 0,
  updated_at        DATETIME(3) NOT NULL,
  PRIMARY KEY (owner_id, month_key, buyer_id),
  KEY idx_leg_pv (owner_id, month_key, leg, self_pv),
  KEY idx_owner_month_react (owner_id, month_key, reactivated, self_pv)
)`;

const DDL_STATE = `
CREATE TABLE IF NOT EXISTS rcm_sync_state (
  owner_id           BIGINT NOT NULL,
  month_key          CHAR(6) NOT NULL,
  state              VARCHAR(20) NOT NULL,
  macro_pv           DECIMAL(14,2) NOT NULL DEFAULT 0,
  processed_pv       DECIMAL(14,2) NOT NULL DEFAULT 0,
  residual_pv        DECIMAL(14,2) NOT NULL DEFAULT 0,
  verified_amt       DECIMAL(16,2) NOT NULL DEFAULT 0,
  est_low            DECIMAL(16,2) NULL,
  est_high           DECIMAL(16,2) NULL,
  total_members      INT NOT NULL DEFAULT 0,
  terminated_members INT NOT NULL DEFAULT 0,
  inactive_members   INT NOT NULL DEFAULT 0,
  buyers             INT NOT NULL DEFAULT 0,
  live_nodes         INT NOT NULL DEFAULT 0,
  coverage_pct       DECIMAL(5,1) NOT NULL DEFAULT 0,
  anomalies          INT NOT NULL DEFAULT 0,
  pv_mismatch        INT NOT NULL DEFAULT 0,
  verified_at        DATETIME(3) NULL,
  updated_at         DATETIME(3) NOT NULL,
  PRIMARY KEY (owner_id, month_key)
)`;

// Per-owner tree membership (owner-relative leg + depth). PK is (owner_id, buyer_id), so nested
// owners (upline + downline leaders) each keep their own correct view of the same shared node.
const DDL_MEMBERS = `
CREATE TABLE IF NOT EXISTS rcm_tree_members (
  owner_id   BIGINT NOT NULL,
  buyer_id   BIGINT NOT NULL,
  leg        CHAR(8) NULL,
  depth      SMALLINT NOT NULL DEFAULT 0,
  run_seq    BIGINT NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (owner_id, buyer_id),
  KEY idx_tm_owner_leg (owner_id, leg, buyer_id)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

const DDL_TREE_META = `
CREATE TABLE IF NOT EXISTS rcm_tree_meta (
  owner_id      BIGINT NOT NULL,
  member_count  INT NOT NULL DEFAULT 0,
  leg_source    VARCHAR(12) NULL,
  leg_heads     VARCHAR(255) NULL,
  membership_at DATETIME(3) NULL,
  reconciled_at DATETIME(3) NULL,
  reconciled_ms BIGINT NULL,
  view_month    CHAR(6) NULL,
  view_inserted INT NOT NULL DEFAULT 0,
  view_updated  INT NOT NULL DEFAULT 0,
  view_deleted  INT NOT NULL DEFAULT 0,
  updated_at    DATETIME(3) NOT NULL,
  PRIMARY KEY (owner_id)
) DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

let lastSeq = 0;
const nextSeq = () => {
  lastSeq = Math.max(Date.now(), lastSeq + 1);
  return lastSeq;
};

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const round2 = (v) => Math.round(num(v) * 100) / 100;
const select = (sql, replacements = {}) =>
  sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT });

const getIstMonthKey = () => {
  if (alertService && typeof alertService.getCurrentMonthKey === 'function') {
    return alertService.getCurrentMonthKey();
  }
  const ist = new Date(Date.now() + 19800000);
  return String(ist.getUTCFullYear()) + String(ist.getUTCMonth() + 1).padStart(2, '0');
};

const normalizeMonthKey = (monthKey) => {
  const clean = String(monthKey || '').replace(/\D/g, '').slice(0, 6);
  return clean.length === 6 ? clean : getIstMonthKey();
};

const normalizeLegCode = (rawLeg) => {
  if (rawLeg === null || rawLeg === undefined) return null;
  const cleaned = String(rawLeg)
    .trim()
    .replace(/^leg\s*/i, '')
    .toUpperCase()
    .slice(0, 8);
  return cleaned || null;
};

const toValidDateOrNull = (val) => {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d;
};

async function getColumnsMap(tableName) {
  const rows = await select(
    `SELECT COLUMN_NAME AS col, CHARACTER_MAXIMUM_LENGTH AS maxLen
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :tableName`,
    { tableName }
  ).catch(() => []);
  const map = new Map();
  for (const r of rows || []) {
    map.set(String(r.col).toLowerCase(), Number(r.maxLen || 0));
  }
  return map;
}

async function addMissingCol(tableName, colsMap, colName, ddl) {
  if (colsMap.has(colName.toLowerCase())) return;
  await sequelize.query(`ALTER TABLE ${tableName} ADD COLUMN ${ddl}`).catch(() => {});
}

let ensurePromise = null;
function ensureTables() {
  if (!sequelize) return Promise.reject(new Error('sequelize instance not available from ../models'));
  if (!ensurePromise) {
    ensurePromise = (async () => {
      await sequelize.query(DDL_VIEW);
      await sequelize.query(DDL_STATE);
      await sequelize.query(DDL_MEMBERS);
      await sequelize.query(DDL_TREE_META);

      const viewCols = await getColumnsMap('rcm_active_view');
      const legLen = viewCols.get('leg');
      if (legLen && legLen > 0 && legLen < 8) {
        await sequelize.query('ALTER TABLE rcm_active_view MODIFY COLUMN leg CHAR(8) NULL').catch(() => {});
      }
      await addMissingCol('rcm_active_view', viewCols, 'member_state', "member_state VARCHAR(16) NOT NULL DEFAULT 'A'");
      await addMissingCol('rcm_active_view', viewCols, 'purchase_count', 'purchase_count INT NOT NULL DEFAULT 1');
      await addMissingCol('rcm_active_view', viewCols, 'prev_pv', 'prev_pv DECIMAL(14,2) NOT NULL DEFAULT 0');
      await addMissingCol('rcm_active_view', viewCols, 'last_added_pv', 'last_added_pv DECIMAL(14,2) NOT NULL DEFAULT 0');
      await addMissingCol('rcm_active_view', viewCols, 'first_purchase_at', 'first_purchase_at DATETIME(3) NULL');
      await addMissingCol('rcm_active_view', viewCols, 'last_purchase_at', 'last_purchase_at DATETIME(3) NULL');
      await addMissingCol('rcm_active_view', viewCols, 'reactivated', 'reactivated TINYINT NOT NULL DEFAULT 0');

      const metaCols = await getColumnsMap('rcm_tree_meta');
      await addMissingCol('rcm_tree_meta', metaCols, 'reconciled_ms', 'reconciled_ms BIGINT NULL');

      const stateCols = await getColumnsMap('rcm_sync_state');
      await addMissingCol('rcm_sync_state', stateCols, 'total_members', 'total_members INT NOT NULL DEFAULT 0');
      await addMissingCol('rcm_sync_state', stateCols, 'terminated_members', 'terminated_members INT NOT NULL DEFAULT 0');
      await addMissingCol('rcm_sync_state', stateCols, 'inactive_members', 'inactive_members INT NOT NULL DEFAULT 0');

      if (alertService && typeof alertService.ensureLifelineUpgradeSchema === 'function') {
        await alertService.ensureLifelineUpgradeSchema().catch(() => {});
      }
    })().catch((err) => {
      ensurePromise = null;
      throw err;
    });
  }
  return ensurePromise;
}

if (sequelize) {
  setImmediate(() => {
    ensureTables().catch(() => {});
  });
}

// ---------------------------------------------------------------------------
// Cache invalidation
// ---------------------------------------------------------------------------
/** Accepts either a plain owner id (drops every month) or the exact "owner:monthKey" key. */
function invalidateCountCache(ownerOrKey) {
  if (ownerOrKey === undefined || ownerOrKey === null) {
    countCache.clear();
    return;
  }
  const k = String(ownerOrKey);
  if (k.includes(':')) {
    countCache.delete(k);
    return;
  }
  for (const key of [...countCache.keys()]) {
    if (key.startsWith(`${k}:`)) countCache.delete(key);
  }
}

const lastReportInvalidateAt = new Map();
/** Drops the report-controller coalesce caches of one owner (throttled to once / 2s unless forced). */
function invalidateReportCaches(ownerId, { force = false } = {}) {
  if (!dbx || typeof dbx.invalidateCoalesce !== 'function') return;
  const key = String(ownerId);
  const now = Date.now();
  if (!force && now - (lastReportInvalidateAt.get(key) || 0) < 2000) return;
  lastReportInvalidateAt.set(key, now);
  if (lastReportInvalidateAt.size > 5000) lastReportInvalidateAt.clear();
  for (const prefix of [`scope:v3:${key}`, `cnt:v3:${key}:`, `ap:v3:${key}:`, `cnt:v2:${key}:`, `ap:v2:${key}:`, `aq|${key}|`, `mem:v1:${key}`]) {
    dbx.invalidateCoalesce(prefix);
  }
}

// ---------------------------------------------------------------------------
// Canonical counts (SQL, membership based). Same predicate as the report controller.
// ---------------------------------------------------------------------------
async function computeTreeCountsCached(owner, monthKey = null) {
  const mKey = normalizeMonthKey(monthKey);
  const key = `${owner}:${mKey}`;
  const hit = countCache.get(key);
  if (hit && Date.now() - hit.at < COUNT_CACHE_TTL_MS) {
    return hit.value;
  }

  let result = null;
  try {
    const isCurrent = mKey === getIstMonthKey();
    const rows = isCurrent
      ? await select(
          `SELECT COUNT(*) AS total_count,
                  SUM(CASE WHEN n.self_pv > 0 THEN 1 ELSE 0 END) AS active_count,
                  SUM(CASE WHEN (n.self_pv IS NULL OR n.self_pv <= 0) AND n.status = 0 THEN 1 ELSE 0 END) AS term_count,
                  SUM(CASE WHEN (n.self_pv IS NULL OR n.self_pv <= 0) AND (n.status IS NULL OR n.status <> 0) THEN 1 ELSE 0 END) AS inact_count
             FROM rcm_tree_members m
             INNER JOIN rcm_downline_nodes n ON n.buyer_id = m.buyer_id
            WHERE m.owner_id = :owner`,
          { owner }
        )
      : await select(
          `SELECT COUNT(*) AS total_count,
                  SUM(CASE WHEN av.buyer_id IS NOT NULL THEN 1 ELSE 0 END) AS active_count,
                  SUM(CASE WHEN av.buyer_id IS NULL AND n.status = 0 THEN 1 ELSE 0 END) AS term_count,
                  SUM(CASE WHEN av.buyer_id IS NULL AND (n.status IS NULL OR n.status <> 0) THEN 1 ELSE 0 END) AS inact_count
             FROM rcm_tree_members m
             INNER JOIN rcm_downline_nodes n ON n.buyer_id = m.buyer_id
             LEFT JOIN rcm_active_view av
               ON av.owner_id = m.owner_id AND av.month_key = :mKey AND av.buyer_id = m.buyer_id
            WHERE m.owner_id = :owner`,
          { owner, mKey }
        );
    const r = rows && rows[0] ? rows[0] : null;
    const total = r ? num(r.total_count) : 0;
    if (total > 0) {
      result = {
        totalCount: total,
        activeCount: num(r.active_count),
        termCount: num(r.term_count),
        inactCount: num(r.inact_count),
        source: 'membership'
      };
    }
  } catch {
    /* membership table not built yet */
  }

  if (countCache.size > 150) {
    countCache.clear();
  }
  countCache.set(key, { at: Date.now(), value: result });
  return result;
}

// ---------------------------------------------------------------------------
// View writes
// ---------------------------------------------------------------------------
async function upsertRowsInternal({ owner, mKey, rows, seq, stamp }) {
  const validRows = (Array.isArray(rows) ? rows : []).filter(
    (r) => num(r?.buyer_id) > 0 && round2(r?.self_pv) > 0
  );
  if (validRows.length === 0) return [];

  const normalizedOut = [];

  for (let i = 0; i < validRows.length; i += BATCH) {
    const slice = validRows.slice(i, i + BATCH);
    const part = slice.map((r) => {
      const buyerId = Number(r.buyer_id);
      const rawPid =
        r.parent_id === null || r.parent_id === undefined || r.parent_id === ''
          ? NaN
          : Number(r.parent_id);
      const parentId = Number.isFinite(rawPid) && rawPid > 0 ? rawPid : null;
      const leg = normalizeLegCode(r.leg);
      const depth = Number(r.depth) || 0;
      const name = r.name ? String(r.name).slice(0, 255) : null;
      const selfPv = round2(r.self_pv);
      const amt = round2(r.amt);
      const amtKnown = r.amt_known ? 1 : 0;
      const memberState = 'A';
      const purchaseCount = Math.max(1, Number(r.purchase_count || 1));
      const prevPv = round2(r.prev_pv || 0);
      const lastAddedPv = round2(r.last_added_pv ?? r.added_pv ?? 0);
      const firstPurchaseAt = toValidDateOrNull(r.first_purchase_at) || stamp;
      const lastPurchaseAt = toValidDateOrNull(r.last_purchase_at) || stamp;
      const reactivated = r.reactivated ? 1 : 0;

      normalizedOut.push({
        buyer_id: buyerId,
        parent_id: parentId,
        leg,
        depth,
        name,
        self_pv: selfPv,
        amt,
        amt_known: Boolean(amtKnown),
        member_state: memberState,
        purchase_count: purchaseCount,
        prev_pv: prevPv,
        last_added_pv: lastAddedPv,
        reactivated: Boolean(reactivated)
      });

      return [
        owner,
        mKey,
        buyerId,
        parentId,
        leg,
        depth,
        name,
        selfPv,
        amt,
        amtKnown,
        memberState,
        purchaseCount,
        prevPv,
        lastAddedPv,
        firstPurchaseAt,
        lastPurchaseAt,
        reactivated,
        seq,
        stamp
      ];
    });

    await sequelize.query(
      `INSERT INTO rcm_active_view
         (owner_id, month_key, buyer_id, parent_id, leg, depth, name, self_pv, amt, amt_known,
          member_state, purchase_count, prev_pv, last_added_pv, first_purchase_at, last_purchase_at,
          reactivated, run_seq, updated_at)
       VALUES :rows
       ON DUPLICATE KEY UPDATE
         parent_id = COALESCE(VALUES(parent_id), parent_id),
         leg = IF(buyer_id = owner_id, 'SELF', COALESCE(VALUES(leg), leg)),
         depth = IF(VALUES(depth) > 0, VALUES(depth), depth),
         name = IF(
           VALUES(name) IS NOT NULL AND VALUES(name) <> '' AND VALUES(name) NOT LIKE 'Associate #%',
           VALUES(name),
           COALESCE(NULLIF(name, ''), VALUES(name))
         ),
         prev_pv = IF(VALUES(self_pv) > self_pv + 0.05, self_pv, prev_pv),
         last_added_pv = IF(VALUES(self_pv) > self_pv + 0.05, ROUND(VALUES(self_pv) - self_pv, 2), GREATEST(last_added_pv, VALUES(last_added_pv))),
         purchase_count = IF(VALUES(self_pv) > self_pv + 0.05, GREATEST(purchase_count + 1, VALUES(purchase_count)), GREATEST(purchase_count, VALUES(purchase_count))),
         self_pv = VALUES(self_pv),
         amt = IF(VALUES(amt_known) = 1, VALUES(amt), amt),
         amt_known = GREATEST(amt_known, VALUES(amt_known)),
         member_state = 'A',
         first_purchase_at = COALESCE(first_purchase_at, VALUES(first_purchase_at)),
         last_purchase_at = IF(VALUES(self_pv) > self_pv + 0.05, VALUES(last_purchase_at), COALESCE(last_purchase_at, VALUES(last_purchase_at))),
         reactivated = GREATEST(reactivated, VALUES(reactivated)),
         run_seq = VALUES(run_seq),
         updated_at = VALUES(updated_at)`,
      { replacements: { rows: part } }
    );
  }

  return normalizedOut;
}

async function upsertActiveViewBatch({ ownerId, monthKey, rows, emitSocket = true }) {
  await ensureTables();
  const stamp = new Date();
  const seq = nextSeq();
  const owner = Number(ownerId);
  const mKey = normalizeMonthKey(monthKey);

  const upserted = await upsertRowsInternal({ owner, mKey, rows, seq, stamp });
  if (upserted.length > 0) {
    invalidateCountCache(`${owner}:${mKey}`);
    invalidateReportCaches(owner);
    if (emitSocket && socketService && typeof socketService.emitToBuyer === 'function') {
      socketService.emitToBuyer(owner, 'lifelines:active-upsert', {
        ownerId: owner,
        monthKey: mKey,
        count: upserted.length,
        rows: upserted,
        updatedAt: stamp.toISOString()
      });
    }
  }
  return upserted.length;
}

async function removeFromActiveView({ ownerId, monthKey, buyerIds }) {
  await ensureTables();
  const owner = Number(ownerId);
  const mKey = normalizeMonthKey(monthKey);
  const ids = (Array.isArray(buyerIds) ? buyerIds : [])
    .map((id) => Number(id))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (ids.length === 0) return 0;

  for (let i = 0; i < ids.length; i += BATCH) {
    const slice = ids.slice(i, i + BATCH);
    await sequelize.query(
      'DELETE FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mKey AND buyer_id IN (:ids)',
      { replacements: { owner, mKey, ids: slice } }
    );
  }
  invalidateCountCache(`${owner}:${mKey}`);
  invalidateReportCaches(owner);
  return ids.length;
}

/**
 * Upserts rows; with deleteStale it also drops rows this run did not touch - BUT never on a
 * partial run (incoming rows < 70% of what is stored): reconcileOwner() is the safe healer then.
 */
async function replaceOwnerView({ ownerId, monthKey, rows, deleteStale }) {
  await ensureTables();
  const stamp = new Date();
  const seq = nextSeq();
  const owner = Number(ownerId);
  const mKey = normalizeMonthKey(monthKey);

  const incoming = (Array.isArray(rows) ? rows : []).filter((r) => num(r?.buyer_id) > 0 && round2(r?.self_pv) > 0).length;
  await upsertRowsInternal({ owner, mKey, rows, seq, stamp });

  if (deleteStale) {
    const cntRows = await select(
      'SELECT COUNT(*) AS cnt FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mKey',
      { owner, mKey }
    ).catch(() => []);
    const stored = cntRows && cntRows[0] ? num(cntRows[0].cnt) : 0;
    const maxSafeDrop = Math.max(3, Math.floor(stored * 0.03));
    const touchedPartial = stored > 0 && incoming < (stored - maxSafeDrop);
    if (touchedPartial) {
      console.warn(
        `[rcmActiveView] deleteStale skipped for ${owner}:${mKey} (partial run: ${incoming} incoming vs ${stored} stored). reconcileOwner() will heal.`
      );
    } else {
      await sequelize.query(
        'DELETE FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mKey AND run_seq < :seq',
        { replacements: { owner, mKey, seq } }
      );
    }
  }
  invalidateCountCache(`${owner}:${mKey}`);
  invalidateReportCaches(owner, { force: true });
}

// ---------------------------------------------------------------------------
// Membership + reconcile
// ---------------------------------------------------------------------------
/**
 * Owner-relative leg assignment for direct children (safe for live DB collisions):
 *   1. Trust leg_type written by THIS owner (no uniqueness check: 40739425 has A, A, B).
 *   2. Fill missing direct kids from this owner's existing rcm_active_view rows.
 *   3. Fallback when nothing is owner-owned or in active_view: trust only unique single-letter legs.
 *   4. For a 2-kid owner with one leg known (A or B), infer the sibling.
 *   Unresolved kids stay null (-> OTHER bucket) instead of fake C/D/E or buyer_id flips.
 */
function assignOwnerLegs(directIds, legRaw, legRoot, ownerNum, viewHints = new Map(), branchHints = new Map(), metaHints = new Map()) {
  const ids = [...new Set(directIds)];
  const byId = new Map();
  if (ids.length === 0) return { byId, source: 'none' };

  const rawOwnerLegs = new Map();
  for (const id of ids) {
    if (Number(legRoot.get(id)) === ownerNum) {
      const l = normalizeLegCode(legRaw.get(id));
      if (l && /^[A-Z0-9]{1,8}$/.test(l)) rawOwnerLegs.set(id, l);
    }
  }
  const ownerCollapsed =
    ids.length >= 2 &&
    rawOwnerLegs.size === ids.length &&
    new Set(rawOwnerLegs.values()).size === 1;

  let ownerHits = 0;
  if (!ownerCollapsed) {
    for (const [id, l] of rawOwnerLegs) {
      byId.set(id, l);
      ownerHits += 1;
    }
  }

  let metaHits = 0;
  for (const id of ids) {
    if (byId.has(id)) continue;
    const ml = normalizeLegCode(metaHints.get(id));
    if (ml && /^[A-Z0-9]{1,8}$/.test(ml)) {
      byId.set(id, ml);
      metaHits += 1;
    }
  }

  let viewHits = 0;
  for (const id of ids) {
    if (byId.has(id)) continue;
    const vl = normalizeLegCode(viewHints.get(id));
    if (vl && /^[A-Z0-9]{1,8}$/.test(vl)) {
      byId.set(id, vl);
      viewHits += 1;
    }
  }

  let branchHits = 0;
  for (const id of ids) {
    if (byId.has(id)) continue;
    const bl = normalizeLegCode(branchHints.get(id));
    if (bl && /^[A-Z0-9]{1,8}$/.test(bl)) {
      byId.set(id, bl);
      branchHits += 1;
    }
  }

  if (byId.size === 0) {
    const stored = ids.map((id) => ({ id, letter: normalizeLegCode(legRaw.get(id)) }));
    const allUnique =
      stored.every((s) => s.letter && /^[A-Z]$/.test(s.letter)) &&
      new Set(stored.map((s) => s.letter)).size === ids.length;
    if (allUnique) {
      stored.forEach((s) => byId.set(s.id, s.letter));
      return { byId, source: 'stored-uniq' };
    }
  }

  if (ids.length === 2 && byId.size === 1) {
    const knownId = [...byId.keys()][0];
    const knownLeg = byId.get(knownId);
    const otherId = ids.find((id) => id !== knownId);
    if (knownLeg === 'A' || knownLeg === 'B') {
      byId.set(otherId, knownLeg === 'A' ? 'B' : 'A');
      return {
        byId,
        source: metaHits > 0 ? 'meta+pair' : (ownerHits > 0 ? 'owner+pair' : (viewHits > 0 ? 'view+pair' : 'branch+pair'))
      };
    }
  }

  if (byId.size === 0 && ownerCollapsed) {
    for (const [id, l] of rawOwnerLegs) {
      byId.set(id, l);
      ownerHits += 1;
    }
  }

  let source = 'unresolved';
  if (byId.size === ids.length) {
    if (metaHits > 0) source = ownerHits > 0 ? 'owner+meta' : 'meta-heads';
    else if (branchHits > 0) source = ownerHits > 0 ? 'owner+br' : 'branch';
    else if (viewHits > 0) source = ownerHits > 0 ? 'owner+view' : 'view';
    else source = 'owner-stored';
  } else if (byId.size > 0) {
    if (metaHits > 0) source = 'part-meta';
    else if (branchHits > 0) source = 'part-branch';
    else if (viewHits > 0) source = 'part-view';
    else source = 'part-owner';
  }
  return { byId, source };
}

function buildMembershipFromEdges(ownerNum, edges, viewHints = new Map(), ownerViewLegs = [], metaHints = new Map()) {
  const ownerStr = String(ownerNum);
  const children = new Map();
  const legRaw = new Map();
  const legRoot = new Map();

  for (const e of edges) {
    const p = String(e.parent_id === null || e.parent_id === undefined ? '' : e.parent_id).trim();
    if (!p || p === '0' || p.toLowerCase() === 'null') continue;
    const id = Number(e.buyer_id);
    if (!(id > 0)) continue;
    let arr = children.get(p);
    if (!arr) {
      arr = [];
      children.set(p, arr);
    }
    arr.push(id);
    if (p === ownerStr) {
      legRaw.set(id, e.leg_type);
      legRoot.set(id, e.root_buyer_id);
    }
  }

  const direct = (children.get(ownerStr) || []).filter((id) => id !== ownerNum);

  const branchHints = new Map();
  if (ownerViewLegs.length > 0) {
    const legsByBuyer = new Map();
    for (const r of ownerViewLegs) {
      const bid = Number(r.buyer_id);
      const l = normalizeLegCode(r.leg);
      if (!(bid > 0) || !l || !/^[A-Z0-9]{1,8}$/.test(l)) continue;
      let list = legsByBuyer.get(bid);
      if (!list) {
        list = [];
        legsByBuyer.set(bid, list);
      }
      list.push({ m: String(r.month_key || ''), l });
    }
    const directOwnerLegs = direct
      .filter((id) => Number(legRoot.get(id)) === ownerNum)
      .map((id) => normalizeLegCode(legRaw.get(id)))
      .filter((l) => l && /^[A-Z0-9]{1,8}$/.test(l));
    const ownerCollapsed =
      direct.length >= 2 &&
      directOwnerLegs.length === direct.length &&
      new Set(directOwnerLegs).size === 1;
    for (const head of direct) {
      if (!ownerCollapsed && Number(legRoot.get(head)) === ownerNum && normalizeLegCode(legRaw.get(head))) continue;
      if (viewHints.has(head)) continue;
      const seen = new Set([head]);
      const queue = [head];
      const byMonth = new Map();
      for (let qi = 0; qi < queue.length; qi += 1) {
        const cur = queue[qi];
        const entries = legsByBuyer.get(cur);
        if (entries) {
          for (const e of entries) {
            let counts = byMonth.get(e.m);
            if (!counts) {
              counts = new Map();
              byMonth.set(e.m, counts);
            }
            counts.set(e.l, (counts.get(e.l) || 0) + 1);
          }
        }
        const kids = children.get(String(cur));
        if (!kids) continue;
        for (const k of kids) {
          if (k !== ownerNum && !seen.has(k)) {
            seen.add(k);
            queue.push(k);
          }
        }
      }
      if (byMonth.size > 0) {
        const latestMonth = [...byMonth.keys()].sort().pop();
        const counts = byMonth.get(latestMonth);
        if (counts && counts.size === 1) {
          branchHints.set(head, [...counts.keys()][0]);
        } else if (counts && counts.size > 1) {
          let total = 0;
          let topLeg = null;
          let topCount = 0;
          for (const [leg, c] of counts) {
            total += c;
            if (c > topCount) {
              topCount = c;
              topLeg = leg;
            }
          }
          if (topLeg && total >= 5 && topCount / total >= 0.85) {
            branchHints.set(head, topLeg);
          }
        }
      }
    }
  }

  const legInfo = assignOwnerLegs(direct, legRaw, legRoot, ownerNum, viewHints, branchHints, metaHints);

  const members = new Map(); // buyer_id -> { leg, depth }
  let frontier = [];
  for (const id of direct) {
    if (members.has(id)) continue;
    members.set(id, { leg: legInfo.byId.get(id) || null, depth: 1 });
    frontier.push(id);
  }
  let depth = 1;
  while (frontier.length > 0) {
    depth += 1;
    const next = [];
    for (const pid of frontier) {
      const kids = children.get(String(pid));
      if (!kids) continue;
      const leg = members.get(pid).leg;
      for (const kid of kids) {
        if (kid === ownerNum || members.has(kid)) continue;
        members.set(kid, { leg, depth });
        next.push(kid);
      }
    }
    frontier = next;
  }
  return { members, legInfo, directIds: direct, maxDepth: depth - 1 };
}

async function loadOwnerEdges(ownerNum) {
  const owner = Number(ownerNum);
  const ownerStr = String(owner);
  const maxDepth = Math.max(2500, Number(process.env.RCM_CTE_MAX_DEPTH) || 25000);
  const maxIter = Math.max(maxDepth * 4, Number(process.env.RCM_CTE_MAX_ITER) || 100000);

  return sequelize.transaction(async (transaction) => {
    await sequelize
      .query(`SET SESSION max_recursive_iterations = ${Math.floor(maxIter)}`, { transaction })
      .catch(() => {});
    const [rows] = await sequelize.query(
      `WITH RECURSIVE tree AS (
         SELECT buyer_id, parent_id, leg_type, root_buyer_id, 1 AS depth
           FROM rcm_downline_nodes
          WHERE parent_id = :ownerStr AND buyer_id <> :owner
         UNION ALL
         SELECT n.buyer_id, n.parent_id, n.leg_type, n.root_buyer_id, t.depth + 1
           FROM rcm_downline_nodes n
           INNER JOIN tree t ON n.parent_id = CAST(t.buyer_id AS CHAR)
          WHERE t.depth < :maxDepth AND n.buyer_id <> :owner
       ) CYCLE buyer_id RESTRICT
       SELECT buyer_id, parent_id, leg_type, root_buyer_id
         FROM tree
        LIMIT ${MAX_EDGE_ROWS + 1}`,
      {
        replacements: { owner, ownerStr, maxDepth },
        transaction
      }
    );
    if (rows.length > MAX_EDGE_ROWS) {
      throw new Error(`OWNER_TREE_TOO_LARGE (> ${MAX_EDGE_ROWS} nodes for owner ${owner}).`);
    }
    return rows;
  });
}

const bump = (obj, key) => {
  if (!obj[key]) obj[key] = { total: 0, active: 0, inactive: 0, terminated: 0, activePv: 0 };
  return obj[key];
};

let reconcileChain = Promise.resolve();
const reconcileFlights = new Map();

async function reconcileOwnerInternal({ owner, mKey, force, dryRun, minIntervalMs, reason }) {
  const t0 = Date.now();
  await ensureTables();
  const currentKey = getIstMonthKey();
  const isCurrent = mKey === currentKey;

  // ---- guard (persisted, survives restarts) -------------------------------------------------
  if (!force && !dryRun) {
    const metaRows = await select(
      'SELECT reconciled_ms, view_month FROM rcm_tree_meta WHERE owner_id = :owner',
      { owner }
    ).catch(() => []);
    const meta = metaRows[0];
    if (meta && meta.reconciled_ms && String(meta.view_month || '') === mKey) {
      const age = Date.now() - Number(meta.reconciled_ms);
      if (Number.isFinite(age) && age >= 0 && age < minIntervalMs) {
        return { ok: true, skipped: true, reason: 'interval', owner, monthKey: mKey, nextAllowedInMs: minIntervalMs - age };
      }
    }
  }

  // ---- 1. membership from parent_id edges (owner-scoped CTE, 20L-safe) -----------------------
  const edges = await loadOwnerEdges(owner);
  const ownerStr = String(owner);
  const directCandidates = [
    ...new Set(
      edges
        .filter((e) => String(e.parent_id === null || e.parent_id === undefined ? '' : e.parent_id).trim() === ownerStr)
        .map((e) => Number(e.buyer_id))
        .filter((id) => id > 0 && id !== owner)
    )
  ];
  const ownerViewLegs = directCandidates.length > 0
    ? await select(
        `SELECT buyer_id, leg, month_key FROM rcm_active_view
          WHERE owner_id = :owner AND leg IS NOT NULL AND leg <> ''
          ORDER BY month_key DESC`,
        { owner }
      ).catch(() => [])
    : [];
  const viewHints = new Map();
  const directSet = new Set(directCandidates);
  for (const r of ownerViewLegs) {
    const bid = Number(r.buyer_id);
    if (bid > 0 && directSet.has(bid) && !viewHints.has(bid)) viewHints.set(bid, r.leg);
  }
  let prevHeads = {};
  const metaHints = new Map();
  try {
    const prevMeta = await select('SELECT leg_heads FROM rcm_tree_meta WHERE owner_id = :owner LIMIT 1', { owner });
    const rawPrev = prevMeta[0] && prevMeta[0].leg_heads;
    if (rawPrev) {
      const parsed = typeof rawPrev === 'string' ? JSON.parse(rawPrev) : rawPrev;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        prevHeads = parsed;
        for (const [legKey, headId] of Object.entries(parsed)) {
          const l = normalizeLegCode(legKey);
          const hid = Number(headId);
          if (l && hid > 0) metaHints.set(hid, l);
        }
      }
    }
  } catch {}
  const built = buildMembershipFromEdges(owner, edges, viewHints, ownerViewLegs, metaHints);
  const newMembers = built.members;

  const existingRows = await select(
    'SELECT buyer_id, leg, depth FROM rcm_tree_members WHERE owner_id = :owner',
    { owner }
  );
  const existingMembers = new Map(existingRows.map((r) => [Number(r.buyer_id), { leg: normalizeLegCode(r.leg), depth: Number(r.depth) || 0 }]));

  const mInsert = [];
  const mUpdate = [];
  for (const [id, info] of newMembers) {
    const ex = existingMembers.get(id);
    if (!ex) mInsert.push(id);
    else if (ex.leg !== (info.leg || null) || ex.depth !== info.depth) mUpdate.push(id);
  }
  let mDelete = [];
  for (const id of existingMembers.keys()) {
    if (!newMembers.has(id)) mDelete.push(id);
  }
  let memberDeleteGuard = false;
  if (
    !force &&
    mDelete.length > 0 &&
    (newMembers.size === 0 || (mDelete.length > DELETE_GUARD_MIN && mDelete.length > existingMembers.size * DELETE_GUARD_RATIO))
  ) {
    memberDeleteGuard = true;
    mDelete = [];
  }

  // ---- node facts (owner-scoped PK chunks; zero global scan + month rollover guard) ----------
  const nodeCols = await getColumnsMap('rcm_downline_nodes');
  const hasName = nodeCols.has('name');
  const hasAmt = nodeCols.has('self_repurchase_amt');
  const hasMonthKey = nodeCols.has('month_key');
  const activeMap = new Map();
  const termSet = new Set();
  const memberIds = [...newMembers.keys()];
  const NODE_CHUNK = 4000;
  for (let i = 0; i < memberIds.length; i += NODE_CHUNK) {
    const chunk = memberIds.slice(i, i + NODE_CHUNK);
    const activePart = await select(
      `SELECT buyer_id, parent_id, self_pv, status
              ${hasName ? ', name' : ''} ${hasAmt ? ', self_repurchase_amt' : ''}
         FROM rcm_downline_nodes
        WHERE buyer_id IN (:chunk)
          ${hasMonthKey ? 'AND month_key = :mKey' : ''}
          AND self_pv > 0`,
      { chunk, mKey }
    );
    for (const r of activePart) activeMap.set(Number(r.buyer_id), r);

    const termPart = await select(
      `SELECT buyer_id
         FROM rcm_downline_nodes
        WHERE buyer_id IN (:chunk)
          AND status = 0`,
      { chunk }
    );
    for (const r of termPart) termSet.add(Number(r.buyer_id));
  }

  // ---- canonical counts (JS, identical predicate to the SQL version) -------------------------
  const byLeg = {};
  const totals = { total: 0, active: 0, inactive: 0, terminated: 0, activePv: 0 };
  const desired = new Map();
  for (const [id, info] of newMembers) {
    const legKey = info.leg || 'OTHER';
    const node = activeMap.get(id);
    const isActive = Boolean(node) && num(node.self_pv) > 0;
    const slot = bump(byLeg, legKey);
    slot.total += 1;
    totals.total += 1;
    if (isActive) {
      slot.active += 1;
      totals.active += 1;
      slot.activePv = round2(slot.activePv + num(node.self_pv));
      totals.activePv = round2(totals.activePv + num(node.self_pv));
      const pid = Number(node.parent_id);
      desired.set(id, {
        buyer_id: id,
        parent_id: Number.isFinite(pid) && pid > 0 ? pid : null,
        leg: info.leg || null,
        depth: info.depth,
        name: hasName ? node.name || null : null,
        self_pv: round2(node.self_pv),
        amt: hasAmt ? round2(node.self_repurchase_amt) : 0,
        amt_known: 0,
        purchase_count: 1,
        prev_pv: 0,
        last_added_pv: 0,
        reactivated: Number(node.status) === 0 ? 1 : 0
      });
    } else if (termSet.has(id)) {
      slot.terminated += 1;
      totals.terminated += 1;
    } else {
      slot.inactive += 1;
      totals.inactive += 1;
    }
  }
  const invariantOk = totals.active + totals.inactive + totals.terminated === totals.total;

  // ---- 2. view diff (current month only; owner self row is never touched) --------------------
  let view = { skipped: isCurrent ? null : 'closed-month' };
  let viewUpserts = [];
  let viewDeletes = [];
  if (isCurrent) {
    const existingView = await select(
      `SELECT buyer_id, self_pv, leg, depth, run_seq FROM rcm_active_view
        WHERE owner_id = :owner AND month_key = :mKey AND buyer_id <> :owner`,
      { owner, mKey }
    );
    const exMap = new Map(existingView.map((r) => [Number(r.buyer_id), r]));
    const inserts = [];
    const updates = [];
    for (const [id, want] of desired) {
      const ex = exMap.get(id);
      if (!ex) {
        inserts.push(want);
        continue;
      }
      const pvChanged = Math.abs(round2(ex.self_pv) - want.self_pv) > 0.004;
      const legChanged = normalizeLegCode(ex.leg) !== want.leg;
      const depthChanged = want.depth > 0 && Number(ex.depth) !== want.depth;
      if (pvChanged || legChanged || depthChanged) updates.push(want);
    }
    let deletes = [];
    const now = Date.now();
    for (const [id, ex] of exMap) {
      if (desired.has(id)) continue;
      const touched = Number(ex.run_seq) || 0;
      if (touched > 0 && now - touched < RECENT_WRITE_GRACE_MS) continue;
      deletes.push(id);
    }
    let viewDeleteGuard = false;
    if (!force && deletes.length > DELETE_GUARD_MIN && deletes.length > exMap.size * DELETE_GUARD_RATIO) {
      viewDeleteGuard = true;
      deletes = [];
    }
    viewUpserts = [...inserts, ...updates];
    viewDeletes = deletes;
    view = {
      desired: desired.size,
      existing: exMap.size,
      inserted: inserts.length,
      updated: updates.length,
      deleted: deletes.length,
      deleteGuardTriggered: viewDeleteGuard,
      sample: {
        inserted: inserts.slice(0, 10).map((r) => r.buyer_id),
        updated: updates.slice(0, 10).map((r) => r.buyer_id),
        deleted: deletes.slice(0, 10)
      }
    };
  }

  const report = {
    ok: true,
    skipped: false,
    dryRun: Boolean(dryRun),
    reason,
    owner,
    monthKey: mKey,
    membership: {
      count: newMembers.size,
      previous: existingMembers.size,
      added: mInsert.length,
      changed: mUpdate.length,
      removed: mDelete.length,
      deleteGuardTriggered: memberDeleteGuard,
      directLegs: built.directIds.length,
      legSource: built.legInfo.source,
      legHeads: Object.fromEntries([...built.legInfo.byId.entries()].map(([id, l]) => [l, id])),
      maxDepth: built.maxDepth
    },
    counts: { ...totals, byLeg, invariantOk },
    view
  };

  if (dryRun) {
    report.tookMs = Date.now() - t0;
    return report;
  }

  // ---- apply: membership (diff only) ---------------------------------------------------------
  const stamp = new Date();
  const seq = nextSeq();
  const upIds = [...mInsert, ...mUpdate];
  for (let i = 0; i < upIds.length; i += MEMBER_BATCH) {
    const part = upIds.slice(i, i + MEMBER_BATCH).map((id) => {
      const info = newMembers.get(id);
      return [owner, id, info.leg || null, info.depth, seq, stamp];
    });
    await sequelize.query(
      `INSERT INTO rcm_tree_members (owner_id, buyer_id, leg, depth, run_seq, updated_at)
       VALUES :rows
       ON DUPLICATE KEY UPDATE leg = COALESCE(VALUES(leg), leg), depth = VALUES(depth), run_seq = VALUES(run_seq), updated_at = VALUES(updated_at)`,
      { replacements: { rows: part } }
    );
  }
  for (let i = 0; i < mDelete.length; i += MEMBER_BATCH) {
    await sequelize.query('DELETE FROM rcm_tree_members WHERE owner_id = :owner AND buyer_id IN (:ids)', {
      replacements: { owner, ids: mDelete.slice(i, i + MEMBER_BATCH) }
    });
  }

  // ---- apply: view heal ----------------------------------------------------------------------
  if (isCurrent) {
    if (viewUpserts.length > 0) {
      await upsertRowsInternal({ owner, mKey, rows: viewUpserts, seq: nextSeq(), stamp: new Date() });
    }
    for (let i = 0; i < viewDeletes.length; i += BATCH) {
      await sequelize.query(
        'DELETE FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mKey AND buyer_id IN (:ids)',
        { replacements: { owner, mKey, ids: viewDeletes.slice(i, i + BATCH) } }
      );
    }
    await sequelize
      .query(
        `UPDATE rcm_sync_state
            SET total_members = :total, terminated_members = :term, inactive_members = :inact,
                buyers = :active, updated_at = :now
          WHERE owner_id = :owner AND month_key = :mKey`,
        {
          replacements: {
            total: totals.total,
            term: totals.terminated,
            inact: totals.inactive,
            active: totals.active,
            now: new Date(),
            owner,
            mKey
          }
        }
      )
      .catch(() => {});
  }

  // ---- meta + caches -------------------------------------------------------------------------
  const nowD = new Date();
  // prevHeads already loaded before buildMembershipFromEdges

  const incomingHeads = {};
  for (const [id, l] of built.legInfo.byId.entries()) {
    if (!l) continue;
    // Avoid duplicate-letter collision silently replacing an already-known head
    if (incomingHeads[l] === undefined || Number(prevHeads[l]) === Number(id)) {
      incomingHeads[l] = id;
    }
  }

  const mergedHeads = { ...prevHeads };
  for (const [k, v] of Object.entries(incomingHeads)) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      mergedHeads[k] = v;
    }
  }
  if (Object.keys(incomingHeads).length === 1 && incomingHeads.A && mergedHeads.B && !incomingHeads.B) {
    console.warn(`[RCM-META] owner=${owner} preserved existing leg B head (${mergedHeads.B}) during partial sync`);
  }
  report.membership.legHeads = mergedHeads;

  const headsJson = (() => {
    const full = JSON.stringify(mergedHeads);
    if (full.length <= 255) return full;
    const compact = {};
    for (const k of ['A', 'B', 'C', 'D']) {
      if (mergedHeads[k] !== undefined) compact[k] = mergedHeads[k];
    }
    const cJson = JSON.stringify(compact);
    return cJson.length <= 255 ? cJson : '{}';
  })();

  await sequelize.query(
    `INSERT INTO rcm_tree_meta
       (owner_id, member_count, leg_source, leg_heads, membership_at, reconciled_at, reconciled_ms, view_month,
        view_inserted, view_updated, view_deleted, updated_at)
     VALUES (:owner, :cnt, :src, :heads, :now, :now, :nowMs, :mKey, :vi, :vu, :vd, :now)
     ON DUPLICATE KEY UPDATE
       member_count = VALUES(member_count), leg_source = VALUES(leg_source), leg_heads = VALUES(leg_heads),
       membership_at = VALUES(membership_at), reconciled_at = VALUES(reconciled_at), reconciled_ms = VALUES(reconciled_ms),
       view_month = VALUES(view_month),
       view_inserted = VALUES(view_inserted), view_updated = VALUES(view_updated), view_deleted = VALUES(view_deleted),
       updated_at = VALUES(updated_at)`,
    {
      replacements: {
        owner,
        cnt: newMembers.size,
        src: built.legInfo.source,
        heads: headsJson,
        now: nowD,
        nowMs: nowD.getTime(),
        mKey,
        vi: view.inserted || 0,
        vu: view.updated || 0,
        vd: view.deleted || 0
      }
    }
  );

  invalidateCountCache(owner);
  invalidateReportCaches(owner, { force: true });
  report.tookMs = Date.now() - t0;
  return report;
}

/**
 * reconcileOwner({ ownerId, monthKey?, force?, dryRun?, minIntervalMs?, reason? })
 * Never throws for the "interval" guard; resolves with a report object. dryRun writes nothing.
 */
function reconcileOwner(opts = {}) {
  const owner = Number(opts.ownerId);
  if (!Number.isFinite(owner) || owner <= 0) {
    return Promise.reject(new Error('reconcileOwner: a valid ownerId is required'));
  }
  const mKey = normalizeMonthKey(opts.monthKey);
  const params = {
    owner,
    mKey,
    force: Boolean(opts.force),
    dryRun: Boolean(opts.dryRun),
    minIntervalMs: opts.minIntervalMs === undefined ? RECONCILE_MIN_INTERVAL_MS : Math.max(0, Number(opts.minIntervalMs) || 0),
    reason: opts.reason || 'manual'
  };
  const flightKey = `${owner}:${mKey}:${params.dryRun ? 'dry' : 'live'}`;
  const inflight = reconcileFlights.get(flightKey);
  if (inflight) return inflight;

  const run = () => reconcileOwnerInternal(params);
  const p = reconcileChain.then(run, run);
  reconcileChain = p.catch(() => {});
  reconcileFlights.set(flightKey, p);
  const clear = () => {
    if (reconcileFlights.get(flightKey) === p) reconcileFlights.delete(flightKey);
  };
  p.then(clear, clear);
  return p;
}

async function getReconcileStatus(ownerId) {
  await ensureTables();
  const owner = Number(ownerId);
  const [meta] = await select('SELECT * FROM rcm_tree_meta WHERE owner_id = :owner', { owner }).catch(() => []);
  return meta || null;
}

// ---------------------------------------------------------------------------
// Sync state
// ---------------------------------------------------------------------------
async function saveSyncState({ ownerId, monthKey, sk = {} }) {
  await ensureTables();
  const now = new Date();
  const owner = Number(ownerId);
  const mKey = normalizeMonthKey(monthKey);

  // 1. self-heal first (guarded to once / 10 min / owner; never breaks the crawler)
  if (AUTO_RECONCILE && sk.skipReconcile !== true) {
    try {
      await reconcileOwner({ ownerId: owner, monthKey: mKey, reason: 'saveSyncState' });
    } catch (e) {
      console.warn(`[rcmActiveView] reconcile failed for ${owner}:`, e.message);
    }
  }

  invalidateCountCache(`${owner}:${mKey}`);

  let totalMem = num(sk.totalMembers);
  let termMem = num(sk.terminatedMembers);
  let inactMem = num(sk.inactiveMembers);
  let activeBuyers = num(sk.buyers);

  // 2. ONE canonical source for all four counters
  try {
    const canon = await computeTreeCountsCached(owner, mKey);
    if (canon && canon.totalCount > 0) {
      totalMem = canon.totalCount;
      termMem = canon.termCount;
      inactMem = canon.inactCount;
      activeBuyers = canon.activeCount;
    } else {
      const avCountRows = await select(
        'SELECT COUNT(*) AS cnt FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mKey AND buyer_id <> :owner',
        { owner, mKey }
      ).catch(() => []);
      if (avCountRows && avCountRows[0]) activeBuyers = num(avCountRows[0].cnt);
    }
  } catch (e) {
    console.warn(`[rcmActiveView] saveSyncState canonical count failed for ${owner}:`, e.message);
  }

  // 3. Derive true processed_pv & verified_amt from rcm_active_view so partial/delta crawls never leave coverage stuck at ~38%
  let avSumPv = 0;
  let avSumAmt = 0;
  try {
    const avRows = await select(
      `SELECT ROUND(COALESCE(SUM(self_pv), 0), 2) AS av_pv,
              ROUND(COALESCE(SUM(amt), 0), 2) AS av_amt
         FROM rcm_active_view
        WHERE owner_id = :owner AND month_key = :mKey AND self_pv > 0`,
      { owner, mKey }
    ).catch(() => []);
    if (avRows && avRows[0]) {
      avSumPv = num(avRows[0].av_pv);
      avSumAmt = num(avRows[0].av_amt);
    }
  } catch {}
  const effMacroPv = round2(Math.max(num(sk.macroPv), avSumPv));
  const effProcessedPv = round2(Math.max(num(sk.processedPv), avSumPv));
  const effResidualPv = round2(Math.max(0, effMacroPv - effProcessedPv));
  const effVerifiedAmt = round2(Math.max(num(sk.verifiedAmt), avSumAmt));

  await sequelize.query(
    `INSERT INTO rcm_sync_state
       (owner_id, month_key, state, macro_pv, processed_pv, residual_pv, verified_amt, est_low, est_high,
        total_members, terminated_members, inactive_members,
        buyers, live_nodes, coverage_pct, anomalies, pv_mismatch, verified_at, updated_at)
     VALUES (:owner, :monthKey, :state, :macroPv, :processedPv, :residualPv, :verifiedAmt, :estLow, :estHigh,
        :totalMem, :termMem, :inactMem,
        :buyers, :liveNodes, :coverage, :anomalies, :pvMismatch, :verifiedAt, :now)
     ON DUPLICATE KEY UPDATE
       state = VALUES(state), macro_pv = VALUES(macro_pv),
       residual_pv = GREATEST(0, ROUND(VALUES(macro_pv) - IF(:preserveProcessed = 1, GREATEST(processed_pv, VALUES(processed_pv)), VALUES(processed_pv)), 2)),
       processed_pv = IF(:preserveProcessed = 1, GREATEST(processed_pv, VALUES(processed_pv)), VALUES(processed_pv)),
       verified_amt = GREATEST(verified_amt, VALUES(verified_amt)),
       est_low = VALUES(est_low), est_high = VALUES(est_high),
       total_members = IF(VALUES(total_members) > 0, VALUES(total_members), total_members),
       terminated_members = IF(VALUES(total_members) > 0, VALUES(terminated_members), terminated_members),
       inactive_members = IF(VALUES(total_members) > 0, VALUES(inactive_members), inactive_members),
       buyers = VALUES(buyers), live_nodes = VALUES(live_nodes),
       coverage_pct = IF(VALUES(macro_pv) > 0, ROUND(LEAST(100, (IF(:preserveProcessed = 1, GREATEST(processed_pv, VALUES(processed_pv)), VALUES(processed_pv)) / VALUES(macro_pv)) * 100), 1), VALUES(coverage_pct)),
       anomalies = VALUES(anomalies), pv_mismatch = VALUES(pv_mismatch),
       verified_at = IF(VALUES(state) = 'VERIFIED', VALUES(verified_at), verified_at),
       updated_at = VALUES(updated_at)`,
    {
      replacements: {
        owner,
        monthKey: mKey,
        state: sk.state || 'BOUNDED',
        macroPv: effMacroPv,
        processedPv: effProcessedPv,
        residualPv: effResidualPv,
        preserveProcessed: sk.timedOut === true ? 1 : 0,
        verifiedAmt: effVerifiedAmt,
        estLow: sk.estLow === null || sk.estLow === undefined ? null : sk.estLow,
        estHigh: sk.estHigh === null || sk.estHigh === undefined ? null : sk.estHigh,
        totalMem,
        termMem,
        inactMem,
        buyers: activeBuyers,
        liveNodes: sk.liveNodes || 0,
        coverage: sk.coveragePct || 0,
        anomalies: sk.anomalies || 0,
        pvMismatch: sk.pvMismatch || 0,
        verifiedAt: sk.state === 'VERIFIED' ? now : null,
        now
      }
    }
  );
  invalidateReportCaches(owner, { force: true });
}

async function getSummary(ownerId, monthKey) {
  await ensureTables();
  const owner = Number(ownerId);
  const mKey = normalizeMonthKey(monthKey);

  const [stateRows, legRows] = await Promise.all([
    select('SELECT * FROM rcm_sync_state WHERE owner_id = :owner AND month_key = :monthKey', { owner, monthKey: mKey }),
    select(
      `SELECT CASE WHEN buyer_id = :owner THEN 'SELF' ELSE leg END AS leg,
              COUNT(*) AS buyers, SUM(self_pv) AS pv, SUM(amt) AS amt, SUM(amt_known = 0) AS amt_unknown,
              SUM(reactivated = 1) AS reactivated_buyers, SUM(buyer_id = :owner) AS self_rows
         FROM rcm_active_view WHERE owner_id = :owner AND month_key = :monthKey AND self_pv > 0 GROUP BY 1`,
      { owner, monthKey: mKey }
    )
  ]);

  const st = stateRows[0] || null;
  if (!st && legRows.length === 0) return { exists: false, monthKey: mKey };

  let buyers = 0;
  let pv = 0;
  let amt = 0;
  let unknown = 0;
  let reactivatedBuyers = 0;
  let selfRows = 0;
  const legs = [];
  for (const r of legRows) {
    buyers += num(r.buyers);
    pv += num(r.pv);
    amt += num(r.amt);
    unknown += num(r.amt_unknown);
    reactivatedBuyers += num(r.reactivated_buyers);
    selfRows += num(r.self_rows);
    if (r.leg) {
      legs.push({
        leg: r.leg,
        buyers: num(r.buyers),
        pv: round2(r.pv),
        amt: round2(r.amt),
        reactivatedBuyers: num(r.reactivated_buyers)
      });
    }
  }
  legs.sort((a, b) => (a.leg < b.leg ? -1 : 1));

  const totalMembers = st ? num(st.total_members) : 0;
  const downlineBuyers = Math.max(0, buyers - selfRows);
  const activeBuyers = st && totalMembers > 0 ? num(st.buyers) : downlineBuyers;
  const terminatedMembers = st ? num(st.terminated_members) : 0;
  let inactiveMembers = st ? num(st.inactive_members) : 0;
  let countsConsistent = true;
  if (totalMembers > 0 && activeBuyers + inactiveMembers + terminatedMembers !== totalMembers) {
    countsConsistent = false;
    inactiveMembers = Math.max(0, totalMembers - terminatedMembers - activeBuyers);
  }

  return {
    exists: true,
    monthKey: mKey,
    state: st ? st.state : 'BOUNDED',
    macroPv: st ? round2(st.macro_pv) : null,
    processedPv: st ? round2(st.processed_pv) : null,
    residualPv: st ? round2(st.residual_pv) : null,
    coveragePct: st ? num(st.coverage_pct) : null,
    estLow: st && st.est_low !== null ? round2(st.est_low) : null,
    estHigh: st && st.est_high !== null ? round2(st.est_high) : null,
    verifiedAt: st ? st.verified_at : null,
    updatedAt: st ? st.updated_at : null,
    anomalies: st ? num(st.anomalies) : 0,
    pvMismatch: st ? num(st.pv_mismatch) : 0,
    amtComplete: unknown === 0,
    counts: {
      totalMembers,
      terminatedMembers,
      inactiveMembers,
      activeBuyers,
      reactivatedBuyers,
      consistent: countsConsistent
    },
    totals: { buyers, selfPv: round2(pv), amt: round2(amt), reactivatedBuyers },
    legs
  };
}

const BUCKETS = [
  { key: '10000', label: '10,000+ PV', min: 10000, max: null },
  { key: '5000', label: '5,000 - 9,999 PV', min: 5000, max: 9999.99 },
  { key: '1500', label: '1,500 - 4,999 PV', min: 1500, max: 4999.99 },
  { key: '500', label: '500 - 1,499 PV', min: 500, max: 1499.99 },
  { key: 'low', label: 'Below 500 PV', min: 0.01, max: 499.99 }
];

async function getBuckets({
  ownerId,
  monthKey,
  leg = null,
  bucket = null,
  minPv = null,
  maxPv = null,
  reactivatedOnly = false,
  limit = 50,
  offset = 0
}) {
  await ensureTables();
  const owner = Number(ownerId);
  const mKey = normalizeMonthKey(monthKey);
  const cleanLeg = normalizeLegCode(leg);
  const legCond = cleanLeg ? 'AND leg = :leg' : '';
  const base = { owner, monthKey: mKey, leg: cleanLeg || null };

  const countRows = await select(
    `SELECT COALESCE(leg, '-') AS leg,
            SUM(self_pv >= 10000) AS b10000,
            SUM(self_pv >= 5000 AND self_pv < 10000) AS b5000,
            SUM(self_pv >= 1500 AND self_pv < 5000) AS b1500,
            SUM(self_pv >= 500 AND self_pv < 1500) AS b500,
            SUM(self_pv > 0 AND self_pv < 500) AS blow,
            SUM(reactivated = 1) AS reactivated_count,
            COUNT(*) AS buyers, SUM(self_pv) AS pv, SUM(amt) AS amt
       FROM rcm_active_view
      WHERE owner_id = :owner AND month_key = :monthKey ${legCond}
      GROUP BY leg`,
    base
  );

  const counts = countRows.map((r) => ({
    leg: r.leg,
    buyers: num(r.buyers),
    pv: round2(r.pv),
    amt: round2(r.amt),
    reactivated_count: num(r.reactivated_count),
    buckets: {
      '10000': num(r.b10000),
      '5000': num(r.b5000),
      '1500': num(r.b1500),
      '500': num(r.b500),
      low: num(r.blow)
    }
  }));

  let lo = minPv;
  let hi = maxPv;
  if (bucket) {
    const b = BUCKETS.find((x) => x.key === String(bucket));
    if (b) {
      lo = b.min;
      hi = b.max;
    }
  }

  const cond = [];
  const rep = {
    ...base,
    limit: Math.min(Math.max(Number(limit) || 50, 1), 500),
    offset: Math.max(Number(offset) || 0, 0)
  };
  if (lo !== null && lo !== undefined && lo !== '') { cond.push('AND self_pv >= :lo'); rep.lo = Number(lo); }
  if (hi !== null && hi !== undefined && hi !== '') { cond.push('AND self_pv <= :hi'); rep.hi = Number(hi); }
  if (reactivatedOnly) { cond.push('AND reactivated = 1'); }

  const rows = await select(
    `SELECT buyer_id, parent_id, leg, depth, name, self_pv, amt, amt_known,
            member_state, purchase_count, prev_pv, last_added_pv,
            first_purchase_at, last_purchase_at, reactivated
       FROM rcm_active_view
      WHERE owner_id = :owner AND month_key = :monthKey ${legCond} ${cond.join(' ')}
      ORDER BY self_pv DESC, buyer_id ASC
      LIMIT :limit OFFSET :offset`,
    rep
  );

  return {
    buckets: BUCKETS,
    counts,
    count: rows.length,
    rows: rows.map((r) => ({
      buyer_id: Number(r.buyer_id),
      name: r.name,
      leg: r.leg,
      depth: r.depth,
      self_pv: round2(r.self_pv),
      amt: round2(r.amt),
      amt_known: Boolean(r.amt_known),
      parent_id: r.parent_id === null ? null : Number(r.parent_id),
      member_state: r.member_state || 'A',
      purchase_count: Math.max(1, num(r.purchase_count || 1)),
      prev_pv: round2(r.prev_pv),
      last_added_pv: round2(r.last_added_pv),
      first_purchase_at: r.first_purchase_at || null,
      last_purchase_at: r.last_purchase_at || null,
      reactivated: Boolean(r.reactivated)
    }))
  };
}

module.exports = {
  ensureTables,
  invalidateCountCache,
  upsertActiveViewBatch,
  removeFromActiveView,
  replaceOwnerView,
  saveSyncState,
  getSummary,
  getBuckets,
  BUCKETS,
  // v3.1
  reconcileOwner,
  getReconcileStatus,
  computeTreeCountsCached,
  invalidateReportCaches
};