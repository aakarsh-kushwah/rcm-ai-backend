'use strict';
/* End-to-End Lifeline Data Integrity + Zero-Stale-Cache Patch (Backend + Frontend)
 *   node rcm-patch-v3.js --check   (dry-run only)
 *   node rcm-patch-v3.js           (apply with auto-backup) */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const MARK = '/* rcm-patch-v3 */';
const DRY = process.argv.includes('--check');
const BE_ROOT = process.cwd();
const FE_ROOT = path.resolve(BE_ROOT, '..', 'RCM-AI-frontend');

const errors = [];
const out = {};
const original = {};

function patchFile(absPath, labelPath, edits, isBackendJs = true) {
  if (!fs.existsSync(absPath)) {
    errors.push(`${labelPath}: file not found (${absPath})`);
    return;
  }
  const raw = fs.readFileSync(absPath, 'utf8');
  original[labelPath] = { absPath, raw, isBackendJs };
  if (raw.includes(MARK)) {
    console.log(`skip ${labelPath} (already patched)`);
    return;
  }
  const crlf = raw.includes('\r\n');
  let s = raw.replace(/\r\n/g, '\n');

  for (const [label, find, replace, count = 1] of edits) {
    const f = typeof find === 'string' ? find.replace(/\r\n/g, '\n') : find;
    const r = typeof replace === 'string' ? replace.replace(/\r\n/g, '\n') : replace;
    const found = f instanceof RegExp ? (s.match(f) || []).length : s.split(f).length - 1;
    if (count === null ? found < 1 : found !== count) {
      errors.push(`${labelPath} [${label}]: expected ${count ?? '>=1'} match, found ${found}`);
      continue;
    }
    s = f instanceof RegExp ? s.replace(f, r) : s.split(f).join(r);
  }

  s = s.replace(/^(\s*'use strict';)/, `$1\n${MARK}`);
  if (!s.includes(MARK)) s = `${MARK}\n${s}`;
  out[labelPath] = { absPath, text: crlf ? s.replace(/\n/g, '\r\n') : s, isBackendJs };
}

/* ───────────── 1. Backend: services/rcmGroupScraper.js ───────────── */
patchFile(path.join(BE_ROOT, 'services', 'rcmGroupScraper.js'), 'backend/services/rcmGroupScraper.js', [
  ['add hasExplicitStatus helper',
    `function normalizeNumericStatus(item) {
  if (!item) return 1;
  if (typeof item.terminated === 'boolean') return item.terminated ? 0 : 1;
  const isTerminated = Boolean(
    item.status === 'T' ||
    item.status === 0 ||
    item.status === '0' ||
    item.is_terminated ||
    /terminat/i.test(item.remark || '') ||
    /terminated/i.test(getNodeText(item))
  );
  return isTerminated ? 0 : 1;
}`,
    `function hasExplicitStatus(item) {
  if (!item || typeof item !== 'object') return false;
  if (typeof item.terminated === 'boolean') return true;
  if (item.status !== undefined && item.status !== null && String(item.status).trim() !== '') return true;
  if (item.is_terminated !== undefined && item.is_terminated !== null) return true;
  if (/terminat/i.test(item.remark || '') || /terminated/i.test(getNodeText(item))) return true;
  return false;
}

function normalizeNumericStatus(item) {
  if (!item) return 1;
  if (typeof item.terminated === 'boolean') return item.terminated ? 0 : 1;
  const isTerminated = Boolean(
    item.status === 'T' ||
    item.status === 0 ||
    item.status === '0' ||
    item.is_terminated ||
    /terminat/i.test(item.remark || '') ||
    /terminated/i.test(getNodeText(item))
  );
  return isTerminated ? 0 : 1;
}`],

  ['mark PV-only rows with statusKnown so unknown status never overwrites terminated=0',
    `      out.push({
        id,
        name: sanitizeName(r.dist_name || r.name),
        sponsor: r.sponsor ?? null,
        groupPv: parseNum(r.pv),
        selfPv: parseNum(r.self_pv ?? r.current_pv ?? 0),
        showDownLink: r.show_down_link,
        terminated: normalizeNumericStatus(r) === 0
      });`,
    `      const stKnown = hasExplicitStatus(r);
      out.push({
        id,
        name: sanitizeName(r.dist_name || r.name),
        sponsor: r.sponsor ?? null,
        groupPv: parseNum(r.pv),
        selfPv: parseNum(r.self_pv ?? r.current_pv ?? 0),
        showDownLink: r.show_down_link,
        statusKnown: stKnown,
        terminated: stKnown ? normalizeNumericStatus(r) === 0 : null
      });`],

  ['trust authoritative DIST_INFO_URL terminated boolean for Terminated<->Inactive transitions',
    `    const isTermFlag = Boolean(info.terminated || item.wasTerm);
    const dbStatus = finalPv > MONEY_EPS ? 1 : (isTermFlag ? 0 : 1);`,
    `    const hasAuthTerm = Boolean(info && info.ok && typeof info.terminated === 'boolean');
    const isTermFlag = hasAuthTerm ? info.terminated : Boolean(item.wasTerm);
    const dbStatus = finalPv > MONEY_EPS ? 1 : (isTermFlag ? 0 : 1);`]
], true);

