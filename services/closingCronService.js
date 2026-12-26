/* rcm-step4-smart-report-cron */
'use strict';

const models = require('../models');

const { sequelize } = models;
const withDbRetry =
  typeof models.withDbRetry === 'function'
    ? models.withDbRetry
    : async (fn) => fn();

const logger = {
  info: (meta, msg) => console.log(JSON.stringify({ level: 30, time: Date.now(), msg, ...meta })),
  warn: (meta, msg) => console.warn(JSON.stringify({ level: 40, time: Date.now(), msg, ...meta })),
  error: (meta, msg) => console.error(JSON.stringify({ level: 50, time: Date.now(), msg, ...meta }))
};

function getIstParts(date = new Date()) {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = Object.fromEntries(
    formatter
      .formatToParts(date)
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, p.value])
  );
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute)
  };
}

function getPreviousMonthKey(date = new Date()) {
  const ist = getIstParts(date);
  const d = new Date(ist.year, ist.month - 2, 1);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
}

function getCurrentMonthKey(date = new Date()) {
  const ist = getIstParts(date);
  return `${ist.year}${String(ist.month).padStart(2, '0')}`;
}

function isLastDayOfMonthIst(date = new Date()) {
  const ist = getIstParts(date);
  const lastDay = new Date(ist.year, ist.month, 0).getDate();
  return ist.day === lastDay;
}

async function ensureClosingTables() {
  if (!sequelize) return { snapCols: {}, histCols: {} };

  await withDbRetry(() =>
    sequelize.query(`
      CREATE TABLE IF NOT EXISTS rcm_member_monthly_snapshots (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        root_buyer_id BIGINT NOT NULL,
        buyer_id BIGINT NOT NULL,
        month_key VARCHAR(6) NOT NULL,
        parent_id BIGINT NULL,
        leg_type VARCHAR(16) NULL,
        level INT NOT NULL DEFAULT 0,
        name VARCHAR(255) NULL,
        status TINYINT NOT NULL DEFAULT 1,
        kyc_status VARCHAR(32) NULL,
        self_pv DECIMAL(14,2) NOT NULL DEFAULT 0,
        group_pv DECIMAL(14,2) NOT NULL DEFAULT 0,
        repurchase_amt DECIMAL(14,2) NOT NULL DEFAULT 0,
        is_locked TINYINT(1) NOT NULL DEFAULT 1,
        locked_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_root_buyer_month (root_buyer_id, buyer_id, month_key),
        KEY idx_buyer_month (buyer_id, month_key),
        KEY idx_root_month (root_buyer_id, month_key)
      )
    `)
  );

  await withDbRetry(() =>
    sequelize.query(`
      CREATE TABLE IF NOT EXISTS rcm_monthly_turnover_history (
        id BIGINT AUTO_INCREMENT PRIMARY KEY,
        buyer_id BIGINT NOT NULL,
        \`year_month\` VARCHAR(6) NOT NULL,
        self_pv DECIMAL(14,2) NOT NULL DEFAULT 0,
        leg_a_pv DECIMAL(14,2) NOT NULL DEFAULT 0,
        leg_b_pv DECIMAL(14,2) NOT NULL DEFAULT 0,
        total_group_pv DECIMAL(14,2) NOT NULL DEFAULT 0,
        self_repurchase_amt DECIMAL(14,2) NOT NULL DEFAULT 0,
        total_repurchase_amt DECIMAL(14,2) NOT NULL DEFAULT 0,
        total_members INT NOT NULL DEFAULT 0,
        active_members INT NOT NULL DEFAULT 0,
        inactive_members INT NOT NULL DEFAULT 0,
        new_joinings_count INT NOT NULL DEFAULT 0,
        is_closed TINYINT(1) NOT NULL DEFAULT 1,
        closed_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        UNIQUE KEY uq_buyer_year_month (buyer_id, \`year_month\`),
        KEY idx_year_month (\`year_month\`)
      )
    `)
  );

  const qi = sequelize.getQueryInterface();
  const snapCols = await qi.describeTable('rcm_member_monthly_snapshots').catch(() => ({}));
  if (snapCols && !snapCols.root_buyer_id) {
    await sequelize.query('ALTER TABLE rcm_member_monthly_snapshots ADD COLUMN root_buyer_id BIGINT NOT NULL DEFAULT 0').catch(() => {});
  }
  if (snapCols && !snapCols.is_locked) {
    await sequelize.query('ALTER TABLE rcm_member_monthly_snapshots ADD COLUMN is_locked TINYINT(1) NOT NULL DEFAULT 1').catch(() => {});
  }
  if (snapCols && !snapCols.locked_at) {
    await sequelize.query('ALTER TABLE rcm_member_monthly_snapshots ADD COLUMN locked_at DATETIME NULL').catch(() => {});
  }

  const histCols = await qi.describeTable('rcm_monthly_turnover_history').catch(() => ({}));
  if (histCols && !histCols.is_closed) {
    await sequelize.query('ALTER TABLE rcm_monthly_turnover_history ADD COLUMN is_closed TINYINT(1) NOT NULL DEFAULT 1').catch(() => {});
  }
  if (histCols && !histCols.closed_at) {
    await sequelize.query('ALTER TABLE rcm_monthly_turnover_history ADD COLUMN closed_at DATETIME NULL').catch(() => {});
  }

  const finalSnapCols = await qi.describeTable('rcm_member_monthly_snapshots').catch(() => ({}));
  const finalHistCols = await qi.describeTable('rcm_monthly_turnover_history').catch(() => ({}));
  return { snapCols: finalSnapCols || {}, histCols: finalHistCols || {} };
}

function buildDynamicUpsert(tableName, columnMap, updateCols) {
  const entries = Object.entries(columnMap).filter(([, val]) => val !== undefined);
  const colsSql = entries.map(([col]) => `\`${col}\``).join(', ');
  const valsSql = entries.map(([col]) => `:${col}`).join(', ');
  const replacements = {};
  for (const [col, val] of entries) {
    replacements[col] = val;
  }

  const updatesSql = updateCols
    .filter((col) => col in columnMap)
    .map((col) => {
      if (col === 'name' || col === 'kyc_status') {
        return `\`${col}\` = COALESCE(VALUES(\`${col}\`), \`${col}\`)`;
      }
      return `\`${col}\` = VALUES(\`${col}\`)`;
    })
    .join(', ');

  const sql = updatesSql
    ? `INSERT INTO \`${tableName}\` (${colsSql}) VALUES (${valsSql}) ON DUPLICATE KEY UPDATE ${updatesSql}`
    : `INSERT IGNORE INTO \`${tableName}\` (${colsSql}) VALUES (${valsSql})`;

  return { sql, replacements };
}

async function runMonthEndClosingJob(targetOrOpts, options = {}) {
  let rawMonthKey = null;
  let mergedOpts = options && typeof options === 'object' ? { ...options } : {};

  if (targetOrOpts && typeof targetOrOpts === 'object') {
    mergedOpts = { ...targetOrOpts, ...mergedOpts };
    rawMonthKey = targetOrOpts.monthKey || targetOrOpts.targetMonthKey || targetOrOpts.monthKeyOverride || null;
  } else if (targetOrOpts !== undefined && targetOrOpts !== null) {
    rawMonthKey = targetOrOpts;
  }

  const monthKey = String(rawMonthKey || getCurrentMonthKey()).trim();
  if (!/^\d{6}$/.test(monthKey)) {
    throw new Error(`Invalid monthKey "${monthKey}". Expected YYYYMM format (e.g., 202612).`);
  }

  const reason = mergedOpts.reason || 'scheduled-closing';
  const filterRootId = mergedOpts.rootBuyerId ? Number(mergedOpts.rootBuyerId) : null;
  logger.info({ monthKey, reason, filterRootId }, '🔒 [CLOSING-CRON] Starting Month-End Closing Snapshot...');

  const { snapCols, histCols } = await ensureClosingTables();

  // 1. Pre-closing live portal refresh for current month so last-hour billing is locked accurately
  const liveMacrosByRoot = new Map();
  if (monthKey === getCurrentMonthKey() && !mergedOpts.skipLiveSync) {
    try {
      const core = require('./lifelineCore');
      if (core && typeof core.syncLivePortalMacro === 'function') {
        let targetRoots = [];
        if (filterRootId) {
          targetRoots = [filterRootId];
        } else {
          const credRows = await sequelize.query(
            'SELECT DISTINCT buyer_id FROM rcm_lifeline_credentials WHERE buyer_id IS NOT NULL',
            { type: sequelize.QueryTypes.SELECT }
          ).catch(() => []);
          const stateRows = await sequelize.query(
            'SELECT DISTINCT owner_id AS buyer_id FROM rcm_sync_state WHERE month_key = :mk',
            { replacements: { mk: monthKey }, type: sequelize.QueryTypes.SELECT }
          ).catch(() => []);
          const idSet = new Set();
          for (const r of [...credRows, ...stateRows]) {
            const id = Number(r && r.buyer_id);
            if (Number.isFinite(id) && id > 0) idSet.add(id);
          }
          targetRoots = Array.from(idSet);
        }

        for (const rootId of targetRoots) {
          try {
            const snap = await Promise.race([
              core.syncLivePortalMacro({ rootId, force: true }),
              new Promise((resolve) => setTimeout(() => resolve(null), 6500))
            ]);
            if (snap && snap.ok) {
              liveMacrosByRoot.set(rootId, snap);
            }
          } catch (liveErr) {
            logger.warn({ rootId, err: liveErr.message }, '[CLOSING-CRON] Live portal pre-sync skipped');
          }
        }
      }
    } catch (e) {
      logger.warn({ err: e.message }, '[CLOSING-CRON] Could not run live pre-sync');
    }
  }

  const nodeCols = await sequelize.getQueryInterface().describeTable('rcm_downline_nodes').catch(() => ({}));
  const monthKeySelect = nodeCols.month_key ? 'month_key,' : "NULL AS month_key,";

  const nodes = await withDbRetry(() =>
    sequelize.query(
      `SELECT
          COALESCE(root_buyer_id, buyer_id) AS root_buyer_id,
          buyer_id,
          parent_id AS parent_node_id,
          leg_type,
          COALESCE(level, 0) AS level,
          name,
          COALESCE(status, 1) AS status,
          kyc_status,
          ${monthKeySelect}
          COALESCE(self_pv, current_pv, 0) AS self_pv,
          COALESCE(total_group_pv, 0) AS group_pv,
          COALESCE(repurchase_amt, 0) AS repurchase_amt
       FROM rcm_downline_nodes
       WHERE buyer_id IS NOT NULL`,
      { type: sequelize.QueryTypes.SELECT }
    )
  );

  let memberSnapshotsUpserted = 0;
  const rootGroups = new Map();
  const nodeLegTypeMap = new Map();
  const nowTs = new Date();

  const SNAP_COL_ORDER = [
    'root_buyer_id', 'buyer_id', 'month_key', 'parent_id', 'leg_type', 'level',
    'name', 'status', 'kyc_status', 'self_pv', 'group_pv', 'repurchase_amt',
    'is_locked', 'locked_at', 'created_at', 'updated_at'
  ].filter((c) => Boolean(snapCols[c]));

  const SNAP_UPDATE_COLS = [
    'parent_id', 'leg_type', 'level', 'name', 'status', 'kyc_status',
    'self_pv', 'group_pv', 'repurchase_amt', 'is_locked', 'locked_at', 'updated_at'
  ].filter((c) => Boolean(snapCols[c]));

  const SNAP_BATCH_SIZE = 500;
  let snapBatch = [];

  async function flushSnapBatch() {
    if (snapBatch.length === 0 || SNAP_COL_ORDER.length === 0) return;
    const placeholders = snapBatch
      .map(() => `(${SNAP_COL_ORDER.map(() => '?').join(', ')})`)
      .join(', ');
    const values = [];
    for (const row of snapBatch) {
      for (const col of SNAP_COL_ORDER) values.push(row[col]);
    }
    const updateClause = SNAP_UPDATE_COLS.map((c) => `\`${c}\` = VALUES(\`${c}\`)`).join(', ');
    const sql = `INSERT INTO rcm_member_monthly_snapshots (${SNAP_COL_ORDER.map((c) => `\`${c}\``).join(', ')}) VALUES ${placeholders} ON DUPLICATE KEY UPDATE ${updateClause}`;
    await withDbRetry(() => sequelize.query(sql, { replacements: values }));
    memberSnapshotsUpserted += snapBatch.length;
    snapBatch = [];
  }

  for (const n of nodes) {
    const buyerId = Number(n.buyer_id);
    if (!Number.isFinite(buyerId) || buyerId <= 0) continue;

    const rootBuyerId = Number(n.root_buyer_id) || buyerId;
    if (filterRootId && rootBuyerId !== filterRootId && buyerId !== filterRootId) continue;

    const parentVal = n.parent_node_id ? Number(n.parent_node_id) : null;
    const legType = n.leg_type ? String(n.leg_type).trim().toUpperCase() : null;
    const normLeg = legType ? legType.replace(/\s+/g, '') : '';
    if (normLeg) nodeLegTypeMap.set(String(buyerId), normLeg);

    const level = Number(n.level) || 0;
    const status = Number(n.status) === 0 ? 0 : 1;
    const rowMonthKey = n.month_key ? String(n.month_key).replace(/\D/g, '').slice(0, 6) : '';
    const isStaleMonth = Boolean(rowMonthKey && rowMonthKey !== monthKey);

    const selfPv = isStaleMonth ? 0 : (Number(n.self_pv) || 0);
    const groupPv = isStaleMonth ? 0 : (Number(n.group_pv) || 0);
    const repurchaseAmt = isStaleMonth ? 0 : (Number(n.repurchase_amt) || 0);

    snapBatch.push({
      root_buyer_id: rootBuyerId,
      buyer_id: buyerId,
      month_key: monthKey,
      parent_id: parentVal,
      leg_type: legType,
      level,
      name: n.name || null,
      status,
      kyc_status: n.kyc_status || null,
      self_pv: selfPv,
      group_pv: groupPv,
      repurchase_amt: repurchaseAmt,
      is_locked: 1,
      locked_at: nowTs,
      created_at: nowTs,
      updated_at: nowTs
    });

    if (snapBatch.length >= SNAP_BATCH_SIZE) {
      await flushSnapBatch();
    }

    if (!rootGroups.has(rootBuyerId)) {
      rootGroups.set(rootBuyerId, {
        buyerId: rootBuyerId,
        selfPv: 0,
        legAPv: 0,
        legBPv: 0,
        totalGroupPv: 0,
        selfRepurchaseAmt: 0,
        totalRepurchaseAmt: 0,
        totalMembers: 0,
        activeMembers: 0,
        inactiveMembers: 0
      });
    }

    const agg = rootGroups.get(rootBuyerId);
    agg.totalMembers += 1;
    agg.totalRepurchaseAmt += repurchaseAmt;

    if (buyerId === rootBuyerId) {
      agg.selfPv = selfPv;
      agg.selfRepurchaseAmt = repurchaseAmt;
      if (groupPv > 0) agg.totalGroupPv = groupPv;
    }

    if (parentVal === rootBuyerId || level === 1) {
      const legEffectivePv = groupPv > 0 ? groupPv : selfPv;
      if (normLeg === 'A' || normLeg === 'LEGA' || normLeg === '1' || normLeg === 'MAIN') {
        agg.legAPv += legEffectivePv;
      } else if (normLeg === 'B' || normLeg === 'LEGB' || normLeg === '2' || normLeg === 'OTHER') {
        agg.legBPv += legEffectivePv;
      }
    }

    if (status !== 0 && (selfPv > 0 || repurchaseAmt > 0)) {
      agg.activeMembers += 1;
    } else if (status !== 0) {
      agg.inactiveMembers += 1;
    }
  }

  await flushSnapBatch();

  // Ensure mid-tree leaders synced via liveMacrosByRoot also lock their exact official turnover
  for (const [liveRootId] of liveMacrosByRoot.entries()) {
    if (!rootGroups.has(liveRootId)) {
      rootGroups.set(liveRootId, {
        buyerId: liveRootId,
        selfPv: 0,
        legAPv: 0,
        legBPv: 0,
        totalGroupPv: 0,
        selfRepurchaseAmt: 0,
        totalRepurchaseAmt: 0,
        totalMembers: 0,
        activeMembers: 0,
        inactiveMembers: 0
      });
    }
  }

  let turnoverRecordsUpserted = 0;

  for (const agg of rootGroups.values()) {
    const liveMacro = liveMacrosByRoot.get(agg.buyerId) || null;
    let finalSelfPv = agg.selfPv;
    let finalLegAPv = agg.legAPv;
    let finalLegBPv = agg.legBPv;
    let computedGroupPv =
      agg.totalGroupPv > 0
        ? agg.totalGroupPv
        : agg.selfPv + agg.legAPv + agg.legBPv;

    if (liveMacro && liveMacro.ok) {
      if (liveMacro.totalPv > 0) computedGroupPv = liveMacro.totalPv;
      if (liveMacro.selfPvVerified && liveMacro.selfPv !== null) finalSelfPv = liveMacro.selfPv;
      if (Array.isArray(liveMacro.directKids) && liveMacro.directKids.length > 0) {
        let liveA = null;
        let liveB = null;
        for (const k of liveMacro.directKids) {
          const lt = nodeLegTypeMap.get(String(k.id)) || '';
          if ((lt === 'A' || lt === 'LEGA' || lt === '1' || lt === 'MAIN') && liveA === null) liveA = Number(k.groupPv) || 0;
          else if ((lt === 'B' || lt === 'LEGB' || lt === '2' || lt === 'OTHER') && liveB === null) liveB = Number(k.groupPv) || 0;
        }
        if (liveA === null && liveMacro.directKids[0]) liveA = Number(liveMacro.directKids[0].groupPv) || 0;
        if (liveB === null && liveMacro.directKids[1]) liveB = Number(liveMacro.directKids[1].groupPv) || 0;
        if (liveA !== null) finalLegAPv = liveA;
        if (liveB !== null) finalLegBPv = liveB;
      }
    }

    const candidateHist = {
      buyer_id: histCols.buyer_id ? agg.buyerId : undefined,
      year_month: histCols.year_month ? monthKey : undefined,
      self_pv: histCols.self_pv ? finalSelfPv : undefined,
      leg_a_pv: histCols.leg_a_pv ? finalLegAPv : undefined,
      leg_b_pv: histCols.leg_b_pv ? finalLegBPv : undefined,
      total_group_pv: histCols.total_group_pv ? computedGroupPv : undefined,
      self_repurchase_amt: histCols.self_repurchase_amt ? agg.selfRepurchaseAmt : undefined,
      total_repurchase_amt: histCols.total_repurchase_amt ? agg.totalRepurchaseAmt : undefined,
      total_members: histCols.total_members ? agg.totalMembers : undefined,
      active_members: histCols.active_members ? agg.activeMembers : undefined,
      inactive_members: histCols.inactive_members ? agg.inactiveMembers : undefined,
      new_joinings_count: histCols.new_joinings_count ? 0 : undefined,
      is_closed: histCols.is_closed ? 1 : undefined,
      closed_at: histCols.closed_at ? new Date() : undefined,
      created_at: histCols.created_at ? new Date() : undefined,
      updated_at: histCols.updated_at ? new Date() : undefined
    };

    const { sql, replacements } = buildDynamicUpsert(
      'rcm_monthly_turnover_history',
      candidateHist,
      ['self_pv', 'leg_a_pv', 'leg_b_pv', 'total_group_pv', 'self_repurchase_amt', 'total_repurchase_amt', 'total_members', 'active_members', 'inactive_members', 'is_closed', 'closed_at', 'updated_at']
    );

    await withDbRetry(() => sequelize.query(sql, { replacements }));
    turnoverRecordsUpserted += 1;
  }

  const summary = {
    monthKey,
    reason,
    memberSnapshotsUpserted,
    turnoverRecordsUpserted,
    completedAt: new Date().toISOString()
  };

  logger.info(summary, '✅ [CLOSING-CRON] Month-End Snapshot Locked Successfully');
  return summary;
}

async function syncSingleRootSnapshot(buyerId, monthKey = null) {
  const numId = Number(buyerId);
  if (!Number.isFinite(numId) || numId <= 0) return null;
  const targetMonth = cleanMonth(monthKey) || getCurrentMonthKey();
  return runMonthEndClosingJob(targetMonth, {
    rootBuyerId: numId,
    reason: 'post-sync-snapshot'
  });
}

function cleanMonth(val) {
  const s = String(val || '').replace(/[^0-9]/g, '').trim();
  return /^\d{6}$/.test(s) ? s : '';
}


async function runSmartReportSyncAllRoots(reason = 'daily-smart-report') {
  const smartSvc = require('./smartReportService');
  const rcmSession = require('./rcmSessionService');
  const [roots] = await sequelize.query(
    'SELECT DISTINCT owner_id AS root_id FROM rcm_tree_members WHERE owner_id IS NOT NULL LIMIT 100'
  ).catch(() => [[]]);

  let synced = 0;
  let skipped = 0;
  for (const row of (roots || [])) {
    const rootId = Number(row.root_id);
    if (!rootId) continue;
    try {
      const sess = await rcmSession.getSession(rootId).catch(() => null);
      if (!sess || !sess.client) { skipped += 1; continue; }
      await smartSvc.syncSmartReportForRoot(rootId, sess);
      synced += 1;
      await new Promise((r) => setTimeout(r, 1500));
    } catch (e) {
      logger.warn({ rootId, reason, err: e.message }, '[CLOSING-CRON] Smart Report sync skipped for root');
    }
  }
  logger.info({ reason, synced, skipped }, '✅ [CLOSING-CRON] Smart Report auto-sync finished');
  return { synced, skipped };
}

let schedulerTimer = null;
const triggeredSlots = new Set();

function initClosingCronJobs() {
  if (schedulerTimer) return;

  schedulerTimer = setInterval(async () => {
    const now = new Date();
    const ist = getIstParts(now);
    const dateStamp = `${ist.year}-${String(ist.month).padStart(2, '0')}-${String(ist.day).padStart(2, '0')}`;

    // Keep triggeredSlots bounded across days/months/years
    if (triggeredSlots.size > 200) {
      triggeredSlots.clear();
    }

    // Daily 03:30 IST: Smart Report profile + past-6-month sync
    if (ist.hour === 3 && ist.minute === 30) {
      const slotKey = `${dateStamp}-03:30-smart`;
      if (!triggeredSlots.has(slotKey)) {
        triggeredSlots.add(slotKey);
        runSmartReportSyncAllRoots('daily-03:30-ist').catch((err) => {
          logger.error({ err: err.message }, '❌ [CLOSING-CRON] Daily Smart Report sync failed');
        });
      }
    }

    // 1st of every month at 06:15 IST: Post-closing Smart Report reconciliation lock
    if (ist.day === 1 && ist.hour === 6 && ist.minute === 15) {
      const slotKey = `${dateStamp}-06:15-smart-reconcile`;
      if (!triggeredSlots.has(slotKey)) {
        triggeredSlots.add(slotKey);
        runSmartReportSyncAllRoots('month-start-06:15-ist-reconcile').catch((err) => {
          logger.error({ err: err.message }, '❌ [CLOSING-CRON] 1st-of-month Smart Report reconcile failed');
        });
      }
    }


    // Last day of every month at 23:59 IST (and 23:58 IST pre-lock)
    if (isLastDayOfMonthIst(now) && ist.hour === 23 && (ist.minute === 58 || ist.minute === 59)) {
      const slotKey = `${dateStamp}-23:${String(ist.minute).padStart(2, '0')}`;
      if (!triggeredSlots.has(slotKey)) {
        triggeredSlots.add(slotKey);
        const monthKey = getCurrentMonthKey(now);
        try {
          await runMonthEndClosingJob(monthKey, { reason: `month-end-23:${String(ist.minute).padStart(2, '0')}-ist` });
        } catch (err) {
          logger.error({ err: err.message, monthKey }, '❌ [CLOSING-CRON] Month-end job failed');
        }
      }
    }

    // 1st of every month at 06:00 IST reconciliation for previous closed month
    if (ist.day === 1 && ist.hour === 6 && ist.minute === 0) {
      const slotKey = `${dateStamp}-06:00`;
      if (!triggeredSlots.has(slotKey)) {
        triggeredSlots.add(slotKey);
        const prevMonthKey = getPreviousMonthKey(now);
        try {
          await runMonthEndClosingJob(prevMonthKey, { reason: 'next-month-06:00-ist-reconcile' });
        } catch (err) {
          logger.error({ err: err.message, monthKey: prevMonthKey }, '❌ [CLOSING-CRON] 06:00 IST reconcile failed');
        }
      }
    }
  }, 20 * 1000);

  if (typeof schedulerTimer.unref === 'function') schedulerTimer.unref();
  logger.info({}, '⏰ [CLOSING-CRON] Built-in IST scheduler initialized (23:58 & 23:59 IST month-end + 06:00 IST reconcile).');
}


function stopClosingCronJobs() {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
    logger.info("?? [CLOSING-CRON] Scheduler stopped cleanly.");
  }
}

module.exports = {
  initClosingCronJobs,
  stopClosingCronJobs,
  runMonthEndClosingJob,
  runSmartReportSyncAllRoots,
  syncSingleRootSnapshot,
  getCurrentMonthKey,
  getPreviousMonthKey
};