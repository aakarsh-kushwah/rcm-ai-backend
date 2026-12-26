'use strict';
/* Run from backend root:
 *   node rcm-patch-v2.js --check   (dry-run only)
 *   node rcm-patch-v2.js           (apply with auto-backup)
 * All edits are matched & syntax-checked first; if any fail, NOTHING is written. */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const MARK = '/* rcm-patch-v2 */';
const DRY = process.argv.includes('--check');
const ROOT = process.cwd();

const errors = [];
const out = {};
const original = {};

function patch(relPath, edits) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) {
    errors.push(`${relPath}: file not found`);
    return;
  }
  const raw = fs.readFileSync(full, 'utf8');
  original[relPath] = raw;
  if (raw.includes(MARK)) {
    console.log(`skip ${relPath} (already patched)`);
    return;
  }
  const crlf = raw.includes('\r\n');
  let s = raw.replace(/\r\n/g, '\n');

  for (const [label, find, replace, count = 1] of edits) {
    const f = typeof find === 'string' ? find.replace(/\r\n/g, '\n') : find;
    const r = typeof replace === 'string' ? replace.replace(/\r\n/g, '\n') : replace;
    const found = f instanceof RegExp ? (s.match(f) || []).length : s.split(f).length - 1;
    if (count === null ? found < 1 : found !== count) {
      errors.push(`${relPath} [${label}]: expected ${count ?? '>=1'} match, found ${found}`);
      continue;
    }
    s = f instanceof RegExp ? s.replace(f, r) : s.split(f).join(r);
  }

  s = s.replace(/^(\s*'use strict';)/, `$1\n${MARK}`);
  if (!s.includes(MARK)) s = `${MARK}\n${s}`;
  out[relPath] = crlf ? s.replace(/\n/g, '\r\n') : s;
}

/* ───────────── 1. services/lifelineCore.js ───────────── */
patch('services/lifelineCore.js', [
  ['require portalGovernor + post-crawl sweep helper',
    `const postSyncSnapshotCooldown = new Map();`,
    `const portalGovernor = require('../services/portalGovernor');
const postSyncSnapshotCooldown = new Map();

function triggerPostCrawlSweepSafe() {
  try {
    const pvWatcher = require('./pvWatcherService');
    if (pvWatcher && typeof pvWatcher.runDbReconcileSweep === 'function') {
      pvWatcher.runDbReconcileSweep().catch(() => {});
    }
  } catch {}
}

function evictMapFifo(map, maxSize = 3000) {
  while (map.size > maxSize) {
    const firstKey = map.keys().next().value;
    if (firstKey === undefined) break;
    map.delete(firstKey);
  }
}`],

  ['gate & wrap triggerBackgroundDeltaCrawl under portalGovernor + FIFO + calm pause',
    `  const crawlKey = String(buyerId);
  if (activeBackgroundCrawls.has(crawlKey)) return false;
  if (activeBackgroundCrawls.size >= MAX_CONCURRENT_CRAWLS) return false;
  activeBackgroundCrawls.add(crawlKey);
  setImmediate(async () => {
    let didMutate = false;
    try {
      const forceSync = Boolean(macroInfo?.force || macroInfo?.forceFullCrawl);
      const liveTotalPv = Number(firstDefined(macroInfo?.totalPv, macroInfo?.total_pv, 0)) || 0;`,
    `  const forceSync = Boolean(macroInfo?.force || macroInfo?.forceFullCrawl);
  const crawlCtx = forceSync
    ? { engine: 'manual-crawl', priority: 'user' }
    : { engine: 'bg-crawl', priority: 'background' };
  const govGate = portalGovernor.canRunBackground(crawlCtx);
  if (!govGate.allowed) {
    emitProgress('LIFELINES_SYNC_PROGRESS', {
      buyerId,
      status: 'completed',
      paused: true,
      percent: 100,
      isComplete: true,
      message: 'Showing latest synced data.'
    });
    return false;
  }
  const crawlKey = String(buyerId);
  if (activeBackgroundCrawls.has(crawlKey)) return false;
  if (activeBackgroundCrawls.size >= MAX_CONCURRENT_CRAWLS) return false;
  activeBackgroundCrawls.add(crawlKey);
  setImmediate(async () => {
    let didMutate = false;
    try {
      const liveTotalPv = Number(firstDefined(macroInfo?.totalPv, macroInfo?.total_pv, 0)) || 0;`],

  ['FIFO eviction on deltaCrawlGateMap',
    `if (deltaCrawlGateMap.size > 3000) deltaCrawlGateMap.clear();`,
    `evictMapFifo(deltaCrawlGateMap, 3000);`,
    2],

  ['run scrapeGroupSafe in governor context + post-crawl sweep + snapshot FIFO',
    `      didMutate = true;
      await scrapeGroupSafe(session, buyerId, macroInfo);
      if (liveTotalPv > 0) {
        deltaCrawlGateMap.set(crawlKey, { at: Date.now(), totalPv: liveTotalPv, selfPv: liveSelfPv });
        evictMapFifo(deltaCrawlGateMap, 3000);
      }
      if (typeof syncSingleRootSnapshot === 'function' && String(process.env.ENABLE_POST_SYNC_SNAPSHOT || 'false').toLowerCase() === 'true' && String(process.env.SERVER_ROLE || 'all').toLowerCase() !== 'api') {
        const snapKey = String(buyerId);
        const lastSnapAt = postSyncSnapshotCooldown.get(snapKey) || 0;
        if (Date.now() - lastSnapAt > 6 * 60 * 60 * 1000) {
          postSyncSnapshotCooldown.set(snapKey, Date.now());
          const snapTimer = setTimeout(() => {
            syncSingleRootSnapshot(buyerId).catch(() => {});
          }, 25000);
          if (typeof snapTimer.unref === 'function') snapTimer.unref();
        }
      }
    } catch (err) {
      console.error('[BACKGROUND CRAWL ERROR]:', err.message);
      try {
        emitProgress('LIFELINES_SYNC_PROGRESS', {
          buyerId,
          status: 'error',
          isComplete: true,
          message: 'Tree sync failed.'
        });
      } catch { /* ignore socket errors */ }
    }`,
    `      didMutate = true;
      await portalGovernor.runWithContext(crawlCtx, () => scrapeGroupSafe(session, buyerId, macroInfo));
      triggerPostCrawlSweepSafe();
      if (liveTotalPv > 0) {
        deltaCrawlGateMap.set(crawlKey, { at: Date.now(), totalPv: liveTotalPv, selfPv: liveSelfPv });
        evictMapFifo(deltaCrawlGateMap, 3000);
      }
      if (typeof syncSingleRootSnapshot === 'function' && String(process.env.ENABLE_POST_SYNC_SNAPSHOT || 'false').toLowerCase() === 'true' && String(process.env.SERVER_ROLE || 'all').toLowerCase() !== 'api') {
        const snapKey = String(buyerId);
        const lastSnapAt = postSyncSnapshotCooldown.get(snapKey) || 0;
        if (Date.now() - lastSnapAt > 6 * 60 * 60 * 1000) {
          postSyncSnapshotCooldown.set(snapKey, Date.now());
          evictMapFifo(postSyncSnapshotCooldown, 3000);
          const snapTimer = setTimeout(() => {
            syncSingleRootSnapshot(buyerId).catch(() => {});
          }, 25000);
          if (typeof snapTimer.unref === 'function') snapTimer.unref();
        }
      }
    } catch (err) {
      const isPortalStop = err && (err.message === 'PORTAL_PAUSED' || err.message === 'PORTAL_BLOCKED');
      if (isPortalStop) {
        console.warn(\`[BACKGROUND CRAWL PAUSED] buyer=\${buyerId}: \${err.code || err.message}\`);
        try {
          emitProgress('LIFELINES_SYNC_PROGRESS', {
            buyerId,
            status: 'completed',
            paused: true,
            percent: 100,
            isComplete: true,
            message: 'Showing latest synced data.'
          });
        } catch { /* ignore socket errors */ }
      } else {
        console.error('[BACKGROUND CRAWL ERROR]:', err.message);
        try {
          emitProgress('LIFELINES_SYNC_PROGRESS', {
            buyerId,
            status: 'error',
            isComplete: true,
            message: 'Tree sync failed.'
          });
        } catch { /* ignore socket errors */ }
      }
    }`],

  ['trigger sweep on startBackgroundTreeCrawler onComplete',
    `        invalidateTree(buyerId);
        if (typeof emitProgress === 'function' && isComplete) {`,
    `        invalidateTree(buyerId);
        if (!error && isComplete) triggerPostCrawlSweepSafe();
        if (typeof emitProgress === 'function' && isComplete) {`],

  ['resilient catch on fetchDistributorInfo inside syncLivePortalMacro',
    `      typeof rcmGroupScraper.fetchDistributorInfo === 'function'
        ? withTimeout(rcmGroupScraper.fetchDistributorInfo(activeSession, rootNum), 3500, { ok: false })
        : Promise.resolve({ ok: false }),`,
    `      typeof rcmGroupScraper.fetchDistributorInfo === 'function'
        ? withTimeout(rcmGroupScraper.fetchDistributorInfo(activeSession, rootNum).catch(() => ({ ok: false })), 3500, { ok: false })
        : Promise.resolve({ ok: false }),`],

  ['canonical Overview <-> Reports active counts in buildSubtreeOverview',
    `  const effectiveActive = isViewingPastMonth
    ? firstPositive(closedSummary?.active_members, treeActivePurchasers)
    : treeActivePurchasers;

  const effectiveInactive = isViewingPastMonth
    ? safeNumber(closedSummary?.inactive_members, totals.inactive)
    : (hasTreeData ? totals.inactive : Math.max(0, effectiveTotalTeam - effectiveTerminated - totals.active));`,
    `  let effectiveActive = isViewingPastMonth
    ? firstPositive(closedSummary?.active_members, treeActivePurchasers)
    : treeActivePurchasers;

  let effectiveInactive = isViewingPastMonth
    ? safeNumber(closedSummary?.inactive_members, totals.inactive)
    : (hasTreeData ? totals.inactive : Math.max(0, effectiveTotalTeam - effectiveTerminated - totals.active));`],

  ['use canonical activeLive.legs counts per leg in buildSubtreeOverview',
    `    const liveLeg = activeLive.exists ? (activeLive.legs || []).find((l) => l.leg === leg.letter) : null;
    const legRepurchase = isViewingPastMonth
      ? round2(leg.repurchase)
      : (liveLeg && liveLeg.amt > 0 ? round2(liveLeg.amt) : round2(leg.repurchase));
    const legActivePurchasers = leg.active;`,
    `    const liveLeg = activeLive.exists ? (activeLive.legs || []).find((l) => l.leg === leg.letter) : null;
    const legRepurchase = isViewingPastMonth
      ? round2(leg.repurchase)
      : (liveLeg && liveLeg.amt > 0 ? round2(liveLeg.amt) : round2(leg.repurchase));
    const useLiveLegActive = Boolean(
      isRoot && !isViewingPastMonth && activeLive.exists && Array.isArray(activeLive.legs) && activeLive.legs.length > 0
    );
    const legActivePurchasers = useLiveLegActive
      ? (liveLeg ? Math.max(0, safeNumber(liveLeg.buyers, 0)) : 0)
      : leg.active;`],

  ['lock headline effectiveActive === SUM(directLegs.active_purchasers)',
    `      has_children: (effectiveTree.childrenMap.get(String(head.buyer_id)) || []).length > 0
    };
  });`,
    `      has_children: (effectiveTree.childrenMap.get(String(head.buyer_id)) || []).length > 0
    };
  });

  if (!isViewingPastMonth && directLegs.length > 0) {
    effectiveActive = directLegs.reduce((s, l) => s + safeNumber(l.active_purchasers, 0), 0);
    if (effectiveTotalTeam > 0) {
      effectiveInactive = Math.max(0, effectiveTotalTeam - effectiveTerminated - effectiveActive);
    }
  }`]
]);

