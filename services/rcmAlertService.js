'use strict';
let alertPushHelper = null;
try { alertPushHelper = require('./rcmAlertPushHelper'); } catch (_) {}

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

const getCurrentMonthKey = () => {
  const now = new Date();
  return String(now.getFullYear()) + String(now.getMonth() + 1).padStart(2, '0');
};

let tableReadyPromise = null;

async function ensureAlertsTable() {
  if (!sequelize) return false;
  if (tableReadyPromise) return tableReadyPromise;

  tableReadyPromise = (async () => {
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
        '  sponsor_id BIGINT NULL,',
        '  sponsor_name VARCHAR(255) NULL,',
        '  parent_id BIGINT NULL,',
        '  parent_name VARCHAR(255) NULL,',
        '  join_date VARCHAR(40) NULL,',
        '  district VARCHAR(120) NULL,',
        '  is_read TINYINT NOT NULL DEFAULT 0,',
        '  created_at DATETIME(3) NOT NULL,',
        '  UNIQUE KEY uq_owner_alert (owner_id, alert_key),',
        '  KEY idx_owner_created (owner_id, created_at)',
        ')'
      ].join('\n'));
      return true;
    } catch (err) {
      setTimeout(() => { tableReadyPromise = null; }, 60000);
      console.warn('[rcmAlertService] Table init warning (retrying in 60s):', err.message);
      return false;
    }
  })();

  return tableReadyPromise;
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

async function insertAlertRow(row) {
  if (!sequelize) return null;
  const ok = await ensureAlertsTable();
  if (!ok) return null;

  const now = new Date();
  const sql = [
    'INSERT IGNORE INTO rcm_group_alerts',
    '  (owner_id, month_key, alert_key, alert_type, buyer_id, buyer_name, leg, level,',
    '   pv, prev_pv, added_pv, amt, sponsor_id, sponsor_name, parent_id, parent_name,',
    '   join_date, district, is_read, created_at)',
    'VALUES',
    '  (:owner_id, :month_key, :alert_key, :alert_type, :buyer_id, :buyer_name, :leg, :level,',
    '   :pv, :prev_pv, :added_pv, :amt, :sponsor_id, :sponsor_name, :parent_id, :parent_name,',
    '   :join_date, :district, 0, :created_at)'
  ].join('\n');

  const [res] = await sequelize.query(sql, {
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
      sponsor_id: row.sponsor_id ? Number(row.sponsor_id) : null,
      sponsor_name: row.sponsor_name ? String(row.sponsor_name).slice(0, 255) : null,
      parent_id: row.parent_id ? Number(row.parent_id) : null,
      parent_name: row.parent_name ? String(row.parent_name).slice(0, 255) : null,
      join_date: row.join_date ? String(row.join_date).slice(0, 40) : null,
      district: row.district ? String(row.district).slice(0, 120) : null,
      created_at: now
    }
  }).catch(() => [null]);

  const affected = Number(res?.affectedRows ?? res ?? 0);
  if (affected <= 0) return null;

  const saved = {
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
    sponsor_id: row.sponsor_id ? Number(row.sponsor_id) : null,
    sponsor_name: row.sponsor_name || null,
    parent_id: row.parent_id ? Number(row.parent_id) : null,
    parent_name: row.parent_name || null,
    join_date: row.join_date || null,
    district: row.district || '',
    is_read: 0,
    created_at: now.toISOString()
  };

  if (socketService && typeof socketService.emitToBuyer === 'function') {
    socketService.emitToBuyer(Number(row.owner_id), 'lifelines:alert', saved);
  }
  if (alertPushHelper && typeof alertPushHelper.dispatchAlertPushForRow === 'function') {
    alertPushHelper.dispatchAlertPushForRow(saved).then((r) => { if (r && r.skipped && r.reason !== 'NO_VERIFIED_DEVICES') console.log('[ALERT-PUSH SKIP]', saved.owner_id, saved.buyer_id, r.reason); }).catch((err) => console.warn('[ALERT-PUSH ERR]', saved.owner_id, err.message));
  }
  return saved;
}

async function processMemberAlertDelta({
  ownerId,
  buyerId,
  buyerName = '',
  leg = '',
  level = 0,
  newPv = 0,
  newAmt = 0,
  prevPv = null,
  isNewJoining = false,
  isReactivated = false,
  isPvDrop = false,
  silentMode = false,
  sponsorId = null,
  sponsorName = '',
  parentId = null,
  parentName = '',
  joinDate = '',
  district = '',
  monthKey = ''
}) {
  try {
    const owner = Number(ownerId);
    const member = Number(buyerId);
    if (!owner || !member || owner === member) return [];

    const mKey = String(monthKey || getCurrentMonthKey()).replace(/\D/g, '').slice(0, 6) || getCurrentMonthKey();
    const cleanNewPv = round2(newPv);
    const cleanNewAmt = round2(newAmt);
    const cleanPrevPv = prevPv !== null && prevPv !== undefined ? round2(prevPv) : null;

    const needsLookup =
      !buyerName ||
      !district ||
      (isNewJoining && ((!sponsorName && sponsorId) || (!parentName && parentId) || !joinDate));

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

    const created = [];

    if (isNewJoining) {
      const joinAlert = await insertAlertRow({
        owner_id: owner,
        month_key: mKey,
        alert_key: mKey + '|' + member + '|NEW_JOINING',
        alert_type: 'NEW_JOINING',
        buyer_id: member,
        buyer_name: resolvedName || ('Associate #' + member),
        leg: legFormatted,
        level: resolvedLevel,
        pv: cleanNewPv,
        prev_pv: 0,
        added_pv: cleanNewPv,
        amt: cleanNewAmt,
        sponsor_id: resolvedSponsorId,
        sponsor_name: resolvedSponsorName || (resolvedSponsorId ? ('Associate #' + resolvedSponsorId) : null),
        parent_id: resolvedParentId,
        parent_name: resolvedParentName || (resolvedParentId ? ('Associate #' + resolvedParentId) : null),
        join_date: resolvedJoinDate || null,
        district: resolvedDistrict
      });
      if (joinAlert) created.push(joinAlert);
    }

    if (isReactivated && !silentMode) {
      const reactAlert = await insertAlertRow({
        owner_id: owner,
        month_key: mKey,
        alert_key: mKey + '|' + member + '|REACTIVATED',
        alert_type: 'REACTIVATED',
        buyer_id: member,
        buyer_name: resolvedName || ('Associate #' + member),
        leg: legFormatted,
        level: resolvedLevel,
        pv: cleanNewPv,
        prev_pv: cleanPrevPv || 0,
        added_pv: cleanNewPv > (cleanPrevPv || 0) ? round2(cleanNewPv - (cleanPrevPv || 0)) : 0,
        amt: cleanNewAmt,
        sponsor_id: resolvedSponsorId,
        sponsor_name: resolvedSponsorName || null,
        parent_id: resolvedParentId,
        parent_name: resolvedParentName || null,
        district: resolvedDistrict
      });
      if (reactAlert) created.push(reactAlert);
    }

    if (!isPvDrop && !silentMode && cleanNewPv > 0.05 && cleanPrevPv !== null) {
      if (cleanPrevPv <= 0.05) {
        const newBill = await insertAlertRow({
          owner_id: owner,
          month_key: mKey,
          alert_key: mKey + '|' + member + '|NEW_BILL|' + Math.round(cleanNewPv),
          alert_type: 'NEW_BILL',
          buyer_id: member,
          buyer_name: resolvedName || ('Associate #' + member),
          leg: legFormatted,
          level: resolvedLevel,
          pv: cleanNewPv,
          prev_pv: 0,
          added_pv: cleanNewPv,
          amt: cleanNewAmt,
          sponsor_id: resolvedSponsorId,
          sponsor_name: resolvedSponsorName || null,
          parent_id: resolvedParentId,
          parent_name: resolvedParentName || null,
          district: resolvedDistrict
        });
        if (newBill) created.push(newBill);
      } else if (cleanNewPv > cleanPrevPv + 0.05) {
        const added = round2(cleanNewPv - cleanPrevPv);
        const repBill = await insertAlertRow({
          owner_id: owner,
          month_key: mKey,
          alert_key: mKey + '|' + member + '|REPEAT_BILL|' + Math.round(cleanNewPv),
          alert_type: 'REPEAT_BILL',
          buyer_id: member,
          buyer_name: resolvedName || ('Associate #' + member),
          leg: legFormatted,
          level: resolvedLevel,
          pv: cleanNewPv,
          prev_pv: cleanPrevPv,
          added_pv: added,
          amt: cleanNewAmt,
          sponsor_id: resolvedSponsorId,
          sponsor_name: resolvedSponsorName || null,
          parent_id: resolvedParentId,
          parent_name: resolvedParentName || null,
          district: resolvedDistrict
        });
        if (repBill) created.push(repBill);
      }
    }

    return created;
  } catch (err) {
    console.warn('[processMemberAlertDelta WARN]:', err.message);
    return [];
  }
}

