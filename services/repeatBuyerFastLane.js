const { sequelize } = require('../models');
const scraper = require('./rcmGroupScraper');
const sessionSvc = require('./rcmSessionService');

const DIFF_THRESHOLD = 200000; // 2 Lakh PV
const DEFAULT_CONCURRENCY = 3; // Safe parallel workers (2-4 recommended)
const DELAY_MS = 180;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getPrevMonthKeys(monthKey, count = 7) {
  let y = Number(String(monthKey).slice(0, 4));
  let m = Number(String(monthKey).slice(4, 6));
  const keys = [];
  for (let i = 0; i < count; i++) {
    m -= 1;
    if (m <= 0) {
      m = 12;
      y -= 1;
    }
    keys.push(`${y}${String(m).padStart(2, '0')}`);
  }
  return keys;
}

async function getLegPriority(ownerId, prevMonthKey) {
  const [rows] = await sequelize.query(
    `SELECT leg, ROUND(SUM(self_pv), 2) AS total_pv
       FROM rcm_active_view
      WHERE owner_id = :ownerId
        AND month_key = :prevMonthKey
        AND leg IN ('A', 'B')
      GROUP BY leg`,
    { replacements: { ownerId, prevMonthKey } }
  ).catch(() => [[]]);

  let legA = 0;
  let legB = 0;
  for (const r of rows || []) {
    if (r.leg === 'A') legA = Number(r.total_pv || 0);
    if (r.leg === 'B') legB = Number(r.total_pv || 0);
  }

  const diff = Math.abs(legA - legB);
  if (diff <= DIFF_THRESHOLD) {
    return { mode: 'INTERLEAVED', firstLeg: null, legA, legB, diff };
  }
  const firstLeg = legB < legA ? 'B' : 'A';
  return { mode: 'WEAKER_FIRST', firstLeg, legA, legB, diff };
}

async function runRepeatBuyerFastLane(ownerId, month, year, opts = {}) {
  const mKey = `${year}${String(month).padStart(2, '0')}`;
  const prevKeys = getPrevMonthKeys(mKey, opts.monthsBack || 7);
  const lastMonthKey = prevKeys[0];
  const concurrency = Math.max(1, Math.min(5, Number(opts.concurrency || DEFAULT_CONCURRENCY)));
  const skipExisting = opts.skipExisting !== false;

  const sess = await sessionSvc.getSession(ownerId);
  if (!sess) {
    return { ok: false, reason: 'NO_SESSION', scanned: 0, found: 0 };
  }

  const priority = await getLegPriority(ownerId, lastMonthKey);
  console.log(
    `[FAST-LANE] owner=${ownerId} mKey=${mKey} | prev(${lastMonthKey}) A=${priority.legA} B=${priority.legB} diff=${priority.diff} | mode=${priority.mode}` +
    (priority.firstLeg ? ` (${priority.firstLeg} first)` : '') +
    ` | workers=${concurrency}`
  );

  const legOrderSql = priority.firstLeg
    ? `CASE WHEN COALESCE(MAX(leg), '') = :firstLeg THEN 0 ELSE 1 END ASC,`
    : '';

  const skipSql = skipExisting
    ? `AND NOT EXISTS (
         SELECT 1 FROM rcm_active_view cur
          WHERE cur.owner_id = :ownerId
            AND cur.month_key = :mKey
            AND cur.buyer_id = rcm_active_view.buyer_id
            AND cur.self_pv > 0
       )`
    : '';

  const [candidates] = await sequelize.query(
    `SELECT buyer_id,
            MAX(name) AS name,
            MAX(leg) AS leg,
            COUNT(DISTINCT month_key) AS active_months,
            ROUND(AVG(self_pv), 2) AS avg_pv
       FROM rcm_active_view
      WHERE owner_id = :ownerId
        AND month_key IN (:prevKeys)
        AND self_pv > 0
        ${skipSql}
      GROUP BY buyer_id
      ORDER BY ${legOrderSql} active_months DESC, avg_pv DESC
      LIMIT :lim`,
    {
      replacements: {
        ownerId,
        mKey,
        prevKeys,
        firstLeg: priority.firstLeg || '',
        lim: Number(opts.limit || 5000),
      },
    }
  );

  console.log(`[FAST-LANE] Candidates to scan: ${candidates.length} (skipExisting=${skipExisting})`);

  let idx = 0;
  let scanned = 0;
  let found = 0;
  let errors = 0;
  let stopReason = null;

  async function worker() {
    while (!stopReason) {
      const i = idx++;
      if (i >= candidates.length) break;

      const c = candidates[i];
      const bid = Number(c.buyer_id);
      const leg = c.leg || null;

      try {
        const info = await scraper.fetchDistributorInfo(sess, bid, month, year);
        scanned += 1;

        if (info?.status === 403) {
          stopReason = 'PORTAL_BLOCKED_403';
          console.error('[FAST-LANE] PORTAL_BLOCKED (403) — stopping all workers safely.');
          break;
        }
        if (info?.sessionExpired || info?.status === 401) {
          stopReason = 'SESSION_EXPIRED_401';
          console.error('[FAST-LANE] SESSION_EXPIRED (401) — stopping all workers safely.');
          break;
        }

        const pv = Number(info?.pv || 0);
        const amt = Number(info?.amt || 0);

        if (info?.ok && (pv > 0 || amt > 0)) {
          found += 1;
          await sequelize.query(
            `UPDATE rcm_downline_nodes
                SET self_pv = :pv,
                    self_repurchase_amt = :amt,
                    month_key = :mKey
              WHERE buyer_id = :bid`,
            { replacements: { pv, amt, mKey, bid } }
          );

          await sequelize.query(
            `INSERT INTO rcm_active_view (owner_id, month_key, buyer_id, leg, name, self_pv, amt, amt_known, updated_at)
             VALUES (:ownerId, :mKey, :bid, :leg, :name, :pv, :amt, 1, NOW())
             ON DUPLICATE KEY UPDATE
               leg = COALESCE(VALUES(leg), leg),
               name = VALUES(name),
               self_pv = VALUES(self_pv),
               amt = VALUES(amt),
               amt_known = 1,
               updated_at = NOW()`,
            {
              replacements: {
                ownerId,
                mKey,
                bid,
                leg,
                name: info.name || c.name || '',
                pv,
                amt,
              },
            }
          );

          if (found <= 20 || found % 25 === 0) {
            console.log(`[FAST-LANE] FOUND #${found} [${leg || '-'}] ${bid} (${info.name || c.name}) | PV=${pv} | AMT=${amt}`);
          }
        } else if (scanned % 100 === 0) {
          console.log(`[FAST-LANE] progress ${scanned}/${candidates.length} | found=${found} | errors=${errors}`);
        }
      } catch (e) {
        errors += 1;
      }

      await sleep(DELAY_MS + Math.floor(Math.random() * 120));
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  console.log(`[FAST-LANE] DONE owner=${ownerId} mKey=${mKey} | scanned=${scanned}/${candidates.length} found=${found} errors=${errors}` + (stopReason ? ` stop=${stopReason}` : ''));
  return { ok: !stopReason, stopReason, priority, scanned, totalCandidates: candidates.length, found, errors };
}

module.exports = { runRepeatBuyerFastLane, getLegPriority };