/* ───────────── 2. Backend: services/gapHunterService.js ───────────── */
patchFile(path.join(BE_ROOT, 'services', 'gapHunterService.js'), 'backend/services/gapHunterService.js', [
  ['preserve existing status when PV-only API omits terminated/status',
    `    const prevStatus = prev ? Number(prev.status) : 1;
    const kStatus = k.terminated ? 0 : 1;
    const kName = k.name ? String(k.name).slice(0, 100) : null;`,
    `    const prevStatus = prev ? Number(prev.status) : 1;
    const hasExplicitStatus = Boolean(k.statusKnown || k.terminated === true);
    const resolveSafeStatus = (selfPvVal) => {
      if (selfPvVal > EPS) return 1;
      if (hasExplicitStatus) return k.terminated ? 0 : 1;
      return prev ? prevStatus : 1;
    };
    const kStatus = resolveSafeStatus(isLeaf ? kGroupPv : prevSelf);
    const kName = k.name ? String(k.name).slice(0, 100) : null;`],

  ['preserve status on verified zero-PV update',
    `          await seq.query(
            \`UPDATE rcm_downline_nodes
                SET self_pv = 0, current_pv = 0, total_group_pv = 0, pv = 0,
                    status = :st, month_key = :mKey, last_synced_at = :now
              WHERE buyer_id = :bid\`,
            { replacements: { st: kStatus, mKey, now, bid: kNum } }
          ).catch(() => {});`,
    `          await seq.query(
            \`UPDATE rcm_downline_nodes
                SET self_pv = 0, current_pv = 0, total_group_pv = 0, pv = 0,
                    status = :st, month_key = :mKey, last_synced_at = :now
              WHERE buyer_id = :bid\`,
            { replacements: { st: resolveSafeStatus(0), mKey, now, bid: kNum } }
          ).catch(() => {});`],

  ['guard ON DUPLICATE KEY UPDATE status on new node insert',
    `           name = COALESCE(VALUES(name), name),
           status = VALUES(status),
           month_key = VALUES(month_key),`,
    `           name = COALESCE(VALUES(name), name),
           status = IF(VALUES(self_pv) > 0.05, 1, IF(:hasSt = 1, VALUES(status), status)),
           month_key = VALUES(month_key),`],

  ['pass hasSt param into new node insert',
    `            ipv: Math.min(16777215, Math.max(0, Math.round(insSelf))),
            st: kStatus,
            mKey,
            now`,
    `            ipv: Math.min(16777215, Math.max(0, Math.round(insSelf))),
            st: kStatus,
            hasSt: hasExplicitStatus ? 1 : 0,
            mKey,
            now`],

  ['write authoritative status from DIST_INFO_URL on new leaf',
    `          await seq.query(
            \`UPDATE rcm_downline_nodes
                SET repurchase_amt = :amt,
                    self_repurchase_amt = :amt,
                    kyc_status = COALESCE(:kyc, kyc_status),
                    name = COALESCE(:nm, name),
                    last_synced_at = :now
              WHERE buyer_id = :bid\`,
            {
              replacements: {
                amt,
                kyc: info.kycStatus ? String(info.kycStatus).slice(0, 50) : null,
                nm: info.name ? String(info.name).slice(0, 100) : null,
                now,
                bid: kNum
              }
            }
          ).catch(() => {});`,
    `          const authNewSt = insSelf > EPS ? 1 : (typeof info.terminated === 'boolean' ? (info.terminated ? 0 : 1) : null);
          await seq.query(
            \`UPDATE rcm_downline_nodes
                SET repurchase_amt = :amt,
                    self_repurchase_amt = :amt,
                    status = COALESCE(:authSt, status),
                    kyc_status = COALESCE(:kyc, kyc_status),
                    name = COALESCE(:nm, name),
                    last_synced_at = :now
              WHERE buyer_id = :bid\`,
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
          ).catch(() => {});`],

  ['use nextStatus (preserving terminated=0 on 0-PV) in existing node UPDATE',
    `    const parentChanged = String(prev.parent_id || '').trim() !== pidStr;
    const needsDbWrite =
      !prevSameMonth ||
      parentChanged ||
      Math.abs(kGroupPv - prevGroup) > EPS ||
      Math.abs(nextSelf - prevSelf) > EPS ||
      prevStatus !== kStatus;

    if (needsDbWrite) {
      await seq.query(
        \`UPDATE rcm_downline_nodes
            SET parent_id = :pidStr,
                total_group_pv = :gpv,
                self_pv = :spv,
                current_pv = :spv,
                pv = :ipv,
                name = COALESCE(:nm, name),
                status = :st,
                month_key = :mKey,
                last_synced_at = :now
          WHERE buyer_id = :bid\`,
        {
          replacements: {
            pidStr,
            gpv: kGroupPv,
            spv: nextSelf,
            ipv: Math.min(16777215, Math.max(0, Math.round(nextSelf))),
            nm: kName,
            st: kStatus,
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
      if (parentChanged || (prevSelf <= EPS && nextSelf > EPS) || (prevSelf > EPS && nextSelf <= EPS) || prevStatus !== kStatus) {
        changedMembership = true;
      }
    }`,
    `    const nextStatus = resolveSafeStatus(nextSelf);
    const parentChanged = String(prev.parent_id || '').trim() !== pidStr;
    const needsDbWrite =
      !prevSameMonth ||
      parentChanged ||
      Math.abs(kGroupPv - prevGroup) > EPS ||
      Math.abs(nextSelf - prevSelf) > EPS ||
      prevStatus !== nextStatus;

    if (needsDbWrite) {
      await seq.query(
        \`UPDATE rcm_downline_nodes
            SET parent_id = :pidStr,
                total_group_pv = :gpv,
                self_pv = :spv,
                current_pv = :spv,
                pv = :ipv,
                name = COALESCE(:nm, name),
                status = :st,
                month_key = :mKey,
                last_synced_at = :now
          WHERE buyer_id = :bid\`,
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
      if (parentChanged || (prevSelf <= EPS && nextSelf > EPS) || (prevSelf > EPS && nextSelf <= EPS) || prevStatus !== nextStatus) {
        changedMembership = true;
      }
    }`],

  ['write authoritative status from DIST_INFO_URL on existing leaf',
    `        await seq.query(
          \`UPDATE rcm_downline_nodes
              SET repurchase_amt = :amt,
                  self_repurchase_amt = :amt,
                  kyc_status = COALESCE(:kyc, kyc_status),
                  name = COALESCE(:nm, name),
                  last_synced_at = :now
            WHERE buyer_id = :bid\`,
          {
            replacements: {
              amt,
              kyc: info.kycStatus ? String(info.kycStatus).slice(0, 50) : null,
              nm: info.name ? String(info.name).slice(0, 100) : null,
              now,
              bid: kNum
            }
          }
        ).catch(() => {});`,
    `        const authLeafSt = nextSelf > EPS ? 1 : (typeof info.terminated === 'boolean' ? (info.terminated ? 0 : 1) : null);
        await seq.query(
          \`UPDATE rcm_downline_nodes
              SET repurchase_amt = :amt,
                  self_repurchase_amt = :amt,
                  status = COALESCE(:authSt, status),
                  kyc_status = COALESCE(:kyc, kyc_status),
                  name = COALESCE(:nm, name),
                  last_synced_at = :now
            WHERE buyer_id = :bid\`,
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
        ).catch(() => {});`]
], true);