/* ───────────── 2. controllers/lifelineOverviewController.js ───────────── */
patch('controllers/lifelineOverviewController.js', [
  ['canonical activeCnt on fallback overview path',
    `      const activeCnt = Math.max(safeNumber(stRow.buyers, 0), sumLegActive);
      const inactiveCnt = safeNumber(stRow.inactive_members, 0);
      const terminatedCnt = safeNumber(stRow.terminated_members, 0);
      const totalTeamCnt = Math.max(safeNumber(stRow.total_members, 0), activeCnt + inactiveCnt + terminatedCnt);`,
    `      const activeCnt = sumLegActive > 0 ? sumLegActive : safeNumber(stRow.buyers, 0);
      const terminatedCnt = safeNumber(stRow.terminated_members, 0);
      const baseTotalTeam = safeNumber(stRow.total_members, 0);
      const inactiveCnt = baseTotalTeam > 0
        ? Math.max(0, baseTotalTeam - terminatedCnt - activeCnt)
        : safeNumber(stRow.inactive_members, 0);
      const totalTeamCnt = Math.max(baseTotalTeam, activeCnt + inactiveCnt + terminatedCnt);`],

  ['overlay fresh active_view leg counts onto _lg warming cache',
    `          if (_lg && Number(_lg.total_team || _lg.totals?.totalMembers || 0) > 0 && Array.isArray(_lg.legs) && _lg.legs.length > 0) {
            const _bestPv = round2(Math.max(safeNumber(_lg.total_pv, 0), fallbackPv));
            const _bestSelf = round2(selfPvVal > 0 ? selfPvVal : safeNumber(_lg.self_pv, 0));
            const _bestSelfAmt = round2(selfAmtVal > 0 ? selfAmtVal : safeNumber(_lg.self_repurchase_amt ?? _lg.totals?.selfRepurchaseAmt, 0));
            return sendSafe(res, 200, {
              success: true,
              warming: true,
              data: {
                ..._lg,
                warming: true,
                hasCompleteData: true,
                total_pv: _bestPv,
                self_pv: _bestSelf,
                self_purchased: _bestSelf > 0 || _bestSelfAmt > 0,
                self_repurchase_amt: _bestSelfAmt,
                totals: { ...(_lg.totals || {}), totalPv: _bestPv, selfPv: _bestSelf, selfRepurchaseAmt: _bestSelfAmt },
                crawl: { running: Boolean(crawlSt?.running) }
              }
            });
          }`,
    `          if (_lg && Number(_lg.total_team || _lg.totals?.totalMembers || 0) > 0 && Array.isArray(_lg.legs) && _lg.legs.length > 0) {
            const _bestPv = round2(Math.max(safeNumber(_lg.total_pv, 0), fallbackPv));
            const _bestSelf = round2(selfPvVal > 0 ? selfPvVal : safeNumber(_lg.self_pv, 0));
            const _bestSelfAmt = round2(selfAmtVal > 0 ? selfAmtVal : safeNumber(_lg.self_repurchase_amt ?? _lg.totals?.selfRepurchaseAmt, 0));
            const _hasFreshLegs = sumLegActive > 0 && directLegsFallback.length > 0;
            const _mergedLegs = _hasFreshLegs
              ? _lg.legs.map((l) => {
                  const fl = directLegsFallback.find((d) => d.leg === l.leg);
                  if (!fl) return l;
                  const legPvBest = round2(Math.max(safeNumber(l.pv, 0), safeNumber(fl.total_pv, 0)));
                  return {
                    ...l,
                    pv: legPvBest,
                    subtree_pv: legPvBest,
                    total_leg_subtree_pv: legPvBest,
                    active_members: fl.active_purchasers,
                    active_purchasers: fl.active_purchasers,
                    repurchase_amt: fl.repurchase_amt > 0 ? fl.repurchase_amt : l.repurchase_amt
                  };
                })
              : _lg.legs;
            const _bestActive = _hasFreshLegs
              ? _mergedLegs.reduce((s, l) => s + safeNumber(l.active_purchasers, 0), 0)
              : safeNumber(_lg.active_purchasers ?? _lg.totals?.activePurchasers, 0);
            const _lgTeam = safeNumber(_lg.total_team ?? _lg.totals?.totalMembers, 0);
            const _lgTerm = safeNumber(_lg.terminated_members ?? _lg.totals?.terminated, 0);
            const _bestInactive = _lgTeam > 0
              ? Math.max(0, _lgTeam - _lgTerm - _bestActive)
              : safeNumber(_lg.inactive_members ?? _lg.totals?.inactive, 0);
            const _bestActiveByLeg = _mergedLegs.map((l) => ({
              leg: l.leg,
              leg_type: l.leg_type || \`Leg \${l.leg}\`,
              head_id: l.head_id || l.buyer_id || 0,
              head_name: l.head_name || l.name || \`Leg \${l.leg}\`,
              active_purchasers: safeNumber(l.active_purchasers, 0),
              pv: safeNumber(l.pv, 0)
            }));
            return sendSafe(res, 200, {
              success: true,
              warming: true,
              data: {
                ..._lg,
                warming: true,
                hasCompleteData: true,
                total_pv: _bestPv,
                self_pv: _bestSelf,
                self_purchased: _bestSelf > 0 || _bestSelfAmt > 0,
                self_repurchase_amt: _bestSelfAmt,
                active_purchasers: _bestActive,
                inactive_members: _bestInactive,
                directLegs: _mergedLegs,
                legs: _mergedLegs,
                active_purchasers_by_leg: _bestActiveByLeg,
                totals: {
                  ...(_lg.totals || {}),
                  totalPv: _bestPv,
                  selfPv: _bestSelf,
                  selfRepurchaseAmt: _bestSelfAmt,
                  activePurchasers: _bestActive,
                  active: _bestActive,
                  inactive: _bestInactive,
                  zeroPv: _bestInactive
                },
                crawl: { running: Boolean(crawlSt?.running) }
              }
            });
          }`]
]);

/* ───────────── 3. controllers/lifelinesLiveController.js ───────────── */
patch('controllers/lifelinesLiveController.js', [
  ['gate & wrap startRefresh with portalGovernor + IST month/year + post-crawl sweep',
    `function startRefresh(rootId, session, { knownMacroPv = 0, includeStructure = true, forceFullCrawl = false, bypassCooldown = false } = {}) {
  const key = String(rootId);
  const nowMs = Date.now();
  pruneRefreshMaps(nowMs);

  if (isRefreshing(key)) return { started: false, refreshing: true, throttled: false };
  if (!bypassCooldown && isInCooldown(key)) return { started: false, refreshing: false, throttled: true };
  if (refreshing.size >= MAX_CONCURRENT_REFRESHES) return { started: false, refreshing: false, throttled: true };

  refreshing.set(key, nowMs);
  lastRefreshStartedAt.set(key, nowMs);

  const now = new Date();
  const month = now.getMonth() + 1;
  const year = now.getFullYear();

  if (includeStructure && typeof rcmGroupScraper.startBackgroundTreeCrawler === 'function') {
    try {
      rcmGroupScraper.startBackgroundTreeCrawler({
        session,
        buyerId: key,
        month,
        year,
        knownMacroPv,
        forceFullCrawl: forceFullCrawl ? true : null,
        onComplete: ({ isComplete }) => {
          invalidateTreeSafe(key);
          if (isComplete) refreshing.delete(key);
        }
      });
      return { started: true, refreshing: true, throttled: false };
    } catch (err) {
      console.warn(\`[LIVE CRAWLER START WARN] \${key}:\`, err.message);
      refreshing.delete(key);
    }
  }

  if (typeof rcmGroupScraper.syncSkeletonNow === 'function') {
    rcmGroupScraper
      .syncSkeletonNow({ session, buyerId: key, month, year, knownMacroPv })
      .catch((err) => console.warn(\`[LIVE REFRESH WARN] \${key}:\`, err.message))
      .finally(() => {
        invalidateTreeSafe(key);
        refreshing.delete(key);
      });
    return { started: true, refreshing: true, throttled: false };
  }

  refreshing.delete(key);
  return { started: false, refreshing: false, throttled: false };
}`,
    `const portalGovernor = require('../services/portalGovernor');

function triggerLivePostCrawlSweep() {
  try {
    const pvWatcher = require('../services/pvWatcherService');
    if (pvWatcher && typeof pvWatcher.runDbReconcileSweep === 'function') {
      pvWatcher.runDbReconcileSweep().catch(() => {});
    }
  } catch {}
}

function startRefresh(rootId, session, { knownMacroPv = 0, includeStructure = true, forceFullCrawl = false, bypassCooldown = false } = {}) {
  const key = String(rootId);
  const nowMs = Date.now();
  pruneRefreshMaps(nowMs);

  const isManual = Boolean(forceFullCrawl || bypassCooldown);
  const crawlCtx = isManual
    ? { engine: 'live-manual-crawl', priority: 'user' }
    : { engine: 'live-bg-crawl', priority: 'background' };
  const govGate = portalGovernor.canRunBackground(crawlCtx);
  if (!govGate.allowed) {
    return { started: false, refreshing: false, throttled: true, paused: true, reason: govGate.reason };
  }

  if (isRefreshing(key)) return { started: false, refreshing: true, throttled: false };
  if (!bypassCooldown && isInCooldown(key)) return { started: false, refreshing: false, throttled: true };
  if (refreshing.size >= MAX_CONCURRENT_REFRESHES) return { started: false, refreshing: false, throttled: true };

  refreshing.set(key, nowMs);
  lastRefreshStartedAt.set(key, nowMs);

  const ist = portalGovernor.getIstParts();
  const month = ist.month;
  const year = ist.year;

  if (includeStructure && typeof rcmGroupScraper.startBackgroundTreeCrawler === 'function') {
    try {
      portalGovernor.runWithContext(crawlCtx, () =>
        rcmGroupScraper.startBackgroundTreeCrawler({
          session,
          buyerId: key,
          month,
          year,
          knownMacroPv,
          forceFullCrawl: forceFullCrawl ? true : null,
          onComplete: ({ isComplete, error }) => {
            invalidateTreeSafe(key);
            if (!error && isComplete) triggerLivePostCrawlSweep();
            if (isComplete) refreshing.delete(key);
          }
        })
      );
      return { started: true, refreshing: true, throttled: false };
    } catch (err) {
      console.warn(\`[LIVE CRAWLER START WARN] \${key}:\`, err.message);
      refreshing.delete(key);
    }
  }

  if (typeof rcmGroupScraper.syncSkeletonNow === 'function') {
    portalGovernor.runWithContext(crawlCtx, () =>
      rcmGroupScraper
        .syncSkeletonNow({ session, buyerId: key, month, year, knownMacroPv })
        .catch((err) => {
          if (err && (err.message === 'PORTAL_PAUSED' || err.message === 'PORTAL_BLOCKED')) return;
          console.warn(\`[LIVE REFRESH WARN] \${key}:\`, err.message);
        })
        .finally(() => {
          invalidateTreeSafe(key);
          triggerLivePostCrawlSweep();
          refreshing.delete(key);
        })
    );
    return { started: true, refreshing: true, throttled: false };
  }

  refreshing.delete(key);
  return { started: false, refreshing: false, throttled: false };
}`]
]);

if (errors.length) {
  console.error('\nNOT APPLIED. Nothing was changed:\n - ' + errors.join('\n - '));
  process.exit(1);
}

// Temp syntax validation before touching real files
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-v2-'));
for (const [rel, text] of Object.entries(out)) {
  const t = path.join(tmp, path.basename(rel));
  fs.writeFileSync(t, text);
  try {
    execFileSync(process.execPath, ['--check', t], { stdio: 'pipe' });
  } catch (e) {
    console.error(`NOT APPLIED. Syntax error in ${rel}:\n${e.stderr}`);
    process.exit(1);
  }
}

if (DRY) {
  console.log('CHECK OK. Will update: ' + (Object.keys(out).join(', ') || 'nothing'));
  process.exit(0);
}

const backup = path.join(ROOT, '_rcm_backup', 'v2_' + Date.now());
fs.mkdirSync(backup, { recursive: true });
for (const [rel, text] of Object.entries(out)) {
  const dest = path.join(ROOT, rel);
  fs.writeFileSync(path.join(backup, path.basename(rel)), original[rel]);
  fs.writeFileSync(dest, text);
  console.log('updated ' + rel);
}
console.log('Done. Backup: ' + backup);
