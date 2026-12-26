/* rcm-patch-v2 */
const { getSmartCache: _ovRedisGet, setSmartCache: _ovRedisSet } = require('../config/redis');
'use strict';

const core = require('../services/lifelineCore');
const {
  sanitizeMonthKeyParam,
  crypto,
  axios,
  rcmGroupScraper,
  activeView,
  ECOM_BASE,
  SENDER_EMAIL,
  INVALID_NAME_RE,
  isValidDisplayName,
  pickValidName,
  healedIdentityIds,
  scheduleIdentityNameHeal,
  getCryptoKey,
  encryptSecret,
  sendLifelineReadyEmail,
  persistSessionSafely,
  retrieveSessionSafely,
  removeSessionSafely,
  fetchMacroSafe,
  activeBackgroundCrawls,
  MAX_CONCURRENT_CRAWLS,
  triggerBackgroundDeltaCrawl,
  scrapeGroupSafe,
  getCrawlStatusSafe,
  fetchChildrenOnDemandSafe,
  sendSafe,
  setNoStore,
  isForceRefreshReq,
  safeNumber,
  round2,
  firstPositive,
  firstDefined,
  normalizeValue,
  chunk,
  withTimeout,
  legLabel,
  parseLegLetter,
  monthKeyOf,
  monthLabelOf,
  cleanMonthKey,
  dashedMonthKey,
  parseDateLoose,
  formatDateOnly,
  resolveEffectiveJoinDate,
  getCurrentAndClosedMonthKeys,
  resolveRoot,
  select,
  GRAPH_TTL_MS,
  GRAPH_MIN_RELOAD_MS,
  GRAPH_FAIL_BACKOFF_MS,
  TREE_TTL_MS,
  PAST_TREE_TTL_MS,
  EMPTY_TREE_RECHECK_MS,
  FRESH_MISS_COOLDOWN_MS,
  MAX_CACHED_TREES,
  MAX_CACHED_PAST_TREES,
  RESPONSE_CACHE_MAX,
  SEARCH_CACHE_TTL_MS,
  LIST_CACHE_TTL_MS,
  HEAVY_CACHE_TTL_MS,
  RECENT_JOIN_TTL_MS,
  IDENTITY_CACHE_TTL_MS,
  IDENTITY_CACHE_MAX,
  IDENTITY_BULK_THRESHOLD,
  responseCache,
  responseInflight,
  graphInvalidationSeq,
  cachedCompute,
  invalidateResponseCache,
  IDENTITY_WANTED,
  identityCache,
  cacheIdentityRow,
  dropIdentityCache,
  loadIdentities,
  loadRecentJoiningIdentities,
  pickPhoto,
  pickMobile,
  pickPin,
  pickFieldFromSources,
  memberEnrichCooldown,
  ENRICH_COOLDOWN_MS,
  fetchPortalJson,
  enrichMemberIdentityFromPortal,
  scheduleMemberEnrichment,
  NODE_COLUMN_CANDIDATES,
  SNAPSHOT_COLUMN_CANDIDATES,
  nodeDescPromise,
  getNodeDesc,
  snapDescPromise,
  getSnapshotDesc,
  getNodeColumns,
  columnSql,
  normalizeNode,
  globalGraph,
  globalGraphInflight,
  graphRefreshTimer,
  lastGraphRefreshFailure,
  buildGlobalGraph,
  refreshGlobalGraph,
  isGraphStale,
  triggerBackgroundRefresh,
  loadGlobalGraph,
  sliceSubtreeFromGraph,
  treeCache,
  pastTreeCache,
  freshMissAt,
  pruneTreeCache,
  startTreeBuild,
  rootExistsInDb,
  loadTree,
  invalidateTree,
  normalizeSnapshotRow,
  overlaySnapshot,
  loadSnapshotMapForIds,
  buildPastTree,
  startPastTreeBuild,
  loadMonthAdjustedTree,
  buildAncestorPath,
  isInSubtree,
  isNodeTerminatedStrict,
  classifyNode,
  assignLegLetters,
  findRootLegLetter,
  analyzeTree,
  analysisCache,
  analyzeTreeCached,
  computeSubtreeStats,
  statsCache,
  computeSubtreeStatsCached,
  searchIndexCache,
  getSearchIndex,
  prewarmTree,
  getAvailableMonthKeys,
  loadHistoricalMonthData,
  buildSubtreeOverview,
  fetchChildrenRows,
  formatNode,
  rowMonthKey,
  fetchTurnoverRows,
  hardRefreshAllCaches,
  Op,
  RcmIdentity,
  RcmMonthlyTurnoverHistory,
  MemberMonthlySnapshot,
  LifelineBuildRequest,
  sequelize,
  parseQuery,
  createRcmSession,
  saveSession,
  getSession,
  clearSession,
  searchLifelineMembers,
  emitProgress,
  issueToken,
  revokeToken,
  allowAttempt,
  clearAttempts,
  syncLivePortalMacro,
  runMonthEndClosingJob,
  syncSingleRootSnapshot
} = core;

exports.getLifelinesOverview = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const historyMonths = Math.min(Math.max(Math.floor(safeNumber(req.query.months, 3)), 1), 12);
    const requestedMonthKey = String(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key || '').trim();
    const targetMemberId = safeNumber(req.query.memberId || req.query.targetBuyerId, rootId) || rootId;

    const { currentKey } = getCurrentAndClosedMonthKeys();
    const cleanReq = cleanMonthKey(requestedMonthKey);
    const isPastReq = Boolean(cleanReq && cleanReq !== currentKey);

    const forceRefresh = isForceRefreshReq(req);
    const _ovCache = global.__ovFastCache || (global.__ovFastCache = new Map());
    const _ovKey = `${rootId}:${targetMemberId}:${cleanReq || currentKey}:${historyMonths}`;
    const _ovRedisKey = `ov:v1:${_ovKey}`;
    const _ovHit = !forceRefresh ? _ovCache.get(_ovKey) : null;
    if (_ovHit && (Date.now() - _ovHit.at) < 20000) {
      return res.json(_ovHit.payload);
    }
    if (!forceRefresh) {
      const _ovRedisHit = await _ovRedisGet(_ovRedisKey);
      if (_ovRedisHit) {
        if (_ovCache.size >= 300) _ovCache.delete(_ovCache.keys().next().value);
        _ovCache.set(_ovKey, { at: Date.now(), payload: _ovRedisHit });
        return res.json(_ovRedisHit);
      }
    }
    const _ovOrigJson = res.json.bind(res);
    res.json = (body) => {
      try {
        const isWarming = body && (body.warming || (body.data && body.data.warming));
        if (body && body.success !== false && !isWarming) {
          if (_ovCache.size >= 300) _ovCache.delete(_ovCache.keys().next().value);
          _ovCache.set(_ovKey, { at: Date.now(), payload: body });
          _ovRedisSet(_ovRedisKey, body, 25).catch(() => {});
        }
      } catch {}
      return _ovOrigJson(body);
    };
    const OVERVIEW_COLD_SOFT_MS = Math.max(1500, Number(process.env.OVERVIEW_COLD_SOFT_MS) || 9000);
    const liveMacroPromise = !isPastReq
      ? withTimeout(syncLivePortalMacro({ rootId, force: forceRefresh }).catch(() => null), 3500, null)
      : Promise.resolve(null);
    const treePromise = loadTree(rootId, { fresh: forceRefresh });
    let settledTree = null;
    let treeTimedOut = false;
    const [raceTree, liveSummary] = await Promise.all([
      Promise.race([
        treePromise.then((t) => { settledTree = t; return t; }),
        new Promise((resolve) => setTimeout(() => { treeTimedOut = true; resolve(null); }, OVERVIEW_COLD_SOFT_MS))
      ]),
      (async () => {
        if (isPastReq) return { exists: false };
        try {
          if (activeView && typeof activeView.getSummary === 'function') {
            return await withTimeout(activeView.getSummary(rootId, currentKey), 3500, { exists: false });
          }
        } catch (err) {
          console.warn('[ACTIVE VIEW LOAD NOTICE]:', err.message);
        }
        return { exists: false };
      })()
    ]);

    const tree = settledTree || raceTree;
    if (!tree) {
      treePromise.catch(() => {});
      const activeMk = cleanReq || currentKey;
      let fallbackDbDegraded = false;
      const [idMap, stRows, legAggRows, childRows, rootNodeRows, historyRows, selfViewRows, metaLegRows] = await Promise.all([
        typeof loadIdentities === 'function'
          ? withTimeout(loadIdentities([rootId]).catch(() => new Map()), 3500, new Map())
          : Promise.resolve(new Map()),
        withTimeout(
          select(
            'SELECT buyers, total_members, inactive_members, terminated_members, macro_pv FROM rcm_sync_state WHERE owner_id = :id AND month_key = :mk LIMIT 1',
            { id: Number(rootId), mk: activeMk }
          ).catch(() => { fallbackDbDegraded = true; return []; }),
          6000,
          []
        ),
        withTimeout(
          select(
            'SELECT leg, COUNT(*) AS active_cnt, COALESCE(SUM(self_pv), 0) AS pv_sum, COALESCE(SUM(amt), 0) AS amt_sum FROM rcm_active_view WHERE owner_id = :id AND month_key = :mk AND self_pv > 0 AND buyer_id != :id GROUP BY leg',
            { id: Number(rootId), mk: activeMk }
          ).catch(() => []),
          6000,
          []
        ),
        typeof fetchChildrenRows === 'function'
          ? withTimeout(fetchChildrenRows(rootId, isPastReq ? activeMk : null).catch(() => []), 6500, [])
          : Promise.resolve([]),
        withTimeout(
          select(
            'SELECT buyer_id, name, self_pv, current_pv, total_group_pv AS group_pv, repurchase_amt FROM rcm_downline_nodes WHERE buyer_id = :id LIMIT 1',
            { id: Number(rootId) }
          ).catch(() => { fallbackDbDegraded = true; return []; }),
          6000,
          []
        ),
        typeof fetchTurnoverRows === 'function'
          ? withTimeout(fetchTurnoverRows(rootId, historyMonths).catch(() => []), 3000, [])
          : Promise.resolve([]),
        withTimeout(
          select(
            'SELECT self_pv, amt FROM rcm_active_view WHERE owner_id = :id AND buyer_id = :id AND month_key = :mk LIMIT 1',
            { id: Number(rootId), mk: activeMk }
          ).catch(() => []),
          4500,
          []
        ),
        withTimeout(
          select(
            'SELECT leg_heads FROM rcm_tree_meta WHERE owner_id = :id LIMIT 1',
            { id: Number(rootId) }
          ).catch(() => []),
          4500,
          []
        )
      ]);

      const idInfo = (idMap && typeof idMap.get === 'function' ? (idMap.get(Number(rootId)) || idMap.get(String(rootId))) : null) || {};
      const stRow = stRows[0] || {};
      const rootRow = rootNodeRows[0] || {};
      const selfViewRow = (Array.isArray(selfViewRows) && selfViewRows[0]) || {};
      const legAggMap = new Map();
      let sumLegAmt = 0;
      let sumLegActive = 0;
      for (const r of (Array.isArray(legAggRows) ? legAggRows : [])) {
        const lk = String(r.leg || '').toUpperCase().replace(/^LEG\s*/, '').trim();
        if (!lk) continue;
        legAggMap.set(lk, r);
        sumLegAmt += safeNumber(r.amt_sum, 0);
        sumLegActive += safeNumber(r.active_cnt, 0);
      }

      const metaHeadMap = new Map();
      try {
        const rawHeads = Array.isArray(metaLegRows) && metaLegRows[0] ? metaLegRows[0].leg_heads : null;
        const parsedHeads = typeof rawHeads === 'string' ? JSON.parse(rawHeads) : rawHeads;
        if (parsedHeads && typeof parsedHeads === 'object' && !Array.isArray(parsedHeads)) {
          for (const [rawL, rawV] of Object.entries(parsedHeads)) {
            const l = String(rawL || '').toUpperCase().replace(/^LEG\s*/, '').trim();
            const hid = Number(rawV && typeof rawV === 'object' ? (rawV.buyer_id || rawV.headId || rawV.id) : rawV);
            if (/^[A-Z0-9]{1,8}$/.test(l) && Number.isFinite(hid) && hid > 0) metaHeadMap.set(hid, l);
          }
        }
      } catch (_) {}
      const fallbackChildren = Array.isArray(childRows) ? childRows.slice() : [];
      const rawChildLegs = fallbackChildren.map((ch) => String(ch.leg || ch.root_leg || '').toUpperCase().replace(/^LEG\s*/, '').trim());
      const childLegsDistinctValid =
        fallbackChildren.length > 0 &&
        rawChildLegs.every((l) => /^[A-Z]$/.test(l)) &&
        new Set(rawChildLegs).size === fallbackChildren.length;

      let directLegsFallback = fallbackChildren.map((ch, idx) => {
        const metaLk = metaHeadMap.get(Number(ch.buyer_id));
        const lk = metaLk || (childLegsDistinctValid ? rawChildLegs[idx] : String.fromCharCode(65 + idx));
        const agg = legAggMap.get(lk) || {};
        const _chPv = safeNumber(ch.total_group_pv, 0) > 0 ? safeNumber(ch.total_group_pv, 0) : (safeNumber(ch.group_pv, 0) > 0 ? safeNumber(ch.group_pv, 0) : (safeNumber(ch.total_pv, 0) > 0 ? safeNumber(ch.total_pv, 0) : safeNumber(ch.pv, 0))); const legPv = round2(_chPv > 0 ? _chPv : safeNumber(agg.pv_sum, 0));
        return {
          leg: lk,
          leg_letter: lk,
          leg_type: `Leg ${lk}`,
          buyer_id: Number(ch.buyer_id),
          head_id: Number(ch.buyer_id),
          name: ch.name || `Associate #${ch.buyer_id}`,
          head_name: ch.name || `Associate #${ch.buyer_id}`,
          pv: legPv,
          total_pv: legPv,
          group_pv: legPv,
          self_pv: round2(safeNumber(ch.self_pv, 0)),
          active_purchasers: safeNumber(agg.active_cnt, 0),
          repurchase_amt: round2(safeNumber(agg.amt_sum, 0))
        };
      }).sort((a, b) => String(a.leg || '').localeCompare(String(b.leg || '')));

      if (directLegsFallback.length === 0 && legAggMap.size > 0) {
        directLegsFallback = Array.from(legAggMap.entries())
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([lk, r]) => ({
            leg: lk,
            leg_letter: lk,
            leg_type: `Leg ${lk}`,
            buyer_id: 0,
            head_id: 0,
            name: `Leg ${lk}`,
            head_name: `Leg ${lk}`,
            pv: round2(safeNumber(r.pv_sum, 0)),
            total_pv: round2(safeNumber(r.pv_sum, 0)),
            group_pv: round2(safeNumber(r.pv_sum, 0)),
            self_pv: 0,
            active_purchasers: safeNumber(r.active_cnt, 0),
            repurchase_amt: round2(safeNumber(r.amt_sum, 0))
          }));
      }

      const activeByLegFallback = directLegsFallback.length > 0
        ? directLegsFallback.map((l) => ({
            leg: l.leg,
            leg_type: l.leg_type,
            active_purchasers: l.active_purchasers,
            total_pv: l.total_pv
          }))
        : Array.from(legAggMap.entries())
            .sort((a, b) => a[0].localeCompare(b[0]))
            .map(([lk, r]) => ({
              leg: lk,
              leg_type: `Leg ${lk}`,
              active_purchasers: safeNumber(r.active_cnt, 0),
              total_pv: round2(safeNumber(r.pv_sum, 0))
            }));

      const legsPvSum = round2(directLegsFallback.reduce((s, l) => s + safeNumber(l.total_pv, 0), 0));
      const rootSelfPv = Math.max(
        safeNumber(selfViewRow.self_pv, 0),
        safeNumber(rootRow.self_pv, 0),
        safeNumber(rootRow.current_pv, 0)
      );
      const liveSelfPv = liveSummary && liveSummary.selfPv !== undefined && liveSummary.selfPv !== null ? safeNumber(liveSummary.selfPv, 0) : 0;
      const selfPvVal = round2(liveSelfPv > 0 ? liveSelfPv : rootSelfPv);
      const selfAmtVal = round2(Math.max(
        safeNumber(selfViewRow.amt, 0),
        safeNumber(rootRow.repurchase_amt, 0)
      ));
      const fallbackPv = round2(Math.max(
        safeNumber(liveSummary?.totalGroupPv, 0),
        safeNumber(stRow.macro_pv, 0),
        safeNumber(rootRow.group_pv, 0),
        legsPvSum + selfPvVal
      ));
      const totalRepurchase = round2(safeNumber(liveSummary?.repurchaseAmt, 0) > 0 ? safeNumber(liveSummary.repurchaseAmt, 0) : (sumLegAmt > 0 ? sumLegAmt : safeNumber(rootRow.repurchase_amt, 0)));
      const activeCnt = sumLegActive > 0 ? sumLegActive : safeNumber(stRow.buyers, 0);
      const terminatedCnt = safeNumber(stRow.terminated_members, 0);
      const baseTotalTeam = safeNumber(stRow.total_members, 0);
      const inactiveCnt = baseTotalTeam > 0
        ? Math.max(0, baseTotalTeam - terminatedCnt - activeCnt)
        : safeNumber(stRow.inactive_members, 0);
      const totalTeamCnt = Math.max(baseTotalTeam, activeCnt + inactiveCnt + terminatedCnt);
      const resolvedName = idInfo.name || rootRow.name || `Leader #${rootId}`;
      const resolvedPhoto = idInfo.custom_photo_url || idInfo.profile_photo_url || idInfo.photo_url || null;
      const resolvedHighestPin = idInfo.highest_pin || idInfo.max_pin || idInfo.curr_pin || 'ASSOCIATE BUYER';
      const resolvedCurrPin = idInfo.curr_pin || resolvedHighestPin;
      const crawlSt = typeof getCrawlStatusSafe === 'function' ? getCrawlStatusSafe(rootId) : null;

      if (!isPastReq && targetMemberId === rootId) {
        try {
          const _fs = require('fs');
          const _os = require('os');
          const _path = require('path');
          const _lgFile = _path.join(_os.tmpdir(), `rcm_ov_lg_${rootId}_${activeMk}.json`);
          let _lg = await _ovRedisGet(`ov:lg:${rootId}:${activeMk}`).catch(() => null);
          if (!_lg && _fs.existsSync(_lgFile)) {
            const _parsed = JSON.parse(_fs.readFileSync(_lgFile, 'utf8'));
            if (_parsed && _parsed.data && (Date.now() - Number(_parsed.at || 0)) < 24 * 60 * 60 * 1000) {
              _lg = _parsed.data;
            }
          }
          if (_lg && Number(_lg.total_team || _lg.totals?.totalMembers || 0) > 0 && Array.isArray(_lg.legs) && _lg.legs.length > 0) {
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
              leg_type: l.leg_type || `Leg ${l.leg}`,
              head_id: l.head_id || l.buyer_id || 0,
              head_name: l.head_name || l.name || `Leg ${l.leg}`,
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
          }
        } catch {}
      }

      if (
        (fallbackDbDegraded || treeTimedOut) &&
        fallbackPv <= 0 &&
        totalTeamCnt <= 0 &&
        activeCnt <= 0 &&
        directLegsFallback.length === 0
      ) {
        return sendSafe(res, 503, {
          success: false,
          warming: true,
          retryable: true,
          message: 'Overview data temporarily unavailable while syncing. Please retry.'
        });
      }

      return sendSafe(res, 200, {
        success: true,
        warming: true,
        data: {
          warming: true,
          buyer_id: Number(rootId),
          buyerId: Number(rootId),
          identity: {
            buyer_id: Number(rootId),
            name: resolvedName,
            photo_url: resolvedPhoto,
            custom_photo_url: idInfo.custom_photo_url || null,
            profile_photo_url: idInfo.profile_photo_url || null,
            curr_pin: resolvedCurrPin,
            max_pin: resolvedHighestPin,
            highest_pin: resolvedHighestPin
          },
          selectedMonthKey: activeMk,
          isViewingPastMonth: isPastReq,
          total_pv: fallbackPv,
          self_pv: selfPvVal,
          self_purchased: selfPvVal > 0 || selfAmtVal > 0,
          total_repurchase_amt: totalRepurchase,
          self_repurchase_amt: selfAmtVal,
          active_purchasers: activeCnt,
          inactive_members: inactiveCnt,
          terminated_members: terminatedCnt,
          total_team: totalTeamCnt,
          totals: {
            totalPv: fallbackPv,
            selfPv: selfPvVal,
            selfRepurchaseAmt: selfAmtVal,
            totalRepurchaseAmt: totalRepurchase,
            activePurchasers: activeCnt,
            active: activeCnt,
            inactive: inactiveCnt,
            zeroPv: inactiveCnt,
            terminated: terminatedCnt,
            totalMembers: totalTeamCnt
          },
          hasCompleteData: fallbackPv > 0 && Array.isArray(directLegsFallback) && directLegsFallback.length > 0,
          directLegs: directLegsFallback,
          legs: directLegsFallback,
          active_purchasers_by_leg: activeByLegFallback,
          monthlyHistory: Array.isArray(historyRows) ? historyRows : [],
          recentJoinings: [],
          crawl: { running: Boolean(crawlSt?.running) }
        }
      });
    }

    if (res.headersSent || res.writableEnded) return undefined;

    if (targetMemberId !== rootId && !(await isInSubtree(rootId, targetMemberId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }

    const liveMacro = await liveMacroPromise;
    const overviewData = await buildSubtreeOverview({
      tree,
      focusId: targetMemberId,
      rootId,
      historyMonths,
      requestedMonthKey,
      liveSummary,
      liveMacro
    });

    if (!isPastReq && targetMemberId === rootId && overviewData) {
      const _mk = overviewData.selectedMonthKey || cleanReq || currentKey;
      const _totMembers = safeNumber(overviewData.total_team ?? overviewData.totals?.totalMembers, 0);
      const _totBuyers = safeNumber(overviewData.active_purchasers ?? overviewData.totals?.activePurchasers, 0);
      const _totInactive = safeNumber(overviewData.inactive_members ?? overviewData.totals?.inactive, 0);
      const _totTerm = safeNumber(overviewData.terminated_members ?? overviewData.totals?.terminated, 0);
      const _totPv = round2(safeNumber(overviewData.total_pv ?? overviewData.totals?.totalPv, 0));
      if (_totMembers > 0) {
        setImmediate(() => {
          try {
            const _fs = require('fs');
            const _os = require('os');
            const _path = require('path');
            const _lgFile = _path.join(_os.tmpdir(), `rcm_ov_lg_${rootId}_${_mk}.json`);
            _fs.writeFileSync(_lgFile, JSON.stringify({ at: Date.now(), data: overviewData }), 'utf8');
          } catch {}
          try { _ovRedisSet(`ov:lg:${rootId}:${_mk}`, overviewData, 6 * 3600).catch(() => {}); } catch {}
          try {
            const _seq = require('../models').sequelize;
            if (_seq) {
              _seq.query(
                /* phase3-overview-sync-guard: canonical counts owned by rcmActiveView/rcmGroupScraper */ `UPDATE rcm_sync_state
                 SET macro_pv = GREATEST(COALESCE(macro_pv, 0), :macroPv),
                     updated_at = NOW()
                 WHERE owner_id = :id AND month_key = :mk`,
                {
                  replacements: {
                    id: Number(rootId),
                    mk: _mk,
                    macroPv: _totPv
                  }
                }
              ).catch(() => {});
            }
          } catch {}
        });
      }
    }

    return sendSafe(res, 200, { success: true, data: overviewData });
  } catch (error) {
    console.error('Error in getLifelinesOverview:', error.message);
    return sendSafe(res, 500, { success: false, code: 'OVERVIEW_FAILED', message: 'Could not build the overview. Please retry.' });
  }
};

// ---------------------------------------------------------------------------
// GET /member-overview/:buyerId
// ---------------------------------------------------------------------------
exports.getMemberOverview = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.query.rootBuyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const memberId = safeNumber(req.params.buyerId || req.query.memberId, rootId) || rootId;
    const historyMonths = Math.min(Math.max(Math.floor(safeNumber(req.query.months, 6)), 1), 12);
    const requestedMonthKey = String(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key || '').trim();
    const forceRefresh = isForceRefreshReq(req);

    if (!(await isInSubtree(rootId, memberId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }

    const { tree } = await loadMonthAdjustedTree(rootId, requestedMonthKey, { fresh: forceRefresh });
    const data = await buildSubtreeOverview({
      tree,
      focusId: memberId,
      rootId,
      historyMonths,
      requestedMonthKey
    });

    return sendSafe(res, 200, { success: true, data });
  } catch (error) {
    console.error('Error in getMemberOverview:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to load member overview.' });
  }
};

// ---------------------------------------------------------------------------
// GET /tree-children  |  GET /children/:buyerId  (Supports ?monthKey=YYYYMM)
// ---------------------------------------------------------------------------
exports.getLifelinesChildren = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId || req.query.rootBuyerId);
    if (!rootId) return undefined;
    const parentId = safeNumber(req.query.parentId || req.query.parent_id, rootId) || rootId;
    const requestedMonthKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    const { currentKey } = getCurrentAndClosedMonthKeys();
    const isViewingPastMonth = Boolean(requestedMonthKey && requestedMonthKey !== currentKey);

    if (!(await isInSubtree(rootId, parentId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }

    let rows = await fetchChildrenRows(parentId, requestedMonthKey);
    let hasSession = null;
    const _liveChildCache = global.__liveChildFetchedAt || (global.__liveChildFetchedAt = new Map());
    const _childCacheKey = `${rootId}:${parentId}`;
    const _lastLiveChildAt = _liveChildCache.get(_childCacheKey) || 0;
    const _shouldLiveRefreshKids = !isViewingPastMonth && (rows.length === 0 || isForceRefreshReq(req) || (Date.now() - _lastLiveChildAt > 45 * 1000));
    if (_shouldLiveRefreshKids) {
      hasSession = Boolean(await retrieveSessionSafely(rootId));
      if (hasSession) {
        try {
          const result = await Promise.race([
            fetchChildrenOnDemandSafe(rootId, parentId),
            new Promise((resolve) => setTimeout(() => resolve({ fetched: false, count: 0 }), 5500))
          ]);
          if (result?.fetched && result.count > 0) {
            rows = await fetchChildrenRows(parentId, requestedMonthKey);
            invalidateTree(rootId);
          }
        } catch { /* ignore slow portal */ }
      }
    }

    const identities = await loadIdentities(rows.map((n) => n.buyer_id));
    const data = rows.map((node) => formatNode(node, identities.get(node.buyer_id)));

    if (hasSession === null) hasSession = Boolean(await retrieveSessionSafely(rootId));

    return sendSafe(res, 200, {
      success: true,
      data,
      meta: {
        parentId,
        selectedMonthKey: isViewingPastMonth ? requestedMonthKey : currentKey,
        isViewingPastMonth,
        crawlRunning: Boolean(getCrawlStatusSafe(rootId)?.running),
        hasSession
      }
    });
  } catch (error) {
    console.warn('Error in getLifelinesChildren:', error.message);
    return sendSafe(res, 200, { success: true, data: [], warning: 'Could not load children.' });
  }
};

// ---------------------------------------------------------------------------
// GET /new-joinings/:buyerId
// ---------------------------------------------------------------------------

exports.getTurnoverHistory = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;
    const rows = await fetchTurnoverRows(rootId, 12);
    return sendSafe(res, 200, { success: true, data: rows });
  } catch {
    return sendSafe(res, 500, { success: false, message: 'Failed to fetch turnover history.' });
  }
};

// ---------------------------------------------------------------------------
// POST /photo
// ---------------------------------------------------------------------------

exports.getOverview = exports.getLifelinesOverview;
exports.getTreeChildren = exports.getLifelinesChildren;