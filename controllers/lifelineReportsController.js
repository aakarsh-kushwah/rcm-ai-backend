'use strict';

const core = require('../services/lifelineCore');
const alertService = require('../services/rcmAlertService');
const availKeysMemCache = new Map();
async function getAvailableMonthKeysFast(rootId) {
  const k = String(rootId);
  const hit = availKeysMemCache.get(k);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.keys;
  const historyRows = await safeTimeout(fetchTurnoverRows(rootId, 12).catch(() => []), 1200, []);
  const keys = await safeTimeout(getAvailableMonthKeys(rootId, historyRows).catch(() => []), 1200, []);
  if (Array.isArray(keys) && keys.length > 0) {
    availKeysMemCache.set(k, { at: Date.now(), keys });
  }
  return Array.isArray(keys) ? keys : [];
}
const ACTIVE_PURCHASERS_SOFT_MS = 3500;
const safeTimeout = (promise, ms, fallback) =>
  core && typeof core.withTimeout === 'function'
    ? core.withTimeout(promise, ms, fallback)
    : Promise.race([
        Promise.resolve(promise).catch(() => fallback),
        new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
      ]);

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

const getNewJoinings = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId || req.query.rootBuyerId);
    if (!rootId) return undefined;

    const focusId = safeNumber(req.query.memberId || req.query.focusBuyerId, rootId) || rootId;
    if (focusId !== rootId && !(await isInSubtree(rootId, focusId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }

    const historyMonths = Math.min(Math.max(Math.floor(safeNumber(req.query.months, 6)), 1), 12);
    const requestedMonthKey = String(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key || '').trim();
    const limit = Math.min(Math.max(safeNumber(req.query.limit, 5000), 1), 25000);

    const tree = await loadTree(rootId);
    const overview = await buildSubtreeOverview({
      tree,
      focusId,
      rootId,
      historyMonths,
      requestedMonthKey
    });

    const history = overview.joiningHistoryByMonth || [];
    const activeBucket = /^\d{6}$/.test(requestedMonthKey)
      ? (history.find((h) => h.monthKey === requestedMonthKey) || history[0])
      : history[0];

    const data = (activeBucket?.joinings || []).slice(0, limit);

    return sendSafe(res, 200, {
      success: true,
      rootBuyerId: rootId,
      buyerId: focusId,
      selectedMonthKey: activeBucket?.monthKey || monthKeyOf(new Date()),
      selectedMonthLabel: activeBucket?.monthLabel || monthLabelOf(new Date()),
      totalNewJoinings: activeBucket?.totalJoinings || 0,
      byLeg: activeBucket?.byLeg || {},
      months: history.map((h) => h.monthLabel),
      monthKeys: history.map((h) => h.monthKey),
      historySummary: history.map(({ joinings, ...summary }) => summary),
      history,
      data
    });
  } catch (error) {
    console.error('Error in getNewJoinings:', error.message);
    return sendSafe(res, 200, {
      success: true, totalNewJoinings: 0, months: [], history: [], data: [], warning: 'Could not load new joinings.'
    });
  }
};

// ---------------------------------------------------------------------------
// GET /active-builders/:buyerId
// ---------------------------------------------------------------------------
async function computeActiveBuilders({ rootId, requestedMonthKey, legFilter, limitPerLeg, fresh = false }) {
  const { tree, isPastMonth, monthKey, hasSnapshotData } = await loadMonthAdjustedTree(rootId, requestedMonthKey, { fresh });
  const { legs: rootDirectLegs, members } = analyzeTreeCached(tree, rootId, { useStoredLegForHeads: true });
  const subtreeStats = computeSubtreeStatsCached(tree, rootId);

  const rawBuilders = [];
  for (let i = 0; i < members.length; i += 1) {
    const node = members[i];
    if (isNodeTerminatedStrict(node)) continue;
    if (legFilter && node.leg_letter !== legFilter) continue;

    const directKids = tree.childrenMap.get(String(node.buyer_id)) || [];
    if (directKids.length < 2) continue;

    const orderedLegs = assignLegLetters(directKids, { useStoredLeg: false });
    const legStats = orderedLegs.map(({ head, letter }) => {
      const st = subtreeStats.get(String(head.buyer_id)) || { members: 1, active: 0, pv: 0, repurchase: 0 };
      const effectivePv = round2(Math.max(safeNumber(head.total_group_pv), st.pv));
      const effectiveRep = round2(st.repurchase);
      return {
        leg: letter,
        leg_type: `Leg ${letter}`,
        head_id: head.buyer_id,
        head_name: head.name || `Associate #${head.buyer_id}`,
        members: st.members,
        total_members: st.members,
        active_members: st.active,
        pv: effectivePv,
        total_pv: effectivePv,
        repurchase_amt: effectiveRep,
        has_business: effectivePv > 0 || effectiveRep > 0
      };
    });

    const legsWithBusiness = legStats.filter((l) => l.members > 0 && l.has_business);
    if (legsWithBusiness.length < 2) continue;

    const legA = legStats.find((l) => l.leg === 'A') || legStats[0];
    const legB = legStats.find((l) => l.leg === 'B') || legStats[1];
    const combinedLegPv = round2(legStats.reduce((sum, l) => sum + l.pv, 0));
    const selfPv = round2(node.self_pv);
    const totalPv = round2(Math.max(safeNumber(node.total_group_pv), round2(combinedLegPv + selfPv)));

    rawBuilders.push({
      node,
      directCount: directKids.length,
      selfPv,
      totalPv,
      activeLegsCount: legsWithBusiness.length,
      legA,
      legB,
      legStats
    });
  }

  rawBuilders.sort((a, b) =>
    b.totalPv - a.totalPv ||
    b.activeLegsCount - a.activeLegsCount ||
    a.node.buyer_id - b.node.buyer_id
  );

  const rawByLeg = {};
  rootDirectLegs.forEach((rl) => { rawByLeg[rl.letter] = []; });
  for (const rb of rawBuilders) {
    if (!rawByLeg[rb.node.leg_letter]) rawByLeg[rb.node.leg_letter] = [];
    rawByLeg[rb.node.leg_letter].push(rb);
  }

  const perLegSlices = {};
  Object.keys(rawByLeg).forEach((k) => { perLegSlices[k] = rawByLeg[k].slice(0, limitPerLeg); });

  const dataRaw = legFilter
    ? (perLegSlices[legFilter] || [])
    : rawBuilders.slice(0, limitPerLeg * Math.max(1, rootDirectLegs.length));

  const neededIdentityIds = new Set();
  rootDirectLegs.forEach((rl) => neededIdentityIds.add(rl.head.buyer_id));
  const includeNeeded = (rb) => {
    neededIdentityIds.add(rb.node.buyer_id);
    if (rb.legA) neededIdentityIds.add(rb.legA.head_id);
    if (rb.legB) neededIdentityIds.add(rb.legB.head_id);
  };
  Object.values(perLegSlices).forEach((list) => list.forEach(includeNeeded));
  dataRaw.forEach(includeNeeded);

  const identityMap = await loadIdentities([...neededIdentityIds]);

  const formatted = new Map();
  const toBuilder = (rb) => {
    const cached = formatted.get(rb.node.buyer_id);
    if (cached) return cached;

    const { node, directCount, selfPv, totalPv, activeLegsCount, legA, legB, legStats } = rb;
    const idRow = identityMap.get(node.buyer_id) || {};
    const enrichedLegs = legStats.map((ls) => ({
      ...ls,
      head_name: pickValidName(identityMap.get(ls.head_id)?.name, ls.head_name) || `Associate #${ls.head_id}`
    }));
    const enrichedA = enrichedLegs.find((l) => l.leg === (legA?.leg || 'A')) || enrichedLegs[0];
    const enrichedB = enrichedLegs.find((l) => l.leg === (legB?.leg || 'B')) || enrichedLegs[1];

    const builder = {
      buyer_id: node.buyer_id,
      parent_id: node.parent_id,
      name: pickValidName(idRow.name, node.name) || `Associate #${node.buyer_id}`,
      mobile_no: pickMobile(idRow) || null,
      district: idRow.district || null,
      state: idRow.state || null,
      highest_pin: pickPin(idRow) || 'ASSOCIATE BUYER',
      photo_url: pickPhoto(idRow),
      root_leg: node.leg_letter,
      root_leg_type: node.leg_type,
      self_pv: selfPv,
      total_pv: totalPv,
      total_group_pv: totalPv,
      leg_a_pv: enrichedA ? enrichedA.pv : 0,
      leg_b_pv: enrichedB ? enrichedB.pv : 0,
      leg_a_members: enrichedA ? enrichedA.members : 0,
      leg_b_members: enrichedB ? enrichedB.members : 0,
      active_legs_count: activeLegsCount,
      total_legs_count: enrichedLegs.length,
      children_count: directCount,
      legA: enrichedA,
      legB: enrichedB,
      legs: enrichedLegs
    };
    formatted.set(node.buyer_id, builder);
    return builder;
  };

  const buildersByLeg = {};
  const rootLegsMeta = rootDirectLegs.map((rl) => {
    const headIdentity = identityMap.get(rl.head.buyer_id) || {};
    const legPv = round2(Math.max(safeNumber(rl.head.total_group_pv), round2(rl.pv)));
    buildersByLeg[rl.letter] = (perLegSlices[rl.letter] || []).map(toBuilder);
    return {
      leg: rl.letter,
      leg_type: `Leg ${rl.letter}`,
      head_id: rl.head.buyer_id,
      head_name: pickValidName(headIdentity.name, rl.head.name) || `Associate #${rl.head.buyer_id}`,
      total_pv: legPv,
      total_members: rl.members,
      builders_count: (rawByLeg[rl.letter] || []).length
    };
  });

  return {
    success: true,
    selectedMonthKey: monthKey,
    isViewingPastMonth: isPastMonth,
    hasSnapshotData,
    rootLegs: rootLegsMeta,
    byLeg: buildersByLeg,
    count: rawBuilders.length,
    data: dataRaw.map(toBuilder)
  };
}

exports.getActiveBuilders = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const requestedMonthKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    const legFilter = String(req.query.leg || '').toUpperCase().replace(/^LEG\s*/, '').trim();
    const limitPerLeg = Math.min(Math.max(safeNumber(req.query.limit, 250), 1), 500);

    const forceRefresh = isForceRefreshReq(req);
    const cacheKey = `${rootId}|builders|${requestedMonthKey || 'live'}|${legFilter || 'all'}|${limitPerLeg}`;
    const payload = await cachedCompute(
      cacheKey,
      LIST_CACHE_TTL_MS,
      () => computeActiveBuilders({ rootId, requestedMonthKey, legFilter, limitPerLeg, fresh: forceRefresh }),
      { force: forceRefresh }
    );

    return sendSafe(res, 200, payload);
  } catch (error) {
    console.error('Error in getActiveBuilders:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to load active network builders.' });
  }
};

// ---------------------------------------------------------------------------
// GET /active-purchasers/:buyerId
// ---------------------------------------------------------------------------
function computePurchaserMetrics(node, snapRow = null) {
  const baseSelfPv = round2(safeNumber(node.self_pv, 0));
  const currentPv = round2(safeNumber(node.pv, baseSelfPv));
  const repurchaseAmt = round2(safeNumber(node.repurchase_amt, 0));

  const snapPv = snapRow ? round2(safeNumber(snapRow.self_pv ?? snapRow.pv, 0)) : 0;
  const snapAmt = snapRow ? round2(safeNumber(snapRow.repurchase_amt, 0)) : 0;

  let previousPv = 0;
  let addedPv = 0;
  let isRepeatPurchase = false;

  if (snapRow && (snapPv > 0 || snapAmt > 0)) {
    previousPv = snapPv > 0 ? snapPv : Math.max(baseSelfPv, currentPv);
    const latestPv = Math.max(currentPv, baseSelfPv);
    if (latestPv > previousPv + 0.01) {
      addedPv = round2(latestPv - previousPv);
      isRepeatPurchase = true;
    } else if (repurchaseAmt > snapAmt + 0.01 && snapAmt > 0) {
      addedPv = round2(repurchaseAmt - snapAmt);
      isRepeatPurchase = true;
    }
  } else if (currentPv > 0 && baseSelfPv > 0 && Math.abs(currentPv - baseSelfPv) > 0.01) {
    previousPv = Math.min(currentPv, baseSelfPv);
    addedPv = round2(Math.abs(currentPv - baseSelfPv));
    isRepeatPurchase = true;
  }

  const effectiveSelfPv = round2(Math.max(currentPv, baseSelfPv, previousPv + addedPv));
  const totalPv = round2(effectiveSelfPv);
  const purchaseCountInMonth = isRepeatPurchase ? 2 : 1;
  const isNewPurchaser = !isRepeatPurchase;

  return {
    self_pv: effectiveSelfPv,
    current_pv: effectiveSelfPv,
    previous_pv: round2(previousPv),
    added_pv: round2(addedPv),
    total_pv: totalPv,
    combined_pv: totalPv,
    repurchase_amt: repurchaseAmt,
    isNewPurchaser,
    is_new_purchaser: isNewPurchaser,
    isRepeatPurchase,
    is_repeat_purchase: isRepeatPurchase,
    purchaseCountInMonth,
    purchase_count_in_month: purchaseCountInMonth,
    purchaseLabel: isRepeatPurchase
      ? 'Second Time Purchase in Month'
      : 'New Purchaser (First Purchase in Month)'
  };
}

async function computeActivePurchasers({ rootId, requestedMonthKey, legFilter, limitPerLeg, fresh = false }) {
  const { tree, isPastMonth, monthKey, hasSnapshotData } = await loadMonthAdjustedTree(rootId, requestedMonthKey, { fresh });
  const { rootNode, legs: rootDirectLegs, members } = analyzeTreeCached(tree, rootId, { useStoredLegForHeads: true });

  const rootSelfActive = Boolean(rootNode && classifyNode(rootNode) === 'active');
  const allActiveNodes = members.filter((m) => m.kind === 'active');
  const allInactiveNodes = members.filter((m) => m.kind === 'inactive');
  const allTerminatedNodes = members.filter((m) => m.kind === 'terminated');

  const candidateIdsForSnap = allActiveNodes.map((m) => m.buyer_id);
  if (rootSelfActive && rootNode) candidateIdsForSnap.push(rootNode.buyer_id);

  const { currentKey } = getCurrentAndClosedMonthKeys();
  const activeKey = monthKey || currentKey;
  const prevMonthDate = new Date(
    parseInt(activeKey.slice(0, 4), 10),
    parseInt(activeKey.slice(4, 6), 10) - 2,
    1
  );
  const prevMonthKey = monthKeyOf(prevMonthDate);
  const snapMap = await safeTimeout(loadSnapshotMapForIds(candidateIdsForSnap, prevMonthKey), 2500, new Map());

  const metricsMap = new Map();
  const attachMetrics = (n) => {
    const m = computePurchaserMetrics(n, snapMap.get(n.buyer_id) || null);
    metricsMap.set(n.buyer_id, m);
    return m;
  };

  allActiveNodes.forEach(attachMetrics);
  if (rootSelfActive && rootNode) attachMetrics(rootNode);

  const sortPurchasers = (a, b) => {
    const ma = metricsMap.get(a.buyer_id) || {};
    const mb = metricsMap.get(b.buyer_id) || {};
    const newDiff = Number(Boolean(mb.isNewPurchaser)) - Number(Boolean(ma.isNewPurchaser));
    if (newDiff !== 0) return newDiff;
    return (
      safeNumber(mb.total_pv, b.self_pv) - safeNumber(ma.total_pv, a.self_pv) ||
      b.repurchase_amt - a.repurchase_amt ||
      a.buyer_id - b.buyer_id
    );
  };

  const allSorted = allActiveNodes.slice().sort(sortPurchasers);

  const nodesByLeg = {};
  rootDirectLegs.forEach((rl) => { nodesByLeg[rl.letter] = []; });
  for (const node of allSorted) {
    if (!nodesByLeg[node.leg_letter]) nodesByLeg[node.leg_letter] = [];
    nodesByLeg[node.leg_letter].push(node);
  }

  const legSlices = {};
  Object.keys(nodesByLeg).forEach((k) => { legSlices[k] = nodesByLeg[k].slice(0, limitPerLeg); });

  let responseNodes;
  let responseIsSelfOnly = false;
  if (legFilter === 'SELF') {
    responseNodes = [];
    responseIsSelfOnly = true;
  } else if (legFilter && legFilter !== 'ALL') {
    responseNodes = legSlices[legFilter] || [];
  } else {
    responseNodes = allSorted.slice(0, rootSelfActive ? Math.max(limitPerLeg - 1, 0) : limitPerLeg);
  }

  const neededIds = new Set();
  if (rootSelfActive) neededIds.add(rootNode.buyer_id);
  rootDirectLegs.forEach((rl) => neededIds.add(rl.head.buyer_id));
  Object.values(legSlices).forEach((list) => list.forEach((n) => neededIds.add(n.buyer_id)));
  responseNodes.forEach((n) => neededIds.add(n.buyer_id));

  const identityMap = await safeTimeout(loadIdentities([...neededIds]), 3000, new Map());

  const formatPurchaser = (node, legLetter, legLabelText) => {
    const idRow = identityMap.get(node.buyer_id) || {};
    const kidsCount = Math.max((tree.childrenMap.get(String(node.buyer_id)) || []).length, node.children_count || 0);
    const pm = metricsMap.get(node.buyer_id) || computePurchaserMetrics(node, snapMap.get(node.buyer_id) || null);
    return {
      buyer_id: node.buyer_id,
      parent_id: node.parent_id,
      name: pickValidName(idRow.name, node.name) || `Associate #${node.buyer_id}`,
      mobile_no: pickMobile(idRow) || null,
      district: idRow.district || null,
      state: idRow.state || null,
      highest_pin: pickPin(idRow) || 'ASSOCIATE BUYER',
      photo_url: pickPhoto(idRow),
      root_leg: legLetter,
      leg_type: legLabelText,
      self_pv: pm.self_pv,
      current_pv: pm.current_pv,
      previous_pv: pm.previous_pv,
      added_pv: pm.added_pv,
      total_pv: pm.total_pv,
      combined_pv: pm.combined_pv,
      repurchase_amt: pm.repurchase_amt,
      isNewPurchaser: pm.isNewPurchaser,
      is_new_purchaser: pm.is_new_purchaser,
      highlightNew: pm.isNewPurchaser,
      isRepeatPurchase: pm.isRepeatPurchase,
      is_repeat_purchase: pm.is_repeat_purchase,
      purchaseCountInMonth: pm.purchaseCountInMonth,
      purchase_count_in_month: pm.purchase_count_in_month,
      purchaseLabel: pm.purchaseLabel,
      children_count: kidsCount,
      status: node.status
    };
  };

  const formatted = new Map();
  const formatMember = (node) => {
    let item = formatted.get(node.buyer_id);
    if (!item) {
      item = formatPurchaser(node, node.leg_letter, node.leg_type);
      formatted.set(node.buyer_id, item);
    }
    return item;
  };

  const byLeg = {};
  const rootLegsMeta = rootDirectLegs.map((rl) => {
    const headIdentity = identityMap.get(rl.head.buyer_id) || {};
    const legPv = round2(Math.max(safeNumber(rl.head.total_group_pv), round2(rl.pv)));
    byLeg[rl.letter] = (legSlices[rl.letter] || []).map(formatMember);
    return {
      leg: rl.letter,
      leg_type: `Leg ${rl.letter}`,
      head_id: rl.head.buyer_id,
      head_name: pickValidName(headIdentity.name, rl.head.name) || `Associate #${rl.head.buyer_id}`,
      total_pv: legPv,
      total_members: rl.members,
      active_purchasers: (nodesByLeg[rl.letter] || []).length,
      inactive_members: rl.inactive,
      terminated_members: rl.terminated
    };
  });

  const selfPurchaser = rootSelfActive ? formatPurchaser(rootNode, 'SELF', 'Self') : null;

  let responseData;
  if (responseIsSelfOnly) {
    responseData = selfPurchaser ? [selfPurchaser] : [];
  } else if (legFilter && legFilter !== 'ALL') {
    responseData = responseNodes.map(formatMember);
  } else {
    const downline = responseNodes.map(formatMember);
    responseData = selfPurchaser ? [selfPurchaser, ...downline] : downline;
  }

  let newPurchasersCount = 0;
  let repeatPurchasersCount = 0;
  for (const n of allActiveNodes) {
    const m = metricsMap.get(n.buyer_id);
    if (m?.isRepeatPurchase) repeatPurchasersCount += 1;
    else newPurchasersCount += 1;
  }
  if (selfPurchaser) {
    if (selfPurchaser.isRepeatPurchase) repeatPurchasersCount += 1;
    else newPurchasersCount += 1;
  }

  const historyRows = await fetchTurnoverRows(rootId, 12).catch(() => []);
  const availKeys = await getAvailableMonthKeys(rootId, historyRows);

  return {
    success: true,
    selectedMonthKey: activeKey,
    isViewingPastMonth: isPastMonth,
    hasSnapshotData,
    availableMonthKeys: availKeys,
    totalActivePurchasers: allSorted.length + (rootSelfActive ? 1 : 0),
    downlineActivePurchasers: allSorted.length,
    totalInactiveMembers: allInactiveNodes.length,
    totalTerminatedMembers: allTerminatedNodes.length,
    newPurchasersCount,
    repeatPurchasersCount,
    selfPurchased: rootSelfActive,
    selfPurchaser,
    rootLegs: rootLegsMeta,
    byLeg,
    data: responseData.slice(0, limitPerLeg)
  };
}

