'use strict';

let models = {};
try {
  models = require('../models');
} catch (e) {
  console.warn('[ALERT SERVICE MODEL WARN]:', e.message);
}

const { sequelize, RcmIdentity, DownlineNode } = models;

let socketService = null;
try {
  socketService = require('./socketService');
} catch {}

const round2 = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

const getIstMonthKey = (dateInput = new Date()) => {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) {
    const fallback = new Date(Date.now() + 19800000);
    return String(fallback.getUTCFullYear()) + String(fallback.getUTCMonth() + 1).padStart(2, '0');
  }
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit'
    }).formatToParts(d);
    const y = parts.find((p) => p.type === 'year')?.value;
    const m = parts.find((p) => p.type === 'month')?.value;
    if (y && m) return `${y}${m}`;
  } catch {}
  const ist = new Date(d.getTime() + 19800000);
  return String(ist.getUTCFullYear()) + String(ist.getUTCMonth() + 1).padStart(2, '0');
};

const getCurrentMonthKey = () => getIstMonthKey(new Date());

const isTidbRetryableError = (err) => {
  if (!err) return false;
  const code = Number(err?.parent?.errno || err?.original?.errno || err?.errno || 0);
  const msg = String(err?.message || '');
  return (
    code === 1213 ||
    code === 1205 ||
    code === 9007 ||
    code === 8028 ||
    /write conflict|deadlock|lock wait timeout|try restarting transaction|information schema is changed/i.test(msg)
  );
};

