'use strict';
/* rcm-step2-smart-report */

const portalGovernor = require('./portalGovernor');
const rcmSession = require('./rcmSessionService');

const SMART_REPORT_URL = 'https://ecomapi.rcmworld.com/api/user/business-info/group-purchase/table-reports';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getSequelize() {
  try {
    const d = require('../config/db');
    if (d && (d.sequelize || d.query)) return d.sequelize || d;
  } catch {}
  const m = require('../models');
  return m.sequelize || m;
}

let schemaReadyPromise = null;
async function ensureSmartReportColumns() {
  if (schemaReadyPromise) return schemaReadyPromise;
  schemaReadyPromise = (async () => {
    const seq = getSequelize();
    const [cols] = await seq.query('SHOW COLUMNS FROM rcm_downline_nodes');
    const existing = new Set(cols.map((c) => String(c.Field).toLowerCase()));
    const toAdd = [
      ['mobile_no', 'VARCHAR(20) NULL'],
      ['city', 'VARCHAR(100) NULL'],
      ['district', 'VARCHAR(100) NULL'],
      ['state', 'VARCHAR(100) NULL'],
      ['proposer_id', 'BIGINT NULL'],
      ['proposer_name', 'VARCHAR(120) NULL'],
      ['doj', 'DATE NULL'],
      ['is_display_wall', 'TINYINT(1) NOT NULL DEFAULT 0']
    ];
    for (const [col, def] of toAdd) {
      if (!existing.has(col)) {
        await seq.query(`ALTER TABLE rcm_downline_nodes ADD COLUMN \`${col}\` ${def}`).catch((e) => {
          if (!/Duplicate column/i.test(e.message)) throw e;
        });
      }
    }
    return true;
  })().catch((err) => {
    schemaReadyPromise = null;
    throw err;
  });
  return schemaReadyPromise;
}

function normalizeDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  const m = s.match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/\D/g, '');
  if (digits.length < 10) return null;
  return digits.slice(-10);
}

async function fetchSmartReportPages(rootId, session, { pageSize = 500, maxPages = 40, delayMs = 350 } = {}) {
  const sess = session || await rcmSession.getSession(rootId);
  if (!sess || !sess.client) throw new Error(`No active RCM session for root ${rootId}`);

  const allRows = [];
  const seen = new Set();
  let cursor = { bitmap_offset: 0, last_dist_no: 0, empty_chunks: 0 };
  let pages = 0;

  while (pages < maxPages) {
    pages += 1;
    const res = await sess.client.post(
      SMART_REPORT_URL,
      { report_type: 'smart_report', dist_no: Number(rootId), page_size: pageSize, cursor },
      { timeout: 30000 }
    );
    const d = res.data?.data || {};
    const rows = Array.isArray(d.report) ? d.report : [];
    for (const r of rows) {
      const id = Number(r.dist_no);
      if (id > 0 && !seen.has(id)) {
        seen.add(id);
        allRows.push(r);
      }
    }
    if (!rows.length || !d.nextCursor || !d.nextCursor.last_dist_no || d.nextCursor.last_dist_no === cursor.last_dist_no) {
      break;
    }
    cursor = { bitmap_offset: 0, empty_chunks: 0, ...d.nextCursor };
    if (delayMs > 0) await sleep(delayMs);
  }
  return { rows: allRows, pages };
}