exports.getActivePurchasers = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const requestedMonthKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    const legFilter = String(req.query.leg || '').toUpperCase().replace(/^LEG\s*/, '').trim();
    const limitPerLeg = Math.min(Math.max(safeNumber(req.query.limit, 1000), 1), 3000);

    const { currentKey } = getCurrentAndClosedMonthKeys();
    const isLiveMonthReq = !requestedMonthKey || requestedMonthKey === currentKey;
    const forceRefresh = isForceRefreshReq(req);
    if (isLiveMonthReq && typeof retrieveSessionSafely === 'function') {
      retrieveSessionSafely(rootId).then((sess) => {
        if (sess && typeof rcmGroupScraper.startBackgroundTreeCrawler === 'function') {
          const st = typeof getCrawlStatusSafe === 'function' ? getCrawlStatusSafe(rootId) : null;
          const alreadyCrawling = Boolean(st && st.running);
          if (!alreadyCrawling) {
            const nowD = new Date();
            rcmGroupScraper.startBackgroundTreeCrawler({
              session: sess,
              buyerId: String(rootId),
              month: nowD.getMonth() + 1,
              year: nowD.getFullYear(),
              forceFullCrawl: false
            });
          }
        }
      }).catch(() => {});
    }
    // FAST_SQL_ACTIVE_PURCHASERS_PRIMARY: Serve live month directly from indexed rcm_active_view (< 300ms, 0 tree rebuild)
    if (isLiveMonthReq) {
      try {
        const _apCache = global.__apFastCache || (global.__apFastCache = new Map());
        const _apKey = `${rootId}:${currentKey}:${legFilter || 'ALL'}:${limitPerLeg}`;
        const _apHit = !forceRefresh ? _apCache.get(_apKey) : null;
        if (_apHit && (Date.now() - _apHit.at) < 45000) {
          return res.json(_apHit.payload);
        }
        const _origJson = res.json.bind(res);
        res.json = (body) => {
          try { if (body && body.success !== false) _apCache.set(_apKey, { at: Date.now(), payload: body }); } catch {}
          return _origJson(body);
        };
        const [viewRows, stateRows, availKeys] = await Promise.all([
          safeTimeout(
            select(
              `SELECT buyer_id, parent_id, leg, depth, name, self_pv, amt, purchase_count, prev_pv, last_added_pv, first_purchase_at, last_purchase_at, reactivated
                 FROM rcm_active_view
                WHERE owner_id = :rootId AND month_key = :monthKey AND self_pv > 0
                ORDER BY self_pv DESC, amt DESC, buyer_id ASC
                LIMIT 25000`,
              { rootId: Number(rootId), monthKey: currentKey }
            ).catch(() => []),
            4500,
            []
          ),
          safeTimeout(
            select(
              `SELECT buyers, total_members, inactive_members, terminated_members, macro_pv
                 FROM rcm_sync_state
                WHERE owner_id = :rootId AND month_key = :monthKey
                LIMIT 1`,
              { rootId: Number(rootId), monthKey: currentKey }
            ).catch(() => []),
            1500,
            []
          ),
          getAvailableMonthKeysFast(rootId)
        ]);

        if (Array.isArray(viewRows) && viewRows.length > 0) {
          const st = stateRows[0] || {};
          const rIdNum = Number(rootId);
          let selfRaw = null;
          const downlineRaw = [];
          for (const r of viewRows) {
            if (Number(r.buyer_id) === rIdNum) selfRaw = r;
            else downlineRaw.push(r);
          }

          const rawByLeg = {};
          for (const r of downlineRaw) {
            const lk = String(r.leg || '').toUpperCase().replace(/^LEG\s*/, '').trim() || 'OTHER';
            if (!rawByLeg[lk]) rawByLeg[lk] = [];
            rawByLeg[lk].push(r);
          }

          // Load identities only for needed rows (bounded timeout so response stays instant)
          const needIds = [];
          if (selfRaw) needIds.push(rIdNum);
          const targetDownline = (legFilter && legFilter !== 'ALL' && legFilter !== 'SELF')
            ? (rawByLeg[legFilter] || [])
            : downlineRaw;
          for (const r of targetDownline.slice(0, limitPerLeg)) {
            needIds.push(Number(r.buyer_id));
          }
          const idMap = needIds.length > 0
            ? await safeTimeout(loadIdentities(needIds).catch(() => new Map()), 1800, new Map())
            : new Map();

          const formatViewRow = (r, isSelf = false) => {
            const bid = Number(r.buyer_id);
            const idInfo = idMap.get(bid) || {};
            const lk = isSelf ? 'SELF' : (String(r.leg || '').toUpperCase().replace(/^LEG\s*/, '').trim() || 'OTHER');
            const pv = round2(safeNumber(r.self_pv, 0));
            const prevPv = round2(safeNumber(r.prev_pv, 0));
            const addedPv = round2(safeNumber(r.last_added_pv, Math.max(0, pv - prevPv)));
            const pCount = Math.max(1, Math.floor(safeNumber(r.purchase_count, 1)));
            const isRepeat = pCount >= 2 || (prevPv > 0 && addedPv > 0);
            const isReact = Boolean(Number(r.reactivated));
            const amt = round2(safeNumber(r.amt, 0));
            return {
              buyer_id: bid,
              parent_id: r.parent_id ? Number(r.parent_id) : null,
              depth: safeNumber(r.depth, 0),
              name: pickValidName(idInfo.name, r.name) || `Associate #${bid}`,
              mobile_no: pickMobile(idInfo) || null,
              district: idInfo.district || null,
              state: idInfo.state || null,
              highest_pin: idInfo.highest_pin || null,
              display_wall: idInfo.highest_pin || 'ASSOCIATE BUYER',
              custom_photo_url: idInfo.custom_photo_url || null,
              profile_photo_url: idInfo.profile_photo_url || null,
              photo_url: pickPhoto(idInfo),
              leg_letter: lk,
              root_leg: lk,
              leg_type: isSelf ? 'Self' : `Leg ${lk}`,
              self_pv: pv,
              current_pv: pv,
              previous_pv: prevPv,
              added_pv: addedPv,
              total_pv: pv,
              combined_pv: pv,
              repurchase_amt: amt,
              isNewPurchaser: !isRepeat,
              is_new_purchaser: !isRepeat,
              highlightNew: !isRepeat,
              isRepeatPurchase: isRepeat,
              is_repeat_purchase: isRepeat,
              purchaseCountInMonth: pCount,
              purchase_count_in_month: pCount,
              isReactivation: isReact,
              is_reactivation: isReact,
              first_purchase_at: r.first_purchase_at || null,
              last_purchase_at: r.last_purchase_at || null,
              status: 'ACTIVE'
            };
          };

          const selfPurchaser = selfRaw ? formatViewRow(selfRaw, true) : null;
          const byLeg = {};
          const rootLegs = Object.keys(rawByLeg)
            .sort((a, b) => a.localeCompare(b))
            .map((lk) => {
              const legRows = rawByLeg[lk];
              byLeg[lk] = legRows.slice(0, limitPerLeg).map((r) => formatViewRow(r, false));
              const legPvSum = round2(legRows.reduce((s, x) => s + safeNumber(x.self_pv, 0), 0));
              return {
                leg: lk,
                leg_letter: lk,
                leg_type: `Leg ${lk}`,
                leg_label: `Leg ${lk}`,
                total_pv: legPvSum,
                active_purchasers: legRows.length,
                active_purchasers_count: legRows.length
              };
            });

          let responseData;
          if (legFilter === 'SELF') {
            responseData = selfPurchaser ? [selfPurchaser] : [];
          } else if (legFilter && legFilter !== 'ALL') {
            responseData = (byLeg[legFilter] || []).slice(0, limitPerLeg);
          } else {
            const downlineFmt = downlineRaw.slice(0, limitPerLeg).map((r) => formatViewRow(r, false));
            responseData = (selfPurchaser ? [selfPurchaser, ...downlineFmt] : downlineFmt).slice(0, limitPerLeg);
          }

          let newCount = 0;
          let repeatCount = 0;
          for (const r of viewRows) {
            const isRep = safeNumber(r.purchase_count, 1) >= 2 || (safeNumber(r.prev_pv, 0) > 0 && safeNumber(r.last_added_pv, 0) > 0);
            if (isRep) repeatCount += 1;
            else newCount += 1;
          }

          return sendSafe(res, 200, {
            success: true,
            fastSql: true,
            selectedMonthKey: currentKey,
            isViewingPastMonth: false,
            hasSnapshotData: true,
            availableMonthKeys: availKeys,
            totalActivePurchasers: downlineRaw.length + (selfPurchaser ? 1 : 0),
            downlineActivePurchasers: downlineRaw.length,
            totalInactiveMembers: safeNumber(st.inactive_members, 0),
            totalTerminatedMembers: safeNumber(st.terminated_members, 0),
            newPurchasersCount: newCount,
            repeatPurchasersCount: repeatCount,
            selfPurchased: Boolean(selfPurchaser),
            selfPurchaser,
            rootLegs,
            byLeg,
            data: responseData
          });
        }
      } catch (fastErr) {
        console.warn('[FAST ACTIVE PURCHASERS SQL FALLBACK]:', fastErr.message);
      }
    }

    const cacheKey = `${rootId}|purchasers|${requestedMonthKey || 'live'}|${legFilter || 'all'}|${limitPerLeg}`;
    const computePromise = cachedCompute(
      cacheKey,
      LIST_CACHE_TTL_MS,
      () => computeActivePurchasers({ rootId, requestedMonthKey, legFilter, limitPerLeg, fresh: isForceRefreshReq(req) }),
      { force: forceRefresh }
    );

    let payload = null;
    let timedOutSoft = false;
    await Promise.race([
      computePromise.then((val) => { payload = val; }).catch((err) => { console.warn('[ACTIVE PURCHASERS COMPUTE WARN]:', err?.message || err); }),
      new Promise((resolve) => setTimeout(() => { timedOutSoft = true; resolve(); }, ACTIVE_PURCHASERS_SOFT_MS))
    ]);

    if (payload) {
      return sendSafe(res, 200, payload);
    }

    // If cold graph/TiDB is still building, warm in background and return fast DB view/stale cache instead of 504
    computePromise.catch(() => {});
    const staleHit = typeof responseCache !== 'undefined' && responseCache && typeof responseCache.get === 'function' ? responseCache.get(cacheKey) : null;
    if (staleHit?.value) {
      return sendSafe(res, 200, { ...staleHit.value, stale: true, warming: true });
    }

    const activeMonth = requestedMonthKey || currentKey;
    const [viewRows, stateRows] = await Promise.all([
      safeTimeout(
        select(`SELECT buyer_id, parent_id, leg, name, self_pv, amt, purchase_count, prev_pv, last_added_pv, reactivated
             FROM rcm_active_view
            WHERE owner_id = :rootId AND month_key = :monthKey
            ORDER BY self_pv DESC
            LIMIT :lim`, { rootId: Number(rootId), monthKey: activeMonth, lim: Math.min(limitPerLeg, 3000) }).catch(() => []),
        2000,
        []
      ),
      safeTimeout(
        select(`SELECT buyers, total_members, inactive_members, terminated_members, macro_pv
             FROM rcm_sync_state
            WHERE owner_id = :rootId AND month_key = :monthKey
            LIMIT 1`, { rootId: Number(rootId), monthKey: activeMonth }).catch(() => []),
        1500,
        []
      )
    ]);

    const st = stateRows[0] || {};
    const fallbackRows = (Array.isArray(viewRows) ? viewRows : []).map((r) => {
      const pv = (typeof round2 === 'function' ? round2 : (v) => Math.round(Number(v || 0) * 100) / 100)(safeNumber(r.self_pv, 0));
      const prevPv = (typeof round2 === 'function' ? round2 : (v) => Math.round(Number(v || 0) * 100) / 100)(safeNumber(r.prev_pv, 0));
      const addedPv = (typeof round2 === 'function' ? round2 : (v) => Math.round(Number(v || 0) * 100) / 100)(safeNumber(r.last_added_pv, Math.max(0, pv - prevPv)));
      const isRepeat = safeNumber(r.purchase_count, 1) >= 2 || addedPv > 0;
      return {
        buyer_id: Number(r.buyer_id),
        parent_id: r.parent_id ? Number(r.parent_id) : null,
        name: r.name || `Associate #${r.buyer_id}`,
        root_leg: r.leg || '',
        leg_type: r.leg ? `Leg ${r.leg}` : '',
        self_pv: pv,
        current_pv: pv,
        previous_pv: prevPv,
        added_pv: addedPv,
        total_pv: pv,
        combined_pv: pv,
        repurchase_amt: (typeof round2 === 'function' ? round2 : (v) => Math.round(Number(v || 0) * 100) / 100)(safeNumber(r.amt, 0)),
        isNewPurchaser: !isRepeat,
        is_new_purchaser: !isRepeat,
        highlightNew: !isRepeat,
        isRepeatPurchase: isRepeat,
        is_repeat_purchase: isRepeat,
        purchaseCountInMonth: isRepeat ? 2 : 1,
        purchase_count_in_month: isRepeat ? 2 : 1,
        isReactivation: Boolean(Number(r.reactivated)),
        status: 'ACTIVE'
      };
    });

    const fallbackByLeg = {};
    for (const row of fallbackRows) {
      const lk = row.root_leg || 'OTHER';
      if (!fallbackByLeg[lk]) fallbackByLeg[lk] = [];
      fallbackByLeg[lk].push(row);
    }
    const fallbackRootLegs = Object.keys(fallbackByLeg)
      .sort((a, b) => a.localeCompare(b))
      .map((lk) => ({
        leg_letter: lk,
        leg_label: `Leg ${lk}`,
        active_purchasers_count: fallbackByLeg[lk].length
      }));
    const filteredFallback = legFilter ? (fallbackByLeg[legFilter] || []) : fallbackRows;

    return sendSafe(res, 200, {
      success: true,
      warming: timedOutSoft,
      selectedMonthKey: activeMonth,
      isViewingPastMonth: false,
      hasSnapshotData: fallbackRows.length > 0,
      totalActivePurchasers: Math.max(safeNumber(st.buyers, 0), fallbackRows.length),
      downlineActivePurchasers: Math.max(safeNumber(st.buyers, 0), fallbackRows.length),
      totalInactiveMembers: safeNumber(st.inactive_members, 0),
      totalTerminatedMembers: safeNumber(st.terminated_members, 0),
      newPurchasersCount: fallbackRows.filter((x) => x.isNewPurchaser).length,
      repeatPurchasersCount: fallbackRows.filter((x) => x.isRepeatPurchase).length,
      selfPurchased: false,
      selfPurchaser: null,
      rootLegs: fallbackRootLegs,
      byLeg: fallbackByLeg,
      data: filteredFallback.slice(0, limitPerLeg)
    });
  } catch (error) {
    console.error('Error in getActivePurchasers:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to load active purchasers.' });
  }
};

