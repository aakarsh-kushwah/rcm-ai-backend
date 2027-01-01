require('dotenv').config();
const { sequelize } = require('../models');
const scraper = require('../services/rcmGroupScraper');
const sessionSvc = require('../services/rcmSessionService');

const OWNER_ID = 8727967;
const MONTH = 1;
const YEAR = 2027;
const MONTH_KEY = '202701';
const DELAY_MS = 400;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const sess = await sessionSvc.getSession(OWNER_ID);
  if (!sess) throw new Error(`No active session for ${OWNER_ID}`);

  const [candidates] = await sequelize.query(
    `SELECT buyer_id, MAX(name) AS name, COUNT(DISTINCT month_key) AS active_months, ROUND(AVG(self_pv), 2) AS avg_pv
       FROM rcm_active_view
      WHERE owner_id = :ownerId
        AND month_key BETWEEN '202606' AND '202612'
        AND self_pv > 0
      GROUP BY buyer_id
      ORDER BY active_months DESC, avg_pv DESC`,
    { replacements: { ownerId: OWNER_ID } }
  );

  console.log(`🚀 Scanning ${candidates.length} repeat buyers for ${MONTH_KEY}...`);
  let found = 0;
  let errors = 0;

  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    const bid = Number(c.buyer_id);

    try {
      const info = await scraper.fetchDistributorInfo(sess, bid, MONTH, YEAR);
      if (info?.status === 403) {
        console.error('⛔ PORTAL_BLOCKED (403) — stopping safely.');
        break;
      }
      if (info?.sessionExpired || info?.status === 401) {
        console.error('⛔ SESSION_EXPIRED (401) — stopping safely.');
        break;
      }

      const pv = Number(info?.pv || 0);
      const amt = Number(info?.amt || 0);

      if (info?.ok && (pv > 0 || amt > 0)) {
        found += 1;
        console.log(`✅ [${i + 1}/${candidates.length}] FOUND #${found}: ${bid} (${info.name || c.name}) | PV=${pv} | AMT=${amt}`);

        await sequelize.query(
          `UPDATE rcm_downline_nodes
              SET self_pv = :pv,
                  self_repurchase_amt = :amt,
                  month_key = :mKey
            WHERE buyer_id = :bid`,
          { replacements: { pv, amt, mKey: MONTH_KEY, bid } }
        );

        await sequelize.query(
          `INSERT INTO rcm_active_view (owner_id, month_key, buyer_id, name, self_pv, amt, amt_known, updated_at)
           VALUES (:ownerId, :mKey, :bid, :name, :pv, :amt, 1, NOW())
           ON DUPLICATE KEY UPDATE
             name = VALUES(name),
             self_pv = VALUES(self_pv),
             amt = VALUES(amt),
             amt_known = 1,
             updated_at = NOW()`,
          {
            replacements: {
              ownerId: OWNER_ID,
              mKey: MONTH_KEY,
              bid,
              name: info.name || c.name || '',
              pv,
              amt,
            },
          }
        );
      } else if ((i + 1) % 50 === 0) {
        console.log(`… progress ${i + 1}/${candidates.length} | found so far: ${found}`);
      }
    } catch (e) {
      errors += 1;
      if (errors <= 10) console.warn(`WARN [${bid}]:`, e.message);
    }

    await sleep(DELAY_MS + Math.floor(Math.random() * 150));
  }

  console.log(`🏁 Done! Scanned=${candidates.length}, Found=${found}, Errors=${errors}`);
  process.exit(0);
})().catch((e) => { console.error('ERR:', e.message); process.exit(1); });
