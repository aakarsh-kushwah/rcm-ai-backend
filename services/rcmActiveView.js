'use strict';

/**
 * services/rcmActiveView.js
 *
 * Stores month-scoped active buyers (self_pv > 0) with repeat-purchase progression
 * and reactivation metadata, supports mid-crawl live streaming, and maintains
 * single-source-of-truth tree counters without double-counting reactivated members.
 */

const models = require('../models');
const { sequelize } = models;

let socketService = null;
try {
  socketService = require('./socketService');
} catch {}

let alertService = null;
try {
  alertService = require('./rcmAlertService');
} catch {}

const BATCH = 400;
const COUNT_CACHE_TTL_MS = 30 * 1000;
const countCache = new Map();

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

function invalidateCountCache(ownerId) {
  if (ownerId === undefined || ownerId === null) {
    countCache.clear();
    return;
  }
  countCache.delete(String(ownerId));
}

async function computeTreeCountsCached(owner, monthKey = null) {
  const mKey = normalizeMonthKey(monthKey);
  const key = `${owner}:${mKey}`;
  const hit = countCache.get(key);
  if (hit && Date.now() - hit.at < COUNT_CACHE_TTL_MS) {
    return hit.value;
  }

  let result = null;

  // 1. Fast indexed lookup via root_buyer_id for top-level roots
  try {
    const rootCounts = await select(
      `SELECT
         COUNT(*) AS total_count,
         SUM(
           CASE
             WHEN n.status = 0
               AND COALESCE(n.self_pv, 0) <= 0.05
               AND av.buyer_id IS NULL
             THEN 1 ELSE 0
           END
         ) AS term_count,
         SUM(
           CASE
             WHEN COALESCE(n.self_pv, 0) > 0.05
               OR av.buyer_id IS NOT NULL
             THEN 1 ELSE 0
           END
         ) AS active_count
       FROM rcm_downline_nodes n
       LEFT JOIN rcm_active_view av
         ON av.owner_id = :owner AND av.month_key = :mKey AND av.buyer_id = n.buyer_id
       WHERE n.root_buyer_id = :owner OR n.buyer_id = :owner`,
      { owner, mKey }
    );
    const totalFromRoot = rootCounts && rootCounts[0] ? num(rootCounts[0].total_count) : 0;
    if (totalFromRoot > 1) {
      const termCount = num(rootCounts[0].term_count);
      const activeCount = num(rootCounts[0].active_count);
      result = {
        totalCount: totalFromRoot,
        termCount,
        activeCount,
        inactCount: Math.max(0, totalFromRoot - termCount - activeCount)
      };
    }
  } catch {
    /* ignore if root_buyer_id is not present */
  }

  // 2. Bounded recursive subtree fallback via parent_id for downline leaders
  if (!result) {
    try {
      const cteCounts = await select(
        `WITH RECURSIVE subtree AS (
           SELECT buyer_id, status, self_pv, 0 AS depth
           FROM rcm_downline_nodes
           WHERE buyer_id = :owner
           UNION ALL
           SELECT n.buyer_id, n.status, n.self_pv, s.depth + 1
           FROM rcm_downline_nodes n
           INNER JOIN subtree s ON n.parent_id = s.buyer_id
           WHERE s.depth < 100
         )
         SELECT
           COUNT(*) AS total_count,
           SUM(
             CASE
               WHEN sub.status = 0
                 AND COALESCE(sub.self_pv, 0) <= 0.05
                 AND av.buyer_id IS NULL
               THEN 1 ELSE 0
             END
           ) AS term_count,
           SUM(
             CASE
               WHEN COALESCE(sub.self_pv, 0) > 0.05
                 OR av.buyer_id IS NOT NULL
               THEN 1 ELSE 0
             END
           ) AS active_count
         FROM (SELECT buyer_id, status, self_pv FROM subtree LIMIT 250000) sub
         LEFT JOIN rcm_active_view av
           ON av.owner_id = :owner AND av.month_key = :mKey AND av.buyer_id = sub.buyer_id`,
        { owner, mKey }
      );
      const totalFromCte = cteCounts && cteCounts[0] ? num(cteCounts[0].total_count) : 0;
      if (totalFromCte > 0) {
        const termCount = num(cteCounts[0].term_count);
        const activeCount = num(cteCounts[0].active_count);
        result = {
          totalCount: totalFromCte,
          termCount,
          activeCount,
          inactCount: Math.max(0, totalFromCte - termCount - activeCount)
        };
      }
    } catch {
      /* ignore if CTE is not supported */
    }
  }

  if (countCache.size > 150) {
    countCache.clear();
  }
  countCache.set(key, { at: Date.now(), value: result });
  return result;
}