// ---------------------------------------------------------------------------
// GET /assistant-query  (Paginated + Accurate Active, Inactive & Terminated)
// ---------------------------------------------------------------------------
exports.getAssistantQuery = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.query.buyerId || req.query.rootBuyerId);
    if (!rootId) return undefined;

    const queryString = String(req.query.query || req.query.q || 'all').trim();
    const requestedMonthKey = String(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key || '').trim();
    const page = Math.max(1, Math.floor(safeNumber(req.query.page, 1)));
    const limit = Math.min(Math.max(safeNumber(req.query.limit, 50), 1), 5000);
    const offset = (page - 1) * limit;
    const monthCount = Math.min(Math.max(Math.floor(safeNumber(req.query.months, 3)), 1), 12);
    const parsed = parseQuery(queryString) || {};

    const legRaw = req.query.leg || parsed.leg || '';
    const legFilter = String(legRaw).toUpperCase().replace(/^LEG\s*/, '').trim();

    const now = new Date();
    const actualCurrentKey = monthKeyOf(now);
    let baseDate = now;
    if (/^\d{6}$/.test(requestedMonthKey)) {
      baseDate = new Date(
        parseInt(requestedMonthKey.slice(0, 4), 10),
        parseInt(requestedMonthKey.slice(4, 6), 10) - 1,
        1
      );
    }

    const dynamicMonths = [];
    for (let i = 0; i < monthCount; i += 1) {
      const d = new Date(baseDate.getFullYear(), baseDate.getMonth() - i, 1);
      const key = monthKeyOf(d);
      const isLive = key === actualCurrentKey;
      dynamicMonths.push({
        key,
        isLive,
        label: `${monthLabelOf(d)} (${isLive ? 'Current / Live' : 'Closed'})`
      });
    }
    const monthKeys = dynamicMonths.map((m) => m.key);
    const monthLabels = dynamicMonths.map((m) => m.label);
    const isSelectedCurrentMonth = dynamicMonths[0]?.isLive === true;

    const wantsTerminated = /\bterminated\b/i.test(queryString);
    const wantsInactive = /\b(inactive|zero\s*pv|0\s*pv|pv\s*=\s*0)\b/i.test(queryString);

    // FAST_SQL_ASSISTANT_QUERY_PRIMARY: Serve live active buyers & leg filters directly from indexed rcm_active_view
    const isSimpleActiveSqlQuery =
      isSelectedCurrentMonth &&
      !wantsTerminated &&
      !wantsInactive &&
      parsed.targetPv !== 0 &&
      !parsed.pureConsumers &&
      !parsed.search &&
      !parsed.pin &&
      !parsed.name &&
      !parsed.buyerId &&
      (!queryString || /^(all|active|purchasers?|buyers?|leg\s*[a-z]|pv\s*[><=]+\s*\d+)$/i.test(queryString.trim()));

    if (isSimpleActiveSqlQuery) {
      try {
        const hasViewRows = await safeTimeout(
          select(
            'SELECT 1 AS ok FROM rcm_active_view WHERE owner_id = :rootId AND month_key = :mKey LIMIT 1',
            { rootId: Number(rootId), mKey: actualCurrentKey }
          ).catch(() => []),
          1200,
          []
        );

        if (Array.isArray(hasViewRows) && hasViewRows.length > 0) {
          const whereParts = ['owner_id = :rootId', 'month_key = :mKey', 'buyer_id <> :rootId', 'self_pv > 0'];
          const params = { rootId: Number(rootId), mKey: actualCurrentKey };
          if (legFilter && legFilter !== 'ALL') {
            whereParts.push('UPPER(TRIM(leg)) = :legFilter');
            params.legFilter = legFilter;
          }
          if (parsed.minPv !== null && parsed.minPv !== undefined) {
            whereParts.push('self_pv >= :minPv');
            params.minPv = Number(parsed.minPv);
          }
          if (parsed.maxPv !== null && parsed.maxPv !== undefined) {
            whereParts.push('self_pv <= :maxPv');
            params.maxPv = Number(parsed.maxPv);
          }
          if (parsed.targetPv !== null && parsed.targetPv !== undefined) {
            whereParts.push('self_pv = :targetPv');
            params.targetPv = Number(parsed.targetPv);
          }
          const whereSql = whereParts.join(' AND ');
          const safeLim = Math.max(1, Math.min(5000, Math.floor(limit)));
          const safeOff = Math.max(0, Math.floor(offset));

          const [countRows, pageRows] = await Promise.all([
            safeTimeout(select(`SELECT COUNT(*) AS total FROM rcm_active_view WHERE ${whereSql}`, params).catch(() => []), 2000, []),
            safeTimeout(
              select(
                `SELECT buyer_id, parent_id, leg, depth, name, self_pv, amt
                   FROM rcm_active_view
                  WHERE ${whereSql}
                  ORDER BY self_pv DESC, amt DESC, buyer_id ASC
                  LIMIT ${safeLim} OFFSET ${safeOff}`,
                params
              ).catch(() => []),
              2500,
              []
            )
          ]);

          const totalCount = safeNumber(countRows[0]?.total, pageRows.length);
          const pageIds = pageRows.map((r) => Number(r.buyer_id));
          const pastMonthKeys = monthKeys.slice(1);
          const querySnapKeys = [...new Set(pastMonthKeys.flatMap((k) => [k, dashedMonthKey(k)]))];
          const snapMap = new Map();

          const [idMap] = await Promise.all([
            pageIds.length > 0
              ? safeTimeout(loadIdentities(pageIds).catch(() => new Map()), 2000, new Map())
              : Promise.resolve(new Map()),
            (async () => {
              if (!MemberMonthlySnapshot || pageIds.length === 0 || querySnapKeys.length === 0) return;
              const snaps = await safeTimeout(
                MemberMonthlySnapshot.findAll({
                  where: { buyer_id: pageIds, month_key: querySnapKeys },
                  raw: true
                }).catch(() => []),
                2000,
                []
              );
              for (const s of snaps) {
                const bid = Number(s.buyer_id);
                const ck = cleanMonthKey(s.month_key) || String(s.month_key);
                if (!snapMap.has(bid)) snapMap.set(bid, {});
                snapMap.get(bid)[ck] = {
                  pv: round2(safeNumber(firstDefined(s.pv, s.self_pv, s.current_pv))),
                  purchase_amt: round2(safeNumber(firstDefined(s.purchase_amt, s.repurchase_amt)))
                };
              }
            })()
          ]);

          const fastRows = pageRows.map((r) => {
            const bid = Number(r.buyer_id);
            const identity = idMap.get(bid) || {};
            const snaps = snapMap.get(bid) || {};
            const lk = String(r.leg || '').toUpperCase().replace(/^LEG\s*/, '').trim() || '';
            const livePv = round2(safeNumber(r.self_pv, 0));
            const liveAmt = round2(safeNumber(r.amt, 0));
            const monthlyPv = {};
            const monthlyPurchaseAmt = {};
            let totalPv = 0;
            dynamicMonths.forEach((m, idx) => {
              const snap = snaps[m.key];
              const pv = idx === 0 ? livePv : round2(safeNumber(snap?.pv, 0));
              const amt = idx === 0 ? liveAmt : round2(safeNumber(snap?.purchase_amt, 0));
              monthlyPv[m.label] = pv;
              monthlyPurchaseAmt[m.label] = amt;
              totalPv = round2(totalPv + pv);
            });
            return {
              buyer_id: bid,
              parent_id: r.parent_id ? Number(r.parent_id) : null,
              depth: safeNumber(r.depth, 0),
              name: pickValidName(identity.name, r.name) || `Associate #${bid}`,
              mobile_no: pickMobile(identity) || null,
              district: identity.district || null,
              state: identity.state || null,
              display_wall: identity.highest_pin || 'ASSOCIATE BUYER',
              leg_letter: lk,
              leg_type: lk ? `Leg ${lk}` : '',
              current_month_pv: livePv,
              self_pv: livePv,
              repurchase_amt: liveAmt,
              monthly_pv: monthlyPv,
              monthly_purchase_amt: monthlyPurchaseAmt,
              total_pv: totalPv,
              status: 1,
              statusLabel: 'ACTIVE',
              kyc_status: identity.kyc_status || null,
              custom_photo_url: identity.custom_photo_url || null,
              profile_photo_url: identity.profile_photo_url || null,
              photo_url: pickPhoto(identity)
            };
          });

          return sendSafe(res, 200, {
            success: true,
            fastSql: true,
            rootBuyerId: rootId,
            months: monthLabels,
            monthKeys,
            page,
            limit,
            hasMore: offset + fastRows.length < totalCount && fastRows.length === limit,
            count: totalCount,
            data: fastRows
          });
        }
      } catch (fastAqErr) {
        console.warn('[FAST ASSISTANT QUERY SQL FALLBACK]:', fastAqErr.message);
      }
    }

    const { tree } = await loadMonthAdjustedTree(rootId, requestedMonthKey);
    if (res.headersSent || res.writableEnded) return undefined;

    const { members } = analyzeTreeCached(tree, rootId, { useStoredLegForHeads: true });
    if (members.length === 0) {
      return sendSafe(res, 200, {
        success: true,
        months: monthLabels,
        monthKeys,
        page,
        limit,
        hasMore: false,
        count: 0,
        data: []
      });
    }



    const preFiltered = [];
    for (const node of members) {
      if (legFilter && node.leg_letter !== legFilter) continue;
      const isTerm = isNodeTerminatedStrict(node);

      if (wantsTerminated) {
        if (!isTerm) continue;
      } else if (isTerm) {
        continue;
      }

      const hasPurchase = safeNumber(node.pv) > 0 || safeNumber(node.repurchase_amt) > 0;
      if (wantsInactive) {
        if (hasPurchase) continue;
      } else if (!wantsTerminated && parsed.targetPv !== 0 && !hasPurchase) {
        continue;
      }

      if (parsed.minPv !== null && parsed.minPv !== undefined && node.pv < parsed.minPv) continue;
      if (parsed.maxPv !== null && parsed.maxPv !== undefined && node.pv > parsed.maxPv) continue;
      if (parsed.targetPv !== null && parsed.targetPv !== undefined && node.pv !== parsed.targetPv) continue;
      preFiltered.push(node);
    }

    if (wantsInactive || wantsTerminated) {
      preFiltered.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')) || a.buyer_id - b.buyer_id);
    } else {
      preFiltered.sort((a, b) => b.pv - a.pv || b.repurchase_amt - a.repurchase_amt || a.buyer_id - b.buyer_id);
    }

    const canFastSlice = isSelectedCurrentMonth && !parsed.pureConsumers;
    const totalMatchedCount = preFiltered.length;
    const candidates = canFastSlice
      ? preFiltered.slice(offset, offset + limit)
      : preFiltered.slice(0, Math.min(preFiltered.length, Math.max(offset + limit, 1500)));

    const candidateIds = candidates.map((n) => n.buyer_id);
    const snapshotMap = new Map();

    const queryMonthKeys = [...new Set(monthKeys.flatMap((k) => [k, dashedMonthKey(k)]))];
    const loadSnapshots = async () => {
      if (!MemberMonthlySnapshot || candidateIds.length === 0) return;
      const parts = chunk(candidateIds, 1000);
      for (let i = 0; i < parts.length; i += 4) {
        const results = await Promise.all(
          parts.slice(i, i + 4).map((part) =>
            MemberMonthlySnapshot.findAll({
              where: { buyer_id: part, month_key: queryMonthKeys },
              raw: true
            }).catch(() => [])
          )
        );
        for (const snaps of results) {
          snaps.forEach((s) => {
            const id = Number(s.buyer_id);
            const cleanSnapKey = cleanMonthKey(s.month_key) || String(s.month_key);
            if (!snapshotMap.has(id)) snapshotMap.set(id, {});
            snapshotMap.get(id)[cleanSnapKey] = {
              pv: round2(safeNumber(firstDefined(s.pv, s.self_pv, s.current_pv))),
              purchase_amt: round2(safeNumber(firstDefined(s.purchase_amt, s.repurchase_amt)))
            };
          });
        }
      }
    };

    const [identityMap] = await Promise.all([
      safeTimeout(loadIdentities(candidateIds), 3500, new Map()),
      safeTimeout(loadSnapshots(), 3500, undefined)
    ]);

    if (res.headersSent || res.writableEnded) return undefined;

    const rows = [];
    for (const node of candidates) {
      const identity = identityMap.get(node.buyer_id) || {};
      const isTerm = isNodeTerminatedStrict(node, identity);
      if (wantsTerminated && !isTerm) continue;
      if (!wantsTerminated && isTerm) continue;
      if (parsed.pureConsumers && identity.highest_pin) continue;

      const snaps = snapshotMap.get(node.buyer_id) || {};
      const monthlyPv = {};
      const monthlyPurchaseAmt = {};
      let totalPv = 0;

      dynamicMonths.forEach((m, idx) => {
        const snap = snaps[m.key];
        const pv = (typeof round2 === 'function' ? round2 : (v) => Math.round(Number(v || 0) * 100) / 100)(
          m.isLive
            ? firstPositive(node.pv, snap?.pv)
            : (idx === 0 ? firstPositive(snap?.pv, node.pv) : safeNumber(snap?.pv))
        );
        const amt = round2(
          m.isLive
            ? firstPositive(node.repurchase_amt, snap?.purchase_amt)
            : (idx === 0 ? firstPositive(snap?.purchase_amt, node.repurchase_amt) : safeNumber(snap?.purchase_amt))
        );
        monthlyPv[m.label] = pv;
        monthlyPurchaseAmt[m.label] = amt;
        totalPv = round2(totalPv + pv);
      });

      const selectedMonthPv = monthlyPv[dynamicMonths[0].label] || 0;
      const selectedMonthAmt = monthlyPurchaseAmt[dynamicMonths[0].label] || 0;

      if (wantsInactive && (selectedMonthPv > 0 || selectedMonthAmt > 0)) continue;

      if (!isSelectedCurrentMonth) {
        if (parsed.minPv !== null && parsed.minPv !== undefined && selectedMonthPv < parsed.minPv) continue;
        if (parsed.maxPv !== null && parsed.maxPv !== undefined && selectedMonthPv > parsed.maxPv) continue;
        if (parsed.targetPv !== null && parsed.targetPv !== undefined && selectedMonthPv !== parsed.targetPv) continue;
      }

      rows.push({
        buyer_id: node.buyer_id,
        parent_id: node.parent_id,
        depth: node.depth,
        name: pickValidName(identity.name, node.name) || `Associate #${node.buyer_id}`,
        mobile_no: pickMobile(identity) || null,
        district: identity.district || null,
        state: identity.state || null,
        display_wall: identity.highest_pin || (isTerm ? 'TERMINATED' : 'ASSOCIATE BUYER'),
        leg_letter: node.leg_letter,
        leg_type: node.leg_type,
        current_month_pv: selectedMonthPv, self_pv: round2(Number(isSelectedCurrentMonth ? (node.self_pv || selectedMonthPv || 0) : (selectedMonthPv || node.self_pv || 0))),
        repurchase_amt: selectedMonthAmt,
        monthly_pv: monthlyPv,
        monthly_purchase_amt: monthlyPurchaseAmt,
        total_pv: totalPv,
        status: isTerm ? 0 : node.status,
        statusLabel: isTerm ? 'TERMINATED' : 'ACTIVE',
        kyc_status: node.kyc_status || identity.kyc_status || (isTerm ? 'Terminated' : null),
        custom_photo_url: identity.custom_photo_url || null,
        profile_photo_url: identity.profile_photo_url || null,
        photo_url: pickPhoto(identity)
      });
    }

    if (!canFastSlice) {
      if (wantsInactive || wantsTerminated) {
        rows.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')) || a.buyer_id - b.buyer_id);
      } else {
        rows.sort((a, b) => b.current_month_pv - a.current_month_pv || b.repurchase_amt - a.repurchase_amt);
      }
    }

    const finalData = canFastSlice ? rows : rows.slice(offset, offset + limit);
    const skippedInSlice = Math.max(0, candidates.length - rows.length);
    const finalCount = canFastSlice
      ? (offset === 0 && rows.length === 0 ? 0 : Math.max(rows.length, totalMatchedCount - skippedInSlice))
      : rows.length;

    return sendSafe(res, 200, {
      success: true,
      rootBuyerId: rootId,
      months: monthLabels,
      monthKeys,
      page,
      limit,
      hasMore: offset + finalData.length < finalCount && finalData.length === limit,
      count: finalCount,
      data: finalData
    });
  } catch (error) {
    console.error('Error in getAssistantQuery:', error.message);
    return sendSafe(res, 200, {
      success: true,
      months: [],
      page: 1,
      limit: 50,
      hasMore: false,
      count: 0,
      data: [],
      warning: 'Could not build matrix.'
    });
  }
};

// ---------------------------------------------------------------------------
// GET /member/:buyerId
// ---------------------------------------------------------------------------

exports.assistantQuery = exports.getAssistantQuery;
exports.activePurchasers = exports.getActivePurchasers;
exports.getNewJoinings = getNewJoinings;
exports.newJoinings = getNewJoinings;
exports.getNewJoiningsList = getNewJoinings;

exports.getGroupAlerts = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId || req.query.rootBuyerId);
    if (!rootId) return undefined;

    const type = String(req.query.type || 'ALL').trim().toUpperCase();
    const limit = Math.min(Math.max(safeNumber(req.query.limit, 120), 1), 250);
    let { alerts, unreadCount } = await alertService.getAlertsForOwner(rootId, { type, limit });
    const hasJoiningAlert = alerts.some((a) => String(a.alert_type || '').toUpperCase() === 'NEW_JOINING');
    if (!hasJoiningAlert && typeof alertService.syncJoiningsFromTree === 'function') {
      global.__rcmJoiningBackfillAt = global.__rcmJoiningBackfillAt || new Map();
      const lastAt = global.__rcmJoiningBackfillAt.get(String(rootId)) || 0;
      if (Date.now() - lastAt > 10 * 60 * 1000) {
        global.__rcmJoiningBackfillAt.set(String(rootId), Date.now());
        setImmediate(() => {
          safeTimeout(loadTree(rootId), 4000, null)
            .then((tree) => {
              if (tree && tree.nodeMap && tree.nodeMap.size > 0) {
                return safeTimeout(alertService.syncJoiningsFromTree(rootId, tree), 5000, 0);
              }
              return 0;
            })
            .catch(() => {});
        });
      }
    }
    const autoBackfilledJoinings = false;

    return sendSafe(res, 200, {
      success: true,
      buyerId: rootId,
      unreadCount,
      data: alerts
    });
  } catch (err) {
    console.warn('Error in getGroupAlerts:', err.message);
    return sendSafe(res, 200, { success: true, unreadCount: 0, data: [] });
  }
};

exports.markGroupAlertsRead = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.body?.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const alertIds = Array.isArray(req.body?.alertIds) ? req.body.alertIds : null;
    await alertService.markAlertsRead(rootId, alertIds);
    return sendSafe(res, 200, { success: true });
  } catch (err) {
    return sendSafe(res, 200, { success: false, message: err.message });
  }
};

exports.clearGroupAlerts = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId || req.body?.buyerId);
    if (!rootId) return undefined;

    await alertService.clearAlertsForOwner(rootId);
    return sendSafe(res, 200, { success: true });
  } catch (err) {
    return sendSafe(res, 200, { success: false, message: err.message });
  }
};