async function getAlertsForOwner(ownerId, { type = 'ALL', limit = 120 } = {}) {
  if (!sequelize) return { alerts: [], unreadCount: 0 };
  const ok = await ensureAlertsTable();
  if (!ok) return { alerts: [], unreadCount: 0 };

  const owner = Number(ownerId);
  const cleanLimit = Math.min(Math.max(Number(limit) || 120, 1), 500);
  const cleanType = String(type || 'ALL').trim().toUpperCase();
  const hasTypeFilter = ['NEW_BILL', 'REPEAT_BILL', 'NEW_JOINING', 'REACTIVATED'].includes(cleanType);

  const sql = 'SELECT * FROM rcm_group_alerts WHERE owner_id = :owner ' +
    (hasTypeFilter ? 'AND alert_type = :type ' : '') +
    'ORDER BY created_at DESC LIMIT :limit';

  const [rows] = await sequelize.query(sql, {
    replacements: {
      owner,
      ...(hasTypeFilter ? { type: cleanType } : {}),
      limit: cleanLimit
    }
  }).catch(() => [[]]);

  const [cntRows] = await sequelize.query(
    'SELECT COUNT(*) AS unread FROM rcm_group_alerts WHERE owner_id = :owner AND is_read = 0',
    { replacements: { owner } }
  ).catch(() => [[{ unread: 0 }]]);

  const unreadCount = Number((cntRows && cntRows[0] && cntRows[0].unread) || 0);
  return { alerts: Array.isArray(rows) ? rows : [], unreadCount };
}

async function markAlertsRead(ownerId, alertIds = null) {
  if (!sequelize) return false;
  const ok = await ensureAlertsTable();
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
  const ok = await ensureAlertsTable();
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
    const mKey = String(monthKey || getCurrentMonthKey()).slice(0, 6);
    const yyyy = mKey.slice(0, 4);
    const mm = mKey.slice(4, 6);
    const monthPrefix = yyyy + "-" + mm;
    const monthNames = ["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"];
    const monShort = monthNames[Math.max(0, Number(mm) - 1)] || "";

    const sq = DownlineNode && DownlineNode.sequelize;
    let nodes = [];
    let usedTreeMembers = false;
    if (sq) {
      nodes = await sq.query(
        `SELECT n.buyer_id, n.name, n.parent_id,
                COALESCE(tm.leg, n.leg_type) AS leg_type,
                COALESCE(tm.depth, n.level) AS level,
                n.self_pv, n.repurchase_amt, n.is_baseline
           FROM rcm_tree_members tm
           INNER JOIN rcm_downline_nodes n ON n.buyer_id = tm.buyer_id
          WHERE tm.owner_id = :owner`,
        { replacements: { owner }, type: sq.QueryTypes.SELECT }
      ).catch(() => []);
      usedTreeMembers = nodes.length > 0;
    }
    if (!nodes || nodes.length === 0) {
      nodes = await DownlineNode.findAll({
        where: { root_buyer_id: owner },
        attributes: ["buyer_id", "name", "parent_id", "leg_type", "level", "self_pv", "repurchase_amt", "is_baseline"],
        raw: true
      }).catch(() => []);
    }
    if (!nodes || nodes.length === 0) return 0;

    const nodeById = new Map();
    const ids = [];
    for (const n of nodes) {
      const idNum = Number(n.buyer_id);
      nodeById.set(idNum, n);
      if (idNum !== owner) ids.push(idNum);
    }
    if (ids.length === 0) return 0;

    let idRows = [];
    if (usedTreeMembers && sq) {
      idRows = await sq.query(
        `SELECT i.buyer_id, i.name, i.sponsor_id, i.sponsor_name, i.join_date, i.district
           FROM rcm_tree_members tm
           INNER JOIN rcm_downline_nodes n ON n.buyer_id = tm.buyer_id
           INNER JOIN rcm_identities i ON i.buyer_id = tm.buyer_id
          WHERE tm.owner_id = :owner
            AND tm.buyer_id <> :owner
            AND (n.is_baseline = 0 OR CAST(i.join_date AS CHAR) LIKE :yearLike)`,
        { replacements: { owner, yearLike: `%${yyyy}%` }, type: sq.QueryTypes.SELECT }
      ).catch(() => []);
    } else {
      for (let i = 0; i < ids.length; i += 500) {
        const slice = ids.slice(i, i + 500);
        const chunk = await RcmIdentity.findAll({
          where: { buyer_id: slice },
          attributes: ["buyer_id", "name", "sponsor_id", "sponsor_name", "join_date", "district"],
          raw: true
        }).catch(() => []);
        if (chunk.length) idRows.push(...chunk);
      }
    }

    let createdCount = 0;
    for (const idr of idRows) {
      const rawDate = String(idr.join_date || "").trim();
      const lowDate = rawDate.toLowerCase();
      const n = nodeById.get(Number(idr.buyer_id));
      if (!n) continue;
      const matchesMonth =
        rawDate.startsWith(monthPrefix) ||
        (monShort && lowDate.includes(monShort) && lowDate.includes(yyyy)) ||
        rawDate.includes("/" + mm + "/" + yyyy) ||
        rawDate.includes("-" + mm + "-" + yyyy) ||
        Number(n.is_baseline) === 0;
      if (!matchesMonth) continue;

      const parentNode = n.parent_id ? nodeById.get(Number(n.parent_id)) : null;
      const res = await processMemberAlertDelta({
        ownerId: owner,
        buyerId: idr.buyer_id,
        buyerName: idr.name || n.name || "",
        leg: n.leg_type || "",
        level: Number(n.level || 0),
        newPv: Number(n.self_pv || 0),
        newAmt: Number(n.repurchase_amt || 0),
        prevPv: null,
        isNewJoining: true,
        sponsorId: idr.sponsor_id || n.parent_id || null,
        sponsorName: idr.sponsor_name || "",
        parentId: n.parent_id || null,
        parentName: (parentNode && parentNode.name) || "",
        joinDate: rawDate,
        district: idr.district || "",
        monthKey: mKey
      });
      if (res && res.length > 0) createdCount += res.length;
      if (createdCount >= 40) break;
    }
    return createdCount;
  } catch (err) {
    console.warn("[syncCurrentMonthJoiningAlerts WARN]:", err.message);
    return 0;
  }
}