async function upsertRowsInternal({ owner, mKey, rows, seq, stamp }) {
  const validRows = (Array.isArray(rows) ? rows : []).filter(
    (r) => num(r?.buyer_id) > 0 && round2(r?.self_pv) > 0.05
  );
  if (validRows.length === 0) return [];

  const normalizedOut = [];

  for (let i = 0; i < validRows.length; i += BATCH) {
    const slice = validRows.slice(i, i + BATCH);
    const part = slice.map((r) => {
      const buyerId = Number(r.buyer_id);
      const parentId = r.parent_id === null || r.parent_id === undefined ? null : Number(r.parent_id);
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
         leg = COALESCE(VALUES(leg), leg),
         depth = IF(VALUES(depth) > 0, VALUES(depth), depth),
         name = COALESCE(VALUES(name), name),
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
  return ids.length;
}

async function replaceOwnerView({ ownerId, monthKey, rows, deleteStale }) {
  await ensureTables();
  const stamp = new Date();
  const seq = nextSeq();
  const owner = Number(ownerId);
  const mKey = normalizeMonthKey(monthKey);

  await upsertRowsInternal({ owner, mKey, rows, seq, stamp });

  if (deleteStale) {
    await sequelize.query(
      'DELETE FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mKey AND run_seq < :seq',
      { replacements: { owner, mKey, seq } }
    );
  }
  invalidateCountCache(`${owner}:${mKey}`);
}

async function saveSyncState({ ownerId, monthKey, sk = {} }) {
  await ensureTables();
  const now = new Date();
  const owner = Number(ownerId);
  const mKey = normalizeMonthKey(monthKey);

  invalidateCountCache(`${owner}:${mKey}`);

  let totalMem = num(sk.totalMembers);
  let termMem = num(sk.terminatedMembers);
  let inactMem = num(sk.inactiveMembers);
  let activeBuyers = num(sk.buyers);

  try {
    const [avCountRows, dbCounts] = await Promise.all([
      select(
        'SELECT COUNT(*) AS cnt FROM rcm_active_view WHERE owner_id = :owner AND month_key = :mKey',
        { owner, mKey }
      ).catch(() => []),
      computeTreeCountsCached(owner, mKey)
    ]);

    const viewBuyers = avCountRows && avCountRows[0] ? num(avCountRows[0].cnt) : 0;
    if (avCountRows && avCountRows[0]) {
      activeBuyers = viewBuyers;
    }

    if (dbCounts && dbCounts.totalCount > 0) {
      totalMem = Math.max(totalMem, dbCounts.totalCount);
      termMem = dbCounts.termCount;
      if (!(avCountRows && avCountRows[0])) activeBuyers = dbCounts.activeCount;
      inactMem = Math.max(0, totalMem - termMem - activeBuyers);
    }
  } catch (e) {
    console.warn(`[rcmActiveView] saveSyncState node count enrichment failed for ${owner}:`, e.message);
  }

  await sequelize.query(
    `INSERT INTO rcm_sync_state
       (owner_id, month_key, state, macro_pv, processed_pv, residual_pv, verified_amt, est_low, est_high,
        total_members, terminated_members, inactive_members,
        buyers, live_nodes, coverage_pct, anomalies, pv_mismatch, verified_at, updated_at)
     VALUES (:owner, :monthKey, :state, :macroPv, :processedPv, :residualPv, :verifiedAmt, :estLow, :estHigh,
        :totalMem, :termMem, :inactMem,
        :buyers, :liveNodes, :coverage, :anomalies, :pvMismatch, :verifiedAt, :now)
     ON DUPLICATE KEY UPDATE
       state = VALUES(state), macro_pv = VALUES(macro_pv), processed_pv = VALUES(processed_pv),
       residual_pv = VALUES(residual_pv), verified_amt = VALUES(verified_amt),
       est_low = VALUES(est_low), est_high = VALUES(est_high),
       total_members = IF(VALUES(total_members) > 0, GREATEST(total_members, VALUES(total_members)), total_members),
       terminated_members = IF(VALUES(total_members) > 0, VALUES(terminated_members), terminated_members),
       inactive_members = IF(VALUES(total_members) > 0, VALUES(inactive_members), inactive_members),
       buyers = VALUES(buyers), live_nodes = VALUES(live_nodes), coverage_pct = VALUES(coverage_pct),
       anomalies = VALUES(anomalies), pv_mismatch = VALUES(pv_mismatch),
       verified_at = IF(VALUES(state) = 'VERIFIED', VALUES(verified_at), verified_at),
       updated_at = VALUES(updated_at)`,
    {
      replacements: {
        owner,
        monthKey: mKey,
        state: sk.state || 'BOUNDED',
        macroPv: sk.macroPv || 0,
        processedPv: sk.processedPv || 0,
        residualPv: sk.residualPv || 0,
        verifiedAmt: sk.verifiedAmt || 0,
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
}

async function getSummary(ownerId, monthKey) {
  await ensureTables();
  const owner = Number(ownerId);
  const mKey = normalizeMonthKey(monthKey);

  const [stateRows, legRows] = await Promise.all([
    select('SELECT * FROM rcm_sync_state WHERE owner_id = :owner AND month_key = :monthKey', { owner, monthKey: mKey }),
    select(
      `SELECT leg, COUNT(*) AS buyers, SUM(self_pv) AS pv, SUM(amt) AS amt, SUM(amt_known = 0) AS amt_unknown,
              SUM(reactivated = 1) AS reactivated_buyers
         FROM rcm_active_view WHERE owner_id = :owner AND month_key = :monthKey GROUP BY leg`,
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
  const legs = [];
  for (const r of legRows) {
    buyers += num(r.buyers);
    pv += num(r.pv);
    amt += num(r.amt);
    unknown += num(r.amt_unknown);
    reactivatedBuyers += num(r.reactivated_buyers);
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
  const rawTerminated = st ? num(st.terminated_members) : 0;
  const terminatedMembers = Math.max(0, rawTerminated - reactivatedBuyers);
  const inactiveMembers = totalMembers > 0
    ? Math.max(0, totalMembers - terminatedMembers - buyers)
    : (st ? num(st.inactive_members) : 0);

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
      activeBuyers: buyers,
      reactivatedBuyers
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
  BUCKETS
};
