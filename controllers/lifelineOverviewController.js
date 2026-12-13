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
    const OVERVIEW_COLD_SOFT_MS = 2500;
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
      const [idRows, stRows] = await Promise.all([
        withTimeout(
          select(
            'SELECT buyer_id, name, curr_pin, highest_pin, photo_url, kyc_status, join_date FROM rcm_identities WHERE buyer_id = :id LIMIT 1',
            { id: Number(rootId) }
          ).catch(() => []),
          1500,
          []
        ),
        withTimeout(
          select(
            'SELECT macro_pv, verified_amt, total_members, inactive_members, terminated_members, buyers FROM rcm_sync_state WHERE owner_id = :id AND month_key = :mk LIMIT 1',
            { id: Number(rootId), mk: cleanReq || currentKey }
          ).catch(() => []),
          1500,
          []
        )
      ]);
      const idRow = idRows[0] || {};
      const stRow = stRows[0] || {};
      const fallbackPv = round2(Math.max(safeNumber(liveSummary?.totalGroupPv, 0), safeNumber(stRow.macro_pv, 0)));
      const crawlSt = typeof getCrawlStatusSafe === 'function' ? getCrawlStatusSafe(rootId) : null;
      return sendSafe(res, 200, {
        success: true,
        warming: treeTimedOut,
        data: {
          buyerId: Number(rootId),
          associateName: idRow.name || `Associate #${rootId}`,
          currPin: idRow.curr_pin || idRow.highest_pin || 'ASSOCIATE BUYER',
          highestPin: idRow.highest_pin || idRow.curr_pin || 'ASSOCIATE BUYER',
          photoUrl: idRow.photo_url || null,
          kycStatus: idRow.kyc_status || null,
          joinDate: idRow.join_date || null,
          selectedMonthKey: cleanReq || currentKey,
          isViewingPastMonth: isPastReq,
          totalPv: fallbackPv,
          totalGroupPv: fallbackPv,
          selfPv: round2(safeNumber(liveSummary?.selfPv, 0)),
          repurchaseAmt: round2(Math.max(safeNumber(liveSummary?.repurchaseAmt, 0), safeNumber(stRow.verified_amt, 0))),
          totalMembers: safeNumber(stRow.total_members, 0),
          activeMembersCount: safeNumber(stRow.buyers, 0),
          inactiveMembersCount: safeNumber(stRow.inactive_members, 0),
          terminatedMembersCount: safeNumber(stRow.terminated_members, 0),
          directLegs: [],
          monthlyHistory: [],
          recentJoinings: [],
          crawl: { running: Boolean(crawlSt?.running || treeTimedOut) }
        }
      });
    }

    if (res.headersSent || res.writableEnded) return undefined;

    if (targetMemberId !== rootId && !(await isInSubtree(rootId, targetMemberId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }

    const overviewData = await buildSubtreeOverview({
      tree,
      focusId: targetMemberId,
      rootId,
      historyMonths,
      requestedMonthKey,
      liveSummary
    });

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