async function syncSmartReportForRoot(rootId, session = null, opts = {}) {
  await ensureSmartReportColumns();
  const seq = getSequelize();
  const ist = portalGovernor.getIstParts();
  const currentMonthKey = ist.monthKey; // e.g. '202612'

  const { rows, pages } = await fetchSmartReportPages(rootId, session, opts);
  if (!rows.length) return { ok: true, rootId, pages, fetched: 0, profileUpdated: 0, snapshotsUpserted: 0 };

  // 1. Bulk update profile fields on rcm_downline_nodes (chunked 250)
  let profileUpdated = 0;
  const CHUNK = 250;
  for (let i = 0; i < rows.length; i += CHUNK) {
    const batch = rows.slice(i, i + CHUNK);
    const ids = [];
    const cases = {
      mobile_no: [], city: [], district: [], state: [],
      proposer_id: [], proposer_name: [], doj: [], is_display_wall: []
    };
    const rep = {};
    batch.forEach((r, idx) => {
      const id = Number(r.dist_no);
      ids.push(id);
      const phone = normalizePhone(r.user_phone_number);
      const city = r.city ? String(r.city).trim().slice(0, 100) : null;
      const dist = r.district ? String(r.district).trim().slice(0, 100) : null;
      const st = r.state ? String(r.state).trim().slice(0, 100) : null;
      const propId = Number(r.proposer) > 0 ? Number(r.proposer) : null;
      const propName = r.proposer_name ? String(r.proposer_name).trim().slice(0, 120) : null;
      const doj = normalizeDate(r.dist_join_date);
      const dw = r.is_display_wall ? 1 : 0;

      rep[`p_${idx}`] = phone;
      rep[`c_${idx}`] = city;
      rep[`d_${idx}`] = dist;
      rep[`s_${idx}`] = st;
      rep[`pi_${idx}`] = propId;
      rep[`pn_${idx}`] = propName;
      rep[`dj_${idx}`] = doj;
      rep[`dw_${idx}`] = dw;

      cases.mobile_no.push(`WHEN ${id} THEN COALESCE(:p_${idx}, mobile_no)`);
      cases.city.push(`WHEN ${id} THEN COALESCE(:c_${idx}, city)`);
      cases.district.push(`WHEN ${id} THEN COALESCE(:d_${idx}, district)`);
      cases.state.push(`WHEN ${id} THEN COALESCE(:s_${idx}, state)`);
      cases.proposer_id.push(`WHEN ${id} THEN COALESCE(:pi_${idx}, proposer_id)`);
      cases.proposer_name.push(`WHEN ${id} THEN COALESCE(:pn_${idx}, proposer_name)`);
      cases.doj.push(`WHEN ${id} THEN COALESCE(:dj_${idx}, doj)`);
      cases.is_display_wall.push(`WHEN ${id} THEN :dw_${idx}`);
    });

    const sql = `
      UPDATE rcm_downline_nodes
         SET mobile_no = CASE buyer_id ${cases.mobile_no.join(' ')} ELSE mobile_no END,
             city = CASE buyer_id ${cases.city.join(' ')} ELSE city END,
             district = CASE buyer_id ${cases.district.join(' ')} ELSE district END,
             state = CASE buyer_id ${cases.state.join(' ')} ELSE state END,
             proposer_id = CASE buyer_id ${cases.proposer_id.join(' ')} ELSE proposer_id END,
             proposer_name = CASE buyer_id ${cases.proposer_name.join(' ')} ELSE proposer_name END,
             doj = CASE buyer_id ${cases.doj.join(' ')} ELSE doj END,
             is_display_wall = CASE buyer_id ${cases.is_display_wall.join(' ')} ELSE is_display_wall END
       WHERE buyer_id IN (${ids.join(',')})
    `;
    const [res] = await seq.query(sql, { replacements: rep });
    profileUpdated += Number(res?.affectedRows || 0);
  }

  // 2. Bulk upsert PAST months (< currentMonthKey) into rcm_member_monthly_snapshots
  const snapRows = [];
  for (const r of rows) {
    const buyerId = Number(r.dist_no);
    const name = r.dist_name ? String(r.dist_name).trim().slice(0, 100) : '';
    for (const [m, y, pvRaw] of (r.pv_list || [])) {
      const pv = Number(pvRaw) || 0;
      if (pv <= 0) continue;
      const mk = `${y}${String(m).padStart(2, '0')}`;
      if (mk >= currentMonthKey) continue; // NEVER overwrite live current month
      snapRows.push({ buyerId, mk, pv, name });
    }
  }

  let snapshotsUpserted = 0;
  const SNAP_CHUNK = 500;
  for (let i = 0; i < snapRows.length; i += SNAP_CHUNK) {
    const batch = snapRows.slice(i, i + SNAP_CHUNK);
    const values = [];
    const rep = { rootId: Number(rootId) };
    batch.forEach((x, idx) => {
      rep[`b_${idx}`] = x.buyerId;
      rep[`m_${idx}`] = x.mk;
      rep[`v_${idx}`] = x.pv;
      rep[`n_${idx}`] = x.name;
      values.push(`(:b_${idx}, :m_${idx}, :v_${idx}, :v_${idx}, :n_${idx}, :rootId, 1, 1, NOW(), NOW())`);
    });
    const sql = `
      INSERT INTO rcm_member_monthly_snapshots
        (buyer_id, month_key, self_pv, pv, name, root_buyer_id, status, is_locked, snapshotted_at, locked_at)
      VALUES ${values.join(',')}
      ON DUPLICATE KEY UPDATE
        self_pv = GREATEST(COALESCE(self_pv, 0), VALUES(self_pv)),
        pv = GREATEST(COALESCE(pv, 0), VALUES(pv)),
        name = IF(VALUES(name) <> '', VALUES(name), name),
        is_locked = 1,
        locked_at = COALESCE(locked_at, NOW())
    `;
    await seq.query(sql, { replacements: rep });
    snapshotsUpserted += batch.length;
  }

  return {
    ok: true,
    rootId: Number(rootId),
    currentMonthKey,
    pages,
    fetched: rows.length,
    profileUpdated,
    snapshotsUpserted
  };
}

module.exports = {
  ensureSmartReportColumns,
  fetchSmartReportPages,
  syncSmartReportForRoot
};