const treeJoinBackfillAt = new Map();

async function syncJoiningsFromTree(ownerId, tree, monthKey = null) {
  try {
    if (!tree || !tree.nodeMap || !RcmIdentity) return 0;
    const owner = Number(ownerId);
    const lastAt = treeJoinBackfillAt.get(owner) || 0;
    if (Date.now() - lastAt < 60 * 1000) return 0;
    treeJoinBackfillAt.set(owner, Date.now());

    const mKey = String(monthKey || getCurrentMonthKey()).slice(0, 6);
    const yyyy = mKey.slice(0, 4);
    const mm = mKey.slice(4, 6);
    const monthPrefix = yyyy + '-' + mm;
    const monthNames = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
    const monShort = monthNames[Math.max(0, Number(mm) - 1)] || '';

    const ids = [];
    for (const node of tree.nodeMap.values()) {
      const bid = Number(node.buyer_id);
      if (bid && bid !== owner) ids.push(bid);
    }
    if (ids.length === 0) return 0;

    // Query RcmIdentity in safe chunks for current-month join_date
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


// --- Safe compatibility wrappers for rcmGroupScraper.js (additive, does not alter existing functions) ---
async function ensureLifelineUpgradeSchema() {
  return ensureAlertsTable();
}

async function getOwnerSyncMeta() {
  return { baselineSeeded: true, alertsEnabled: true };
}

async function markOwnerBaselineSeeded() {
  return { ok: true };
}

async function touchOwnerSyncTimestamp() {
  return { ok: true };
}

async function recordMemberEvent(payload = {}) {
  try {
    if (!payload || payload.silentMode || payload.isPvDrop || payload.isTerminated) {
      return { ok: true, skipped: true };
    }
    const res = await processMemberAlertDelta({
      ownerId: payload.ownerId,
      buyerId: payload.buyerId,
      buyerName: payload.buyerName,
      leg: payload.leg,
      level: payload.level,
      newPv: payload.newPv,
      newAmt: payload.newAmt,
      prevPv: payload.prevPv,
      prevState: payload.prevState,
      isNewJoining: Boolean(payload.isNewJoining),
      sponsorId: payload.sponsorId,
      sponsorName: payload.sponsorName,
      parentId: payload.parentId,
      joinDate: payload.joinDate,
      monthKey: payload.monthKey || getCurrentMonthKey()
    });
    return res || { ok: true };
  } catch (err) {
    console.warn('[rcmAlertService] recordMemberEvent warning:', err.message);
    return { ok: false, error: err.message };
  }
}

module.exports = {
  getCurrentMonthKey,
  ensureLifelineUpgradeSchema,
  getOwnerSyncMeta,
  markOwnerBaselineSeeded,
  touchOwnerSyncTimestamp,
  recordMemberEvent,
  syncJoiningsFromTree,
  syncCurrentMonthJoiningAlerts,
  ensureAlertsTable,
  processMemberAlertDelta,
  getAlertsForOwner,
  markAlertsRead,
  clearAlertsForOwner
};