/* ───────────── 3. Backend: services/rcmActiveView.js ───────────── */
patchFile(path.join(BE_ROOT, 'services', 'rcmActiveView.js'), 'backend/services/rcmActiveView.js', [
  ['derive canonical processed_pv, residual_pv, coverage_pct & verified_amt from rcm_active_view',
    `  await sequelize.query(
    \`INSERT INTO rcm_sync_state
       (owner_id, month_key, state, macro_pv, processed_pv, residual_pv, verified_amt, est_low, est_high,
        total_members, terminated_members, inactive_members,
        buyers, live_nodes, coverage_pct, anomalies, pv_mismatch, verified_at, updated_at)
     VALUES (:owner, :monthKey, :state, :macroPv, :processedPv, :residualPv, :verifiedAmt, :estLow, :estHigh,
        :totalMem, :termMem, :inactMem,
        :buyers, :liveNodes, :coverage, :anomalies, :pvMismatch, :verifiedAt, :now)
     ON DUPLICATE KEY UPDATE
       state = VALUES(state), macro_pv = VALUES(macro_pv),
       residual_pv = IF(:preserveProcessed = 1, GREATEST(0, ROUND(VALUES(macro_pv) - GREATEST(processed_pv, VALUES(processed_pv)), 2)), VALUES(residual_pv)),
       processed_pv = IF(:preserveProcessed = 1, GREATEST(processed_pv, VALUES(processed_pv)), VALUES(processed_pv)),
       verified_amt = VALUES(verified_amt),
       est_low = VALUES(est_low), est_high = VALUES(est_high),
       total_members = IF(VALUES(total_members) > 0, VALUES(total_members), total_members),
       terminated_members = IF(VALUES(total_members) > 0, VALUES(terminated_members), terminated_members),
       inactive_members = IF(VALUES(total_members) > 0, VALUES(inactive_members), inactive_members),
       buyers = VALUES(buyers), live_nodes = VALUES(live_nodes),
       coverage_pct = IF(:preserveProcessed = 1, GREATEST(coverage_pct, VALUES(coverage_pct)), VALUES(coverage_pct)),
       anomalies = VALUES(anomalies), pv_mismatch = VALUES(pv_mismatch),
       verified_at = IF(VALUES(state) = 'VERIFIED', VALUES(verified_at), verified_at),
       updated_at = VALUES(updated_at)\`,
    {
      replacements: {
        owner,
        monthKey: mKey,
        state: sk.state || 'BOUNDED',
        macroPv: sk.macroPv || 0,
        processedPv: sk.processedPv || 0,
        residualPv: sk.residualPv || 0,
        preserveProcessed: sk.timedOut === true ? 1 : 0,
        verifiedAmt: sk.verifiedAmt || 0,`,
    `  // 3. Derive true processed_pv & verified_amt from rcm_active_view so partial/delta crawls never leave coverage stuck at ~38%
  let avSumPv = 0;
  let avSumAmt = 0;
  try {
    const avRows = await select(
      \`SELECT ROUND(COALESCE(SUM(self_pv), 0), 2) AS av_pv,
              ROUND(COALESCE(SUM(amt), 0), 2) AS av_amt
         FROM rcm_active_view
        WHERE owner_id = :owner AND month_key = :mKey AND self_pv > 0\`,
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
    \`INSERT INTO rcm_sync_state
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
       updated_at = VALUES(updated_at)\`,
    {
      replacements: {
        owner,
        monthKey: mKey,
        state: sk.state || 'BOUNDED',
        macroPv: effMacroPv,
        processedPv: effProcessedPv,
        residualPv: effResidualPv,
        preserveProcessed: sk.timedOut === true ? 1 : 0,
        verifiedAmt: effVerifiedAmt,`]
], true);