async function runWithTidbRetry(fn, maxAttempts = 3) {
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (!isTidbRetryableError(err) || attempt >= maxAttempts) throw err;
      const delayMs = 60 * attempt + Math.floor(Math.random() * 50);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

let schemaReadyPromise = null;

async function tableExists(tableName) {
  const [rows] = await sequelize.query(
    `SELECT 1 AS ok
     FROM INFORMATION_SCHEMA.TABLES
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :tableName
     LIMIT 1`,
    { replacements: { tableName } }
  ).catch(() => [[]]);
  return Array.isArray(rows) && rows.length > 0;
}

async function getTableColumnsInfo(tableName) {
  const [rows] = await sequelize.query(
    `SELECT COLUMN_NAME AS col, DATA_TYPE AS dtype, CHARACTER_MAXIMUM_LENGTH AS maxLen
     FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :tableName`,
    { replacements: { tableName } }
  ).catch(() => [[]]);
  const map = new Map();
  for (const r of rows || []) {
    map.set(String(r.col).toLowerCase(), {
      dtype: String(r.dtype || '').toLowerCase(),
      maxLen: Number(r.maxLen || 0)
    });
  }
  return map;
}

async function addColumnIfMissing(tableName, existingCols, colName, ddlFragment) {
  if (existingCols.has(colName.toLowerCase())) return;
  await sequelize.query(`ALTER TABLE ${tableName} ADD COLUMN ${ddlFragment}`).catch((err) => {
    if (!/duplicate column/i.test(String(err?.message || ''))) {
      console.warn(`[rcmAlertService] Column add warning (${tableName}.${colName}):`, err.message);
    }
  });
}

async function ensureLifelineUpgradeSchema() {
  if (!sequelize) return false;
  if (schemaReadyPromise) return schemaReadyPromise;

  schemaReadyPromise = (async () => {
    try {
      await sequelize.query([
        'CREATE TABLE IF NOT EXISTS rcm_group_alerts (',
        '  id BIGINT AUTO_INCREMENT PRIMARY KEY,',
        '  owner_id BIGINT NOT NULL,',
        '  month_key CHAR(6) NOT NULL,',
        '  alert_key VARCHAR(140) NOT NULL,',
        '  alert_type VARCHAR(24) NOT NULL,',
        '  buyer_id BIGINT NOT NULL,',
        '  buyer_name VARCHAR(255) NULL,',
        '  leg VARCHAR(24) NULL,',
        '  level SMALLINT NOT NULL DEFAULT 0,',
        '  pv DECIMAL(14,2) NOT NULL DEFAULT 0,',
        '  prev_pv DECIMAL(14,2) NOT NULL DEFAULT 0,',
        '  added_pv DECIMAL(14,2) NOT NULL DEFAULT 0,',
        '  amt DECIMAL(14,2) NOT NULL DEFAULT 0,',
        '  purchase_no INT NOT NULL DEFAULT 1,',
        '  is_reactivation TINYINT NOT NULL DEFAULT 0,',
        '  prev_state VARCHAR(16) NULL,',
        '  new_state VARCHAR(16) NULL,',
        '  message VARCHAR(500) NULL,',
        '  sponsor_id BIGINT NULL,',
        '  sponsor_name VARCHAR(255) NULL,',
        '  parent_id BIGINT NULL,',
        '  parent_name VARCHAR(255) NULL,',
        '  join_date VARCHAR(40) NULL,',
        '  district VARCHAR(120) NULL,',
        '  is_read TINYINT NOT NULL DEFAULT 0,',
        '  detected_at DATETIME(3) NULL,',
        '  created_at DATETIME(3) NOT NULL,',
        '  UNIQUE KEY uq_owner_alert (owner_id, alert_key),',
        '  KEY idx_owner_created (owner_id, created_at),',
        '  KEY idx_owner_unread_react (owner_id, is_read, is_reactivation, created_at)',
        ')'
      ].join('\n'));

      const alertCols = await getTableColumnsInfo('rcm_group_alerts');
      await addColumnIfMissing('rcm_group_alerts', alertCols, 'purchase_no', 'purchase_no INT NOT NULL DEFAULT 1');
      await addColumnIfMissing('rcm_group_alerts', alertCols, 'is_reactivation', 'is_reactivation TINYINT NOT NULL DEFAULT 0');
      await addColumnIfMissing('rcm_group_alerts', alertCols, 'prev_state', 'prev_state VARCHAR(16) NULL');
      await addColumnIfMissing('rcm_group_alerts', alertCols, 'new_state', 'new_state VARCHAR(16) NULL');
      await addColumnIfMissing('rcm_group_alerts', alertCols, 'message', 'message VARCHAR(500) NULL');
      await addColumnIfMissing('rcm_group_alerts', alertCols, 'detected_at', 'detected_at DATETIME(3) NULL');

      await sequelize.query([
        'CREATE TABLE IF NOT EXISTS rcm_branch_ckpt (',
        '  owner_id BIGINT NOT NULL,',
        '  month_key CHAR(6) NOT NULL,',
        '  node_id BIGINT NOT NULL,',
        '  group_pv DECIMAL(14,2) NOT NULL DEFAULT 0,',
        '  member_cnt INT NOT NULL DEFAULT 0,',
        '  committed_at DATETIME(3) NOT NULL,',
        '  PRIMARY KEY (owner_id, month_key, node_id),',
        '  KEY idx_owner_month_committed (owner_id, month_key, committed_at)',
        ')'
      ].join('\n'));

      await sequelize.query([
        'CREATE TABLE IF NOT EXISTS rcm_member_state (',
        '  owner_id BIGINT NOT NULL,',
        '  month_key CHAR(6) NOT NULL,',
        '  buyer_id BIGINT NOT NULL,',
        '  last_pv DECIMAL(14,2) NOT NULL DEFAULT 0,',
        '  last_amt DECIMAL(14,2) NOT NULL DEFAULT 0,',
        '  last_state VARCHAR(16) NOT NULL DEFAULT \'I\',',
        '  purchase_count INT NOT NULL DEFAULT 0,',
        '  first_purchase_at DATETIME(3) NULL,',
        '  last_purchase_at DATETIME(3) NULL,',
        '  reactivated_at DATETIME(3) NULL,',
        '  updated_at DATETIME(3) NOT NULL,',
        '  PRIMARY KEY (owner_id, month_key, buyer_id),',
        '  KEY idx_owner_month_state (owner_id, month_key, last_state),',
        '  KEY idx_owner_month_updated (owner_id, month_key, updated_at)',
        ')'
      ].join('\n'));

      await sequelize.query([
        'CREATE TABLE IF NOT EXISTS rcm_owner_sync_meta (',
        '  owner_id BIGINT NOT NULL PRIMARY KEY,',
        '  baseline_seeded_at DATETIME(3) NULL,',
        '  alerts_enabled_at DATETIME(3) NULL,',
        '  last_fast_sync_at DATETIME(3) NULL,',
        '  last_full_sync_at DATETIME(3) NULL,',
        '  updated_at DATETIME(3) NOT NULL',
        ')'
      ].join('\n'));

      if (await tableExists('rcm_active_view')) {
        const avCols = await getTableColumnsInfo('rcm_active_view');
        const legInfo = avCols.get('leg');
        if (legInfo && legInfo.maxLen > 0 && legInfo.maxLen < 8) {
          await sequelize.query('ALTER TABLE rcm_active_view MODIFY COLUMN leg CHAR(8) NULL').catch(() => {});
        }
        await addColumnIfMissing('rcm_active_view', avCols, 'member_state', 'member_state VARCHAR(16) NOT NULL DEFAULT \'A\'');
        await addColumnIfMissing('rcm_active_view', avCols, 'purchase_count', 'purchase_count INT NOT NULL DEFAULT 1');
        await addColumnIfMissing('rcm_active_view', avCols, 'prev_pv', 'prev_pv DECIMAL(14,2) NOT NULL DEFAULT 0');
        await addColumnIfMissing('rcm_active_view', avCols, 'last_added_pv', 'last_added_pv DECIMAL(14,2) NOT NULL DEFAULT 0');
        await addColumnIfMissing('rcm_active_view', avCols, 'first_purchase_at', 'first_purchase_at DATETIME(3) NULL');
        await addColumnIfMissing('rcm_active_view', avCols, 'last_purchase_at', 'last_purchase_at DATETIME(3) NULL');
        await addColumnIfMissing('rcm_active_view', avCols, 'reactivated', 'reactivated TINYINT NOT NULL DEFAULT 0');
      }

      return true;
    } catch (err) {
      schemaReadyPromise = null;
      console.warn('[rcmAlertService] Schema init warning:', err.message);
      return false;
    }
  })();

  return schemaReadyPromise;
}

async function ensureAlertsTable() {
  return ensureLifelineUpgradeSchema();
}

if (sequelize) {
  setImmediate(() => {
    ensureLifelineUpgradeSchema().catch(() => {});
  });
}

const ownerMetaCache = new Map();
const OWNER_META_TTL_MS = 20 * 1000;

async function getOwnerSyncMeta(ownerId, { bypassCache = false } = {}) {
  if (!sequelize) return null;
  const owner = Number(ownerId);
  if (!owner) return null;

  const cached = ownerMetaCache.get(owner);
  if (!bypassCache && cached && Date.now() - cached.at < OWNER_META_TTL_MS) {
    return cached.value;
  }

  await ensureLifelineUpgradeSchema();
  const [rows] = await sequelize.query(
    'SELECT * FROM rcm_owner_sync_meta WHERE owner_id = :owner LIMIT 1',
    { replacements: { owner } }
  ).catch(() => [[]]);

  const row = Array.isArray(rows) && rows[0] ? rows[0] : null;
  ownerMetaCache.set(owner, { at: Date.now(), value: row });
  return row;
}

async function isOwnerAlertsEnabled(ownerId) {
  const meta = await getOwnerSyncMeta(ownerId);
  return Boolean(meta && meta.alerts_enabled_at);
}

async function markOwnerBaselineSeeded(ownerId, { enableAlerts = true } = {}) {
  if (!sequelize) return false;
  const owner = Number(ownerId);
  if (!owner) return false;

  await ensureLifelineUpgradeSchema();
  const now = new Date();
  await sequelize.query(
    `INSERT INTO rcm_owner_sync_meta
       (owner_id, baseline_seeded_at, alerts_enabled_at, last_full_sync_at, updated_at)
     VALUES
       (:owner, :now, :alertsAt, :now, :now)
     ON DUPLICATE KEY UPDATE
       baseline_seeded_at = COALESCE(baseline_seeded_at, VALUES(baseline_seeded_at)),
       alerts_enabled_at = COALESCE(alerts_enabled_at, VALUES(alerts_enabled_at)),
       last_full_sync_at = VALUES(last_full_sync_at),
       updated_at = VALUES(updated_at)`,
    {
      replacements: {
        owner,
        now,
        alertsAt: enableAlerts ? now : null
      }
    }
  ).catch(() => {});

  ownerMetaCache.delete(owner);
  return true;
}

async function touchOwnerSyncTimestamp(ownerId, mode = 'fast') {
  if (!sequelize) return;
  const owner = Number(ownerId);
  if (!owner) return;
  const now = new Date();
  const col = mode === 'full' ? 'last_full_sync_at' : 'last_fast_sync_at';
  await sequelize.query(
    `INSERT INTO rcm_owner_sync_meta (owner_id, ${col}, updated_at)
     VALUES (:owner, :now, :now)
     ON DUPLICATE KEY UPDATE ${col} = VALUES(${col}), updated_at = VALUES(updated_at)`,
    { replacements: { owner, now } }
  ).catch(() => {});
}

async function resolvePersonDetails(buyerId, parentId, sponsorId) {
  const ids = [buyerId, parentId, sponsorId]
    .map((x) => Number(x))
    .filter((n) => Number.isFinite(n) && n > 0);

  const idMap = new Map();
  const nodeMap = new Map();

  if (ids.length > 0 && RcmIdentity) {
    const rows = await RcmIdentity.findAll({
      where: { buyer_id: ids },
      attributes: ['buyer_id', 'name', 'sponsor_id', 'sponsor_name', 'join_date', 'district'],
      raw: true
    }).catch(() => []);
    for (const r of rows) idMap.set(Number(r.buyer_id), r);
  }

  if (ids.length > 0 && DownlineNode) {
    const nRows = await DownlineNode.findAll({
      where: { buyer_id: ids },
      attributes: ['buyer_id', 'name', 'parent_id', 'leg_type', 'level'],
      raw: true
    }).catch(() => []);
    for (const r of nRows) nodeMap.set(Number(r.buyer_id), r);
  }

  return { idMap, nodeMap };
}

async function insertAlertRowTx(row, transaction = null) {
  const now = row.detected_at instanceof Date ? row.detected_at : new Date();
  const sql = [
    'INSERT IGNORE INTO rcm_group_alerts',
    '  (owner_id, month_key, alert_key, alert_type, buyer_id, buyer_name, leg, level,',
    '   pv, prev_pv, added_pv, amt, purchase_no, is_reactivation, prev_state, new_state,',
    '   message, sponsor_id, sponsor_name, parent_id, parent_name,',
    '   join_date, district, is_read, detected_at, created_at)',
    'VALUES',
    '  (:owner_id, :month_key, :alert_key, :alert_type, :buyer_id, :buyer_name, :leg, :level,',
    '   :pv, :prev_pv, :added_pv, :amt, :purchase_no, :is_reactivation, :prev_state, :new_state,',
    '   :message, :sponsor_id, :sponsor_name, :parent_id, :parent_name,',
    '   :join_date, :district, 0, :detected_at, :created_at)'
  ].join('\n');

  const [res] = await sequelize.query(sql, {
    transaction,
    replacements: {
      owner_id: Number(row.owner_id),
      month_key: String(row.month_key || getCurrentMonthKey()).slice(0, 6),
      alert_key: String(row.alert_key).slice(0, 140),
      alert_type: String(row.alert_type).slice(0, 24),
      buyer_id: Number(row.buyer_id),
      buyer_name: row.buyer_name ? String(row.buyer_name).slice(0, 255) : null,
      leg: row.leg ? String(row.leg).slice(0, 24) : null,
      level: Number(row.level || 0),
      pv: round2(row.pv || 0),
      prev_pv: round2(row.prev_pv || 0),
      added_pv: round2(row.added_pv || 0),
      amt: round2(row.amt || 0),
      purchase_no: Math.max(1, Number(row.purchase_no || 1)),
      is_reactivation: row.is_reactivation ? 1 : 0,
      prev_state: row.prev_state ? String(row.prev_state).slice(0, 16) : null,
      new_state: row.new_state ? String(row.new_state).slice(0, 16) : null,
      message: row.message ? String(row.message).slice(0, 500) : null,
      sponsor_id: row.sponsor_id ? Number(row.sponsor_id) : null,
      sponsor_name: row.sponsor_name ? String(row.sponsor_name).slice(0, 255) : null,
      parent_id: row.parent_id ? Number(row.parent_id) : null,
      parent_name: row.parent_name ? String(row.parent_name).slice(0, 255) : null,
      join_date: row.join_date ? String(row.join_date).slice(0, 40) : null,
      district: row.district ? String(row.district).slice(0, 120) : null,
      detected_at: now,
      created_at: now
    }
  });

  const affected = Number(res?.affectedRows ?? res ?? 0);
  if (affected <= 0) return null;

  return {
    id: String(row.buyer_id) + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    alert_key: row.alert_key,
    alert_type: row.alert_type,
    owner_id: Number(row.owner_id),
    month_key: String(row.month_key || getCurrentMonthKey()).slice(0, 6),
    buyer_id: Number(row.buyer_id),
    buyer_name: row.buyer_name || ('Associate #' + row.buyer_id),
    leg: row.leg || '',
    level: Number(row.level || 0),
    pv: round2(row.pv || 0),
    prev_pv: round2(row.prev_pv || 0),
    added_pv: round2(row.added_pv || 0),
    amt: round2(row.amt || 0),
    purchase_no: Math.max(1, Number(row.purchase_no || 1)),
    is_reactivation: row.is_reactivation ? 1 : 0,
    prev_state: row.prev_state || null,
    new_state: row.new_state || null,
    message: row.message || null,
    sponsor_id: row.sponsor_id ? Number(row.sponsor_id) : null,
    sponsor_name: row.sponsor_name || null,
    parent_id: row.parent_id ? Number(row.parent_id) : null,
    parent_name: row.parent_name || null,
    join_date: row.join_date || null,
    district: row.district || '',
    is_read: 0,
    detected_at: now.toISOString(),
    created_at: now.toISOString()
  };
}

function emitCreatedAlerts(ownerId, alerts) {
  if (!Array.isArray(alerts) || alerts.length === 0) return;
  if (socketService && typeof socketService.emitToBuyer === 'function') {
    for (const alert of alerts) {
      socketService.emitToBuyer(Number(ownerId), 'lifelines:alert', alert);
    }
  }
}

async function recordMemberEvent({
  ownerId,
  buyerId,
  buyerName = '',
  leg = '',
  level = 0,
  newPv = 0,
  newAmt = 0,
  prevPv = null,
  prevState = null,
  isTerminated = false,
  isNewJoining = false,
  silentMode = null,
  sponsorId = null,
  sponsorName = '',
  parentId = null,
  parentName = '',
  joinDate = '',
  district = '',
  monthKey = ''
}) {
  try {
    if (!sequelize) return { alerts: [], state: null };
    const owner = Number(ownerId);
    const member = Number(buyerId);
    if (!owner || !member || owner === member) return { alerts: [], state: null };

    await ensureLifelineUpgradeSchema();

    const mKey = String(monthKey || getCurrentMonthKey()).replace(/\D/g, '').slice(0, 6) || getCurrentMonthKey();
    const cleanNewPv = round2(newPv);
    const cleanNewAmt = round2(newAmt);
    const fallbackPrevPv = prevPv !== null && prevPv !== undefined ? round2(prevPv) : null;

    const effectiveSilent = silentMode !== null && silentMode !== undefined
      ? Boolean(silentMode)
      : !(await isOwnerAlertsEnabled(owner));

    const needsLookup =
      !effectiveSilent &&
      (!buyerName ||
        !district ||
        (isNewJoining && ((!sponsorName && sponsorId) || (!parentName && parentId) || !joinDate)));

    let resolvedName = buyerName;
    let resolvedDistrict = district;
    let resolvedSponsorId = sponsorId ? Number(sponsorId) : null;
    let resolvedSponsorName = sponsorName || '';
    let resolvedParentId = parentId ? Number(parentId) : null;
    let resolvedParentName = parentName || '';
    let resolvedJoinDate = joinDate || '';
    let resolvedLeg = leg || '';
    let resolvedLevel = Number(level || 0);

    if (needsLookup) {
      const { idMap, nodeMap } = await resolvePersonDetails(member, resolvedParentId, resolvedSponsorId);
      const selfId = idMap.get(member) || {};
      const selfNode = nodeMap.get(member) || {};

      if (!resolvedName) resolvedName = selfId.name || selfNode.name || ('Associate #' + member);
      if (!resolvedDistrict) resolvedDistrict = selfId.district || '';
      if (!resolvedJoinDate) resolvedJoinDate = selfId.join_date || '';
      if (!resolvedSponsorId && selfId.sponsor_id) resolvedSponsorId = Number(selfId.sponsor_id);
      if (!resolvedSponsorName && selfId.sponsor_name) resolvedSponsorName = selfId.sponsor_name;
      if (!resolvedParentId && selfNode.parent_id) resolvedParentId = Number(selfNode.parent_id);
      if (!resolvedLeg && selfNode.leg_type) resolvedLeg = selfNode.leg_type;
      if (!resolvedLevel && selfNode.level) resolvedLevel = Number(selfNode.level);

      if (resolvedSponsorId && !resolvedSponsorName) {
        const spInfo = idMap.get(resolvedSponsorId) || nodeMap.get(resolvedSponsorId);
        if (spInfo && spInfo.name) resolvedSponsorName = spInfo.name;
      }
      if (resolvedParentId && !resolvedParentName) {
        const prInfo = idMap.get(resolvedParentId) || nodeMap.get(resolvedParentId);
        if (prInfo && prInfo.name) resolvedParentName = prInfo.name;
      }
    }

    const legFormatted = resolvedLeg
      ? (/^leg\s/i.test(resolvedLeg) ? resolvedLeg : ('Leg ' + String(resolvedLeg).toUpperCase()))
      : '';

    const result = await runWithTidbRetry(async () => {
      return sequelize.transaction(async (t) => {
        const now = new Date();
        const [stateRows] = await sequelize.query(
          `SELECT * FROM rcm_member_state
           WHERE owner_id = :owner AND month_key = :mKey AND buyer_id = :member
           FOR UPDATE`,
          { transaction: t, replacements: { owner, mKey, member } }
        );

        const existing = Array.isArray(stateRows) && stateRows[0] ? stateRows[0] : null;
        const priorPv = existing
          ? round2(existing.last_pv)
          : (fallbackPrevPv !== null ? fallbackPrevPv : 0);

        const normalizedHintState = prevState
          ? String(prevState).trim().toUpperCase().slice(0, 1)
          : null;

        const priorState = existing
          ? String(existing.last_state || 'I').toUpperCase()
          : (normalizedHintState || (isTerminated ? 'T' : (priorPv > 0.05 ? 'A' : 'I')));

        const nextState = cleanNewPv > 0.05 ? 'A' : (isTerminated ? 'T' : 'I');
        const priorPurchaseCount = existing
          ? Number(existing.purchase_count || 0)
          : (priorPv > 0.05 ? 1 : 0);

        let nextPurchaseCount = priorPurchaseCount;
        let firstPurchaseAt = existing?.first_purchase_at ? new Date(existing.first_purchase_at) : null;
        let lastPurchaseAt = existing?.last_purchase_at ? new Date(existing.last_purchase_at) : null;
        let reactivatedAt = existing?.reactivated_at ? new Date(existing.reactivated_at) : null;

        const createdAlerts = [];
        const wasTerminated = priorState === 'T' || (Boolean(isTerminated) && priorPv <= 0.05);
        const canReactivate =
          cleanNewPv > 0.05 &&
          wasTerminated &&
          !reactivatedAt &&
          (priorState === 'T' || (Boolean(isTerminated) && !existing));

        if (!effectiveSilent && isNewJoining) {
          const joinAlert = await insertAlertRowTx({
            owner_id: owner,
            month_key: mKey,
            alert_key: `${mKey}|${member}|NEW_JOINING`,
            alert_type: 'NEW_JOINING',
            buyer_id: member,
            buyer_name: resolvedName || ('Associate #' + member),
            leg: legFormatted,
            level: resolvedLevel,
            pv: cleanNewPv,
            prev_pv: 0,
            added_pv: cleanNewPv,
            amt: cleanNewAmt,
            purchase_no: cleanNewPv > 0.05 ? 1 : 0,
            is_reactivation: 0,
            prev_state: null,
            new_state: nextState,
            message: `${resolvedName || ('Associate #' + member)} joined in ${legFormatted || 'your network'}`,
            sponsor_id: resolvedSponsorId,
            sponsor_name: resolvedSponsorName || (resolvedSponsorId ? ('Associate #' + resolvedSponsorId) : null),
            parent_id: resolvedParentId,
            parent_name: resolvedParentName || (resolvedParentId ? ('Associate #' + resolvedParentId) : null),
            join_date: resolvedJoinDate || null,
            district: resolvedDistrict,
            detected_at: now
          }, t);
          if (joinAlert) createdAlerts.push(joinAlert);
        }

        const shouldEvaluatePurchase =
          cleanNewPv > 0.05 &&
          (existing !== null || fallbackPrevPv !== null || canReactivate);

        if (shouldEvaluatePurchase) {
          if (canReactivate) {
            const added = round2(Math.max(0, cleanNewPv - priorPv));
            nextPurchaseCount = Math.max(1, priorPurchaseCount + (added > 0.05 ? 1 : 0));
            if (!firstPurchaseAt) firstPurchaseAt = now;
            lastPurchaseAt = now;
            reactivatedAt = now;

            if (!effectiveSilent) {
              const reactMsg = priorPv > 0.05
                ? `Reactivated from Terminated! Previous ${priorPv} PV + ${added} PV (Purchase #${nextPurchaseCount}) = Total ${cleanNewPv} PV`
                : `Reactivated from Terminated! Purchased ${cleanNewPv} PV (₹${cleanNewAmt})`;

              const reactAlert = await insertAlertRowTx({
                owner_id: owner,
                month_key: mKey,
                alert_key: `${mKey}|${member}|REACTIVATED`,
                alert_type: 'REACTIVATED',
                buyer_id: member,
                buyer_name: resolvedName || ('Associate #' + member),
                leg: legFormatted,
                level: resolvedLevel,
                pv: cleanNewPv,
                prev_pv: priorPv,
                added_pv: added > 0.05 ? added : cleanNewPv,
                amt: cleanNewAmt,
                purchase_no: nextPurchaseCount,
                is_reactivation: 1,
                prev_state: 'T',
                new_state: 'A',
                message: reactMsg,
                sponsor_id: resolvedSponsorId,
                sponsor_name: resolvedSponsorName || null,
                parent_id: resolvedParentId,
                parent_name: resolvedParentName || null,
                district: resolvedDistrict,
                detected_at: now
              }, t);
              if (reactAlert) createdAlerts.push(reactAlert);
            }
          } else if (priorPv <= 0.05) {
            nextPurchaseCount = Math.max(1, priorPurchaseCount + 1);
            if (!firstPurchaseAt) firstPurchaseAt = now;
            lastPurchaseAt = now;

            if (!effectiveSilent) {
              const newBill = await insertAlertRowTx({
                owner_id: owner,
                month_key: mKey,
                alert_key: `${mKey}|${member}|NEW_BILL|${nextPurchaseCount}`,
                alert_type: 'NEW_BILL',
                buyer_id: member,
                buyer_name: resolvedName || ('Associate #' + member),
                leg: legFormatted,
                level: resolvedLevel,
                pv: cleanNewPv,
                prev_pv: 0,
                added_pv: cleanNewPv,
                amt: cleanNewAmt,
                purchase_no: nextPurchaseCount,
                is_reactivation: 0,
                prev_state: priorState,
                new_state: 'A',
                message: `First purchase this month: ${cleanNewPv} PV (₹${cleanNewAmt})`,
                sponsor_id: resolvedSponsorId,
                sponsor_name: resolvedSponsorName || null,
                parent_id: resolvedParentId,
                parent_name: resolvedParentName || null,
                district: resolvedDistrict,
                detected_at: now
              }, t);
              if (newBill) createdAlerts.push(newBill);
            }
          } else if (cleanNewPv > priorPv + 0.05) {
            const added = round2(cleanNewPv - priorPv);
            nextPurchaseCount = Math.max(2, priorPurchaseCount + 1);
            if (!firstPurchaseAt) firstPurchaseAt = now;
            lastPurchaseAt = now;

            if (!effectiveSilent) {
              const repMsg = `Previous ${priorPv} PV + ${added} PV (Purchase #${nextPurchaseCount}) = Total ${cleanNewPv} PV`;
              const repBill = await insertAlertRowTx({
                owner_id: owner,
                month_key: mKey,
                alert_key: `${mKey}|${member}|REPEAT_BILL|${nextPurchaseCount}|${Math.round(cleanNewPv * 100)}`,
                alert_type: 'REPEAT_BILL',
                buyer_id: member,
                buyer_name: resolvedName || ('Associate #' + member),
                leg: legFormatted,
                level: resolvedLevel,
                pv: cleanNewPv,
                prev_pv: priorPv,
                added_pv: added,
                amt: cleanNewAmt,
                purchase_no: nextPurchaseCount,
                is_reactivation: 0,
                prev_state: priorState,
                new_state: 'A',
                message: repMsg,
                sponsor_id: resolvedSponsorId,
                sponsor_name: resolvedSponsorName || null,
                parent_id: resolvedParentId,
                parent_name: resolvedParentName || null,
                district: resolvedDistrict,
                detected_at: now
              }, t);
              if (repBill) createdAlerts.push(repBill);
            }
          }
        } else if (cleanNewPv > 0.05 && nextPurchaseCount === 0) {
          nextPurchaseCount = 1;
          if (!firstPurchaseAt) firstPurchaseAt = now;
          if (!lastPurchaseAt) lastPurchaseAt = now;
        }

        await sequelize.query(
          `INSERT INTO rcm_member_state
             (owner_id, month_key, buyer_id, last_pv, last_amt, last_state, purchase_count,
              first_purchase_at, last_purchase_at, reactivated_at, updated_at)
           VALUES
             (:owner, :mKey, :member, :lastPv, :lastAmt, :lastState, :purchaseCount,
              :firstPurchaseAt, :lastPurchaseAt, :reactivatedAt, :now)
           ON DUPLICATE KEY UPDATE
             last_pv = VALUES(last_pv),
             last_amt = VALUES(last_amt),
             last_state = VALUES(last_state),
             purchase_count = VALUES(purchase_count),
             first_purchase_at = COALESCE(first_purchase_at, VALUES(first_purchase_at)),
             last_purchase_at = COALESCE(VALUES(last_purchase_at), last_purchase_at),
             reactivated_at = COALESCE(reactivated_at, VALUES(reactivated_at)),
             updated_at = VALUES(updated_at)`,
          {
            transaction: t,
            replacements: {
              owner,
              mKey,
              member,
              lastPv: cleanNewPv,
              lastAmt: cleanNewAmt,
              lastState: nextState,
              purchaseCount: nextPurchaseCount,
              firstPurchaseAt,
              lastPurchaseAt,
              reactivatedAt,
              now
            }
          }
        );

        return {
          alerts: createdAlerts,
          state: {
            owner_id: owner,
            month_key: mKey,
            buyer_id: member,
            prev_pv: priorPv,
            last_pv: cleanNewPv,
            last_amt: cleanNewAmt,
            prev_state: priorState,
            last_state: nextState,
            purchase_count: nextPurchaseCount,
            first_purchase_at: firstPurchaseAt,
            last_purchase_at: lastPurchaseAt,
            reactivated: Boolean(reactivatedAt)
          }
        };
      });
    });

    emitCreatedAlerts(owner, result.alerts);
    return result;
  } catch (err) {
    console.warn('[recordMemberEvent WARN]:', err.message);
    return { alerts: [], state: null };
  }
}

async function processMemberAlertDelta(params) {
  const res = await recordMemberEvent(params);
  return res.alerts || [];
}

async function getAlertsForOwner(ownerId, { type = 'ALL', limit = 120 } = {}) {
  if (!sequelize) return { alerts: [], unreadCount: 0, reactivationUnreadCount: 0 };
  const ok = await ensureLifelineUpgradeSchema();
  if (!ok) return { alerts: [], unreadCount: 0, reactivationUnreadCount: 0 };

  const owner = Number(ownerId);
  const cleanLimit = Math.min(Math.max(Number(limit) || 120, 1), 250);
  const cleanType = String(type || 'ALL').trim().toUpperCase();
  const hasTypeFilter = ['NEW_BILL', 'REPEAT_BILL', 'NEW_JOINING', 'REACTIVATED'].includes(cleanType);

  const sql =
    'SELECT * FROM rcm_group_alerts WHERE owner_id = :owner ' +
    (hasTypeFilter ? 'AND alert_type = :type ' : '') +
    "ORDER BY (is_read = 0 AND (is_reactivation = 1 OR alert_type = 'REACTIVATED')) DESC, created_at DESC LIMIT :limit";

  const [rows] = await sequelize.query(sql, {
    replacements: {
      owner,
      ...(hasTypeFilter ? { type: cleanType } : {}),
      limit: cleanLimit
    }
  }).catch(() => [[]]);

  const [cntRows] = await sequelize.query(
    `SELECT
       COUNT(*) AS unread,
       SUM(CASE WHEN is_reactivation = 1 OR alert_type = 'REACTIVATED' THEN 1 ELSE 0 END) AS reactUnread
     FROM rcm_group_alerts
     WHERE owner_id = :owner AND is_read = 0`,
    { replacements: { owner } }
  ).catch(() => [[{ unread: 0, reactUnread: 0 }]]);

  const unreadCount = Number((cntRows && cntRows[0] && cntRows[0].unread) || 0);
  const reactivationUnreadCount = Number((cntRows && cntRows[0] && cntRows[0].reactUnread) || 0);

  return {
    alerts: Array.isArray(rows) ? rows : [],
    unreadCount,
    reactivationUnreadCount
  };
}

async function markAlertsRead(ownerId, alertIds = null) {
  if (!sequelize) return false;
  const ok = await ensureLifelineUpgradeSchema();
  if (!ok) return false;

  const owner = Number(ownerId);
  if (Array.isArray(alertIds) && alertIds.length > 0) {
    const cleanIds = alertIds.map((id) => Number(id)).filter((n) => Number.isFinite(n) && n > 0);
    if (cleanIds.length === 0) return true;
    await sequelize.query(
      'UPDATE rcm_group_alerts SET is_read = 1 WHERE owner_id = :owner AND id IN (:ids)',
      { replacements: { owner, ids: cleanIds } }
    ).catch(() => {});
  } else {
    await sequelize.query(
      'UPDATE rcm_group_alerts SET is_read = 1 WHERE owner_id = :owner AND is_read = 0',
      { replacements: { owner } }
    ).catch(() => {});
  }
  return true;
}

async function clearAlertsForOwner(ownerId) {
  if (!sequelize) return false;
  const ok = await ensureLifelineUpgradeSchema();
  if (!ok) return false;

  await sequelize.query(
    'DELETE FROM rcm_group_alerts WHERE owner_id = :owner',
    { replacements: { owner: Number(ownerId) } }
  ).catch(() => {});
  return true;
}

async function syncCurrentMonthJoiningAlerts(ownerId, monthKey = null) {
  try {
    if (!DownlineNode || !RcmIdentity) return 0;
    const owner = Number(ownerId);
    if (!(await isOwnerAlertsEnabled(owner))) return 0;

    const mKey = String(monthKey || getCurrentMonthKey()).slice(0, 6);
    const yyyy = mKey.slice(0, 4);
    const mm = mKey.slice(4, 6);
    const monthPrefix = yyyy + '-' + mm;
    const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const monShort = monthNames[Math.max(0, Number(mm) - 1)] || '';

    const nodes = await DownlineNode.findAll({
      where: { root_buyer_id: owner },
      attributes: ['buyer_id', 'name', 'parent_id', 'leg_type', 'level', 'self_pv', 'repurchase_amt', 'is_baseline'],
      raw: true
    }).catch(() => []);
    if (!nodes || nodes.length === 0) return 0;

    const nodeById = new Map();
    const ids = [];
    for (const n of nodes) {
      const idNum = Number(n.buyer_id);
      nodeById.set(idNum, n);
      if (idNum !== owner) ids.push(idNum);
    }
    if (ids.length === 0) return 0;

    const idRows = await RcmIdentity.findAll({
      where: { buyer_id: ids },
      attributes: ['buyer_id', 'name', 'sponsor_id', 'sponsor_name', 'join_date', 'district'],
      raw: true
    }).catch(() => []);

    let createdCount = 0;
    for (const idr of idRows) {
      const rawDate = String(idr.join_date || '').trim();
      const lowDate = rawDate.toLowerCase();
      const n = nodeById.get(Number(idr.buyer_id));
      if (!n) continue;
      const matchesMonth =
        rawDate.startsWith(monthPrefix) ||
        (monShort && lowDate.includes(monShort) && lowDate.includes(yyyy)) ||
        rawDate.includes('/' + mm + '/' + yyyy) ||
        rawDate.includes('-' + mm + '-' + yyyy) ||
        Number(n.is_baseline) === 0;
      if (!matchesMonth) continue;

      const parentNode = n.parent_id ? nodeById.get(Number(n.parent_id)) : null;
      const res = await processMemberAlertDelta({
        ownerId: owner,
        buyerId: idr.buyer_id,
        buyerName: idr.name || n.name || '',
        leg: n.leg_type || '',
        level: Number(n.level || 0),
        newPv: Number(n.self_pv || 0),
        newAmt: Number(n.repurchase_amt || 0),
        prevPv: null,
        isNewJoining: true,
        sponsorId: idr.sponsor_id || n.parent_id || null,
        sponsorName: idr.sponsor_name || '',
        parentId: n.parent_id || null,
        parentName: (parentNode && parentNode.name) || '',
        joinDate: rawDate,
        district: idr.district || '',
        monthKey: mKey
      });
      if (res && res.length > 0) createdCount += res.length;
      if (createdCount >= 40) break;
    }
    return createdCount;
  } catch (err) {
    console.warn('[syncCurrentMonthJoiningAlerts WARN]:', err.message);
    return 0;
  }
}

const treeJoinBackfillAt = new Map();

async function syncJoiningsFromTree(ownerId, tree, monthKey = null) {
  try {
    if (!tree || !tree.nodeMap || !RcmIdentity) return 0;
    const owner = Number(ownerId);
    if (!(await isOwnerAlertsEnabled(owner))) return 0;

    const lastAt = treeJoinBackfillAt.get(owner) || 0;
    if (Date.now() - lastAt < 60 * 1000) return 0;
    treeJoinBackfillAt.set(owner, Date.now());

    const mKey = String(monthKey || getCurrentMonthKey()).slice(0, 6);
    const yyyy = mKey.slice(0, 4);
    const mm = mKey.slice(4, 6);
    const monthPrefix = yyyy + '-' + mm;
    const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const monShort = monthNames[Math.max(0, Number(mm) - 1)] || '';

    const ids = [];
    for (const node of tree.nodeMap.values()) {
      const bid = Number(node.buyer_id);
      if (bid && bid !== owner) ids.push(bid);
    }
    if (ids.length === 0) return 0;

    const matched = [];
    const CHUNK = 1500;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const slice = ids.slice(i, i + CHUNK);
      const rows = await RcmIdentity.findAll({
        where: { buyer_id: slice },
        attributes: ['buyer_id', 'name', 'sponsor_id', 'sponsor_name', 'join_date', 'district'],
        raw: true
      }).catch(() => []);
      for (const r of rows) {
        const rawDate = String(r.join_date || '').trim();
        const low = rawDate.toLowerCase();
        const n = tree.nodeMap.get(String(r.buyer_id));
        if (!n) continue;
        const isThisMonth =
          rawDate.startsWith(monthPrefix) ||
          (monShort && low.includes(monShort) && low.includes(yyyy)) ||
          rawDate.includes('/' + mm + '/' + yyyy) ||
          rawDate.includes('-' + mm + '-' + yyyy) ||
          Number(n.is_baseline) === 0;
        if (isThisMonth) matched.push({ idr: r, node: n });
      }
    }

    let created = 0;
    for (const { idr, node } of matched.slice(0, 50)) {
      const parentNode = node.parent_id ? tree.nodeMap.get(String(node.parent_id)) : null;
      const res = await processMemberAlertDelta({
        ownerId: owner,
        buyerId: idr.buyer_id,
        buyerName: idr.name || node.name || '',
        leg: node.leg_type || '',
        level: Number(node.level || node.depth || 0),
        newPv: Number(node.self_pv || 0),
        newAmt: Number(node.repurchase_amt || 0),
        prevPv: null,
        isNewJoining: true,
        sponsorId: idr.sponsor_id || node.parent_id || null,
        sponsorName: idr.sponsor_name || '',
        parentId: node.parent_id || null,
        parentName: (parentNode && parentNode.name) || '',
        joinDate: String(idr.join_date || '').trim(),
        district: idr.district || '',
        monthKey: mKey
      });
      if (res && res.length > 0) created += res.length;
    }
    return created;
  } catch (err) {
    console.warn('[syncJoiningsFromTree WARN]:', err.message);
    return 0;
  }
}

module.exports = {
  getIstMonthKey,
  getCurrentMonthKey,
  ensureLifelineUpgradeSchema,
  ensureAlertsTable,
  getOwnerSyncMeta,
  isOwnerAlertsEnabled,
  markOwnerBaselineSeeded,
  touchOwnerSyncTimestamp,
  recordMemberEvent,
  syncJoiningsFromTree,
  syncCurrentMonthJoiningAlerts,
  processMemberAlertDelta,
  getAlertsForOwner,
  markAlertsRead,
  clearAlertsForOwner
};
