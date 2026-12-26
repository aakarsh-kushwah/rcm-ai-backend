'use strict';
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const sessSvc = require('../services/rcmSessionService');
const portalGovernor = require('../services/portalGovernor');

let seq;
try { const d = require('../config/db'); seq = d.sequelize || d; } catch {}
if (!seq || !seq.query) { const m = require('../models'); seq = m.sequelize || m; }

const OWNER_ID = Number(process.env.HEAL_OWNER_ID || 8727967);
const MONTH_KEY = process.env.HEAL_MONTH_KEY || '202612';
const SINCE_DATE = process.env.HEAL_SINCE || '2026-12-23 00:00:00';
const CKPT_FILE = path.join(process.cwd(), '_heal_status_done.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const loadDone = () => {
  try { return new Set(JSON.parse(fs.readFileSync(CKPT_FILE, 'utf8'))); }
  catch { return new Set(); }
};
const saveDone = (set) => {
  fs.writeFileSync(CKPT_FILE, JSON.stringify([...set]), 'utf8');
};

async function syncOwnerCounts() {
  await seq.query(`
    UPDATE rcm_sync_state st
    JOIN (
      SELECT COUNT(*) AS total_cnt,
             SUM(CASE WHEN COALESCE(n.self_pv, 0) > 0 THEN 1 ELSE 0 END) AS active_cnt,
             SUM(CASE WHEN COALESCE(n.self_pv, 0) <= 0 AND n.status = 0 THEN 1 ELSE 0 END) AS term_cnt,
             SUM(CASE WHEN COALESCE(n.self_pv, 0) <= 0 AND (n.status IS NULL OR n.status <> 0) THEN 1 ELSE 0 END) AS inact_cnt
        FROM rcm_tree_members tm
        JOIN rcm_downline_nodes n ON n.buyer_id = tm.buyer_id
       WHERE tm.owner_id = :ownerId AND tm.buyer_id <> :ownerId
    ) c
       SET st.total_members = c.total_cnt,
           st.buyers = c.active_cnt,
           st.terminated_members = c.term_cnt,
           st.inactive_members = c.inact_cnt,
           st.updated_at = NOW()
     WHERE st.owner_id = :ownerId AND st.month_key = :mKey
  `, { replacements: { ownerId: OWNER_ID, mKey: MONTH_KEY } });

  const [[row]] = await seq.query(
    `SELECT buyers AS active, inactive_members AS inactive, terminated_members AS term_cnt, total_members AS total
       FROM rcm_sync_state WHERE owner_id = :ownerId AND month_key = :mKey`,
    { replacements: { ownerId: OWNER_ID, mKey: MONTH_KEY } }
  );
  return row;
}

(async () => {
  const doneSet = loadDone();
  const session = await sessSvc.getSession(OWNER_ID, { fromWatcher: true });
  if (!session) {
    console.error('No active RCM session for', OWNER_ID, '- please login once on Lifelines and re-run.');
    process.exit(1);
  }

  const [candidates] = await seq.query(`
    SELECT n.buyer_id
      FROM rcm_tree_members tm
      JOIN rcm_downline_nodes n ON n.buyer_id = tm.buyer_id
     WHERE tm.owner_id = :ownerId
       AND n.month_key = :mKey
       AND n.status = 1
       AND COALESCE(n.self_pv, 0) = 0
       AND COALESCE(n.total_group_pv, 0) > 0
       AND n.last_synced_at >= :since
     ORDER BY n.last_synced_at DESC
  `, { replacements: { ownerId: OWNER_ID, mKey: MONTH_KEY, since: SINCE_DATE } });

  const todo = candidates.map((r) => Number(r.buyer_id)).filter((id) => !doneSet.has(id));
  console.log(`[HEAL] Candidates: ${candidates.length} | Already verified: ${doneSet.size} | Remaining: ${todo.length}`);
  if (!todo.length) {
    console.log('[HEAL] All candidates verified!', await syncOwnerCounts());
    process.exit(0);
  }

  const headers = {
    Origin: 'https://www.rcmworld.com',
    Referer: 'https://www.rcmworld.com/',
    Resource: 'web',
    resource: 'web',
    'x-user-type': 'ab',
    Accept: 'application/json, text/plain, */*',
    ...(session.token ? { Authorization: `Bearer ${session.token}` } : {})
  };

  let checked = 0;
  let restoredTerm = 0;
  let confirmedInact = 0;
  let stopReason = 'COMPLETED';

  const ctx = { engine: 'status-healer', priority: 'background' };

  process.on('SIGINT', async () => {
    console.log('\n[HEAL] Ctrl+C received - saving checkpoint & counts...');
    saveDone(doneSet);
    console.log('[HEAL] Synced counts:', await syncOwnerCounts().catch(() => null));
    process.exit(0);
  });

  for (const bid of todo) {
    const gate = portalGovernor.canRunBackground(ctx);
    if (!gate.allowed) {
      stopReason = `GOVERNOR_STOP (${gate.reason})`;
      break;
    }

    try {
      const res = await portalGovernor.executePortalCall(
        () => session.client.get(
          `https://ecomapi.rcmworld.com/api/user/profile/get-distributor-info?dist_no=${bid}`,
          { headers, timeout: 15000, validateStatus: () => true }
        ),
        ctx
      );

      if (res.status === 401) {
        stopReason = 'SESSION_EXPIRED (re-login & re-run to resume)';
        break;
      }
      if (res.status === 403 || res.status === 429) {
        stopReason = `PORTAL_BLOCKED (${res.status})`;
        break;
      }
      if (res.status !== 200) {
        await sleep(1500);
        continue;
      }

      const d = Array.isArray(res.data?.data) ? res.data.data[0] : res.data?.data;
      if (d && typeof d.terminated === 'boolean') {
        const liveSelfPv = Number(d.self_pv ?? d.self_purchase ?? 0);
        const liveAmt = Number(d.amt || 0);
        const trueStatus = (liveSelfPv > 0.05 || liveAmt > 0.05) ? 1 : (d.terminated ? 0 : 1);
        if (trueStatus === 0) {
          await seq.query(
            `UPDATE rcm_downline_nodes SET status = 0 WHERE buyer_id = :bid AND COALESCE(self_pv, 0) <= 0.05`,
            { replacements: { bid } }
          );
          restoredTerm += 1;
        } else {
          confirmedInact += 1;
        }
        doneSet.add(bid);
        checked += 1;
      }

      if (checked > 0 && checked % 25 === 0) {
        saveDone(doneSet);
        const c = await syncOwnerCounts();
        console.log(
          `[HEAL] Progress: ${checked}/${todo.length} | restoredTerm=+${restoredTerm} | confirmedInact=${confirmedInact} | DB => Active=${c.active}, Inact=${c.inactive}, Term=${c.term_cnt}`
        );
      }
    } catch (err) {
      if (err && (err.message === 'PORTAL_PAUSED' || err.message === 'PORTAL_BLOCKED')) {
        stopReason = `${err.message} (${err.code || ''})`;
        break;
      }
      console.warn(`[HEAL WARN] ${bid}:`, err.message);
      await sleep(2000);
    }
  }

  saveDone(doneSet);
  const finalCounts = await syncOwnerCounts();
  console.log(`\n[HEAL STOPPED] reason=${stopReason} | checked=${checked} | restoredTerm=+${restoredTerm} | confirmedInact=${confirmedInact}`);
  console.log('[HEAL] Current DB counts:', finalCounts);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
