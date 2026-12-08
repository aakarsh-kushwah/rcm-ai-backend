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

async function computeTerritorySummary(rootId) {
  const tree = await loadTree(rootId);
  const { members } = analyzeTreeCached(tree, rootId, { useStoredLegForHeads: true });
  const ids = [rootId, ...members.map((m) => m.buyer_id)];
  const identityMap = await loadIdentities(ids);
  const pvMap = new Map(members.map((m) => [m.buyer_id, m.pv]));
  const identity = identityMap.get(rootId) || {};

  const territoriesMap = {};
  let defaultLocalFocus = null;

  identityMap.forEach((row) => {
    const state = normalizeValue(row.state) || 'Unknown';
    const district = normalizeValue(row.district) || 'Unknown';
    const tehsil = normalizeValue(row.tehsil) || 'Unknown';
    const postVillage = normalizeValue(row.post_village) || 'Unknown';
    const key = `${state}|${district}|${tehsil}|${postVillage}`;

    if (!territoriesMap[key]) {
      territoriesMap[key] = { state, district, tehsil, post_village: postVillage, count: 0, total_pv: 0, members: [] };
    }
    const memberPv = pvMap.get(Number(row.buyer_id)) || 0;
    territoriesMap[key].count += 1;
    territoriesMap[key].total_pv += memberPv;
    territoriesMap[key].members.push({
      buyer_id: row.buyer_id, name: pickValidName(row.name, tree.nodeMap.get(String(row.buyer_id))?.name) || `Associate #${row.buyer_id}`, mobile_no: pickMobile(row) || null, pv: memberPv
    });

    if (identity.district && String(identity.district).toLowerCase() === district.toLowerCase()) {
      if (!defaultLocalFocus || (identity.post_village && String(identity.post_village).toLowerCase() === postVillage.toLowerCase())) {
        defaultLocalFocus = { state, district, tehsil, post_village: postVillage };
      }
    }
  });

  const territoryList = Object.values(territoriesMap)
    .map((entry) => ({
      ...entry,
      priority: entry.post_village === identity.post_village ? 1 : entry.district === identity.district ? 2 : 3
    }))
    .sort((a, b) => a.priority - b.priority || b.total_pv - a.total_pv || b.count - a.count);

  if (!defaultLocalFocus && territoryList.length > 0) defaultLocalFocus = territoryList[0];

  const rows = [...identityMap.values()];
  return {
    success: true,
    data: {
      buyerId: rootId,
      scopedRoot: rootId,
      default_local_focus: defaultLocalFocus,
      territories: territoryList,
      uniqueStates: [...new Set(rows.map((r) => normalizeValue(r.state)).filter(Boolean))],
      uniqueDistricts: [...new Set(rows.map((r) => normalizeValue(r.district)).filter(Boolean))]
    }
  };
}

exports.getTerritorySummary = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const payload = await cachedCompute(`${rootId}|territory`, HEAVY_CACHE_TTL_MS, () => computeTerritorySummary(rootId));
    return sendSafe(res, 200, payload);
  } catch (error) {
    console.error('Error in getTerritorySummary:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to fetch territory summary.' });
  }
};

// ---------------------------------------------------------------------------
// GET /followup/:buyerId
// ---------------------------------------------------------------------------
async function computeFollowupList(rootId) {
  const tree = await loadTree(rootId);
  const { members } = analyzeTreeCached(tree, rootId, { useStoredLegForHeads: true });
  const inactive = members
    .filter((m) => m.kind === 'inactive')
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));

  const identityMap = await loadIdentities(inactive.map((m) => m.buyer_id));

  const data = inactive.map((node) => {
    const identity = identityMap.get(node.buyer_id) || {};
    return {
      buyer_id: node.buyer_id,
      parent_id: node.parent_id,
      depth: node.depth,
      leg_type: node.leg_type,
      status: node.status,
      name: pickValidName(identity.name, node.name) || `Associate #${node.buyer_id}`,
      self_pv: node.self_pv,
      current_pv: node.self_pv,
      repurchase_amt: node.repurchase_amt,
      mobile_no: pickMobile(identity) || null,
      district: identity.district || null,
      state: identity.state || null,
      post_village: identity.post_village || null,
      curr_pin: identity.curr_pin || null,
      max_pin: identity.max_pin || null,
      highest_pin: identity.highest_pin || 'ASSOCIATE BUYER',
      photo_url: pickPhoto(identity)
    };
  });
  return { success: true, data };
}

exports.getFollowupList = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const payload = await cachedCompute(`${rootId}|followup`, LIST_CACHE_TTL_MS * 2, () => computeFollowupList(rootId));
    return sendSafe(res, 200, payload);
  } catch (error) {
    console.error('Error in getFollowupList:', error.message);
    return sendSafe(res, 200, { success: true, data: [] });
  }
};

// ---------------------------------------------------------------------------
// GET /turnover-history
// ---------------------------------------------------------------------------