/* ───────────── 4. Frontend: lifelinesClient.js ───────────── */
patchFile(path.join(FE_ROOT, 'src', 'components', 'Lifelines', 'lifelinesClient.js'), 'frontend/Lifelines/lifelinesClient.js', [
  ['respect cacheTtlMs=0 and forceRefresh=true (never force 15s cache)',
    `      .then((r) => {
        const storeTtl = baseTtl > 0 ? baseTtl : DEFAULT_CACHE_TTL_MS;
        if (!signal && storeTtl > 0) {
          readCache.set(key, { data: r.data, expiresAt: Date.now() + storeTtl });
        }
        return r.data;
      });`,
    `      .then((r) => {
        const storeTtl = ttl;
        if (!signal && storeTtl > 0) {
          readCache.set(key, { data: r.data, expiresAt: Date.now() + storeTtl });
        }
        return r.data;
      });`]
], false);

/* ───────────── 5. Frontend: ReportsTab.jsx ───────────── */
patchFile(path.join(FE_ROOT, 'src', 'components', 'Lifelines', 'ReportsTab.jsx'), 'frontend/Lifelines/ReportsTab.jsx', [
  ['shorten stale tab cache from 5 minutes to 20 seconds',
    `const CACHE_TTL_MS = 300000;`,
    `const CACHE_TTL_MS = 20000;`]
], false);

/* ───────────── 6. Frontend: LifelinesPage.jsx ───────────── */
patchFile(path.join(FE_ROOT, 'src', 'components', 'Lifelines', 'LifelinesPage.jsx'), 'frontend/Lifelines/LifelinesPage.jsx', [
  ['overlay fresh warming counts onto stale localStorage snapshot instead of discarding them',
    `            if (!isPast && prev && prevPv > 0) {
              if ((isWarming && prevTeam > 0) || nextPv <= 0 || (prevLegs > 0 && nextLegs === 0)) {
                return { ...prev, crawl: json.data.crawl || prev.crawl };
              }`,
    `            if (!isPast && prev && prevPv > 0) {
              if (nextPv <= 0 || (prevLegs > 0 && nextLegs === 0)) {
                return { ...prev, crawl: json.data.crawl || prev.crawl };
              }
              if (isWarming && prevTeam > 0) {
                const freshActive = Number(json.data.active_purchasers ?? json.data.totals?.activePurchasers ?? 0);
                const hasFreshWarm = freshActive > 0 && nextLegs > 0;
                return hasFreshWarm
                  ? {
                      ...prev,
                      total_pv: Math.max(prevPv, nextPv),
                      active_purchasers: freshActive,
                      inactive_members: json.data.inactive_members ?? prev.inactive_members,
                      terminated_members: json.data.terminated_members ?? prev.terminated_members,
                      legs: json.data.legs || prev.legs,
                      directLegs: json.data.directLegs || prev.directLegs,
                      active_purchasers_by_leg: json.data.active_purchasers_by_leg || prev.active_purchasers_by_leg,
                      totals: { ...(prev.totals || {}), ...(json.data.totals || {}) },
                      crawl: json.data.crawl || prev.crawl
                    }
                  : { ...prev, crawl: json.data.crawl || prev.crawl };
              }`]
], false);

if (errors.length) {
  console.error('\nNOT APPLIED. Nothing was changed:\n - ' + errors.join('\n - '));
  process.exit(1);
}

// Syntax check backend JS files in temp folder before touching real files
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-v3-'));
for (const [labelPath, item] of Object.entries(out)) {
  if (!item.isBackendJs) continue;
  const t = path.join(tmp, path.basename(item.absPath));
  fs.writeFileSync(t, item.text);
  try {
    execFileSync(process.execPath, ['--check', t], { stdio: 'pipe' });
  } catch (e) {
    console.error(`NOT APPLIED. Syntax error in ${labelPath}:\n${e.stderr}`);
    process.exit(1);
  }
}

if (DRY) {
  console.log('CHECK OK. Will update:\n - ' + (Object.keys(out).join('\n - ') || 'nothing'));
  process.exit(0);
}

const backup = path.join(BE_ROOT, '_rcm_backup', 'v3_' + Date.now());
fs.mkdirSync(backup, { recursive: true });
for (const [labelPath, item] of Object.entries(out)) {
  const safeName = labelPath.replace(/[\\/]/g, '__');
  fs.writeFileSync(path.join(backup, safeName), original[labelPath].raw);
  fs.writeFileSync(item.absPath, item.text);
  console.log('updated ' + labelPath);
}
console.log('Done. Backup: ' + backup);
