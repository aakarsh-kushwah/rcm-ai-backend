/* rcm-step5-node-search */
/* rcm-step3c-node-profile */
/* rcm-step3a-member-profile */
'use strict';

const core = require('../services/lifelineCore');
const alertService = require('../services/rcmAlertService');
const { DownlineNode } = require('../models');
const liveSearchFreshMap = new Map();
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

exports.getMemberFullProfile = async (req, res) => {
  try {
    setNoStore(res);
    const memberId = safeNumber(req.params.buyerId || req.query.buyerId, 0);
    if (!memberId) return sendSafe(res, 400, { success: false, message: 'buyerId is required.' });

    const rootId = resolveRoot(req, res, req.query.rootBuyerId);
    if (!rootId) return undefined;

    if (!(await isInSubtree(rootId, memberId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }

    const { currentKey } = getCurrentAndClosedMonthKeys();
    const cleanKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    const isPastMonth = Boolean(cleanKey && cleanKey !== currentKey);
    const activeMonthKey = isPastMonth ? cleanKey : currentKey;

    const tree = await loadTree(rootId);
    const _rawTargetNode = tree.nodeMap.get(String(memberId)) || null;
    let targetNodeBase = _rawTargetNode ? { ..._rawTargetNode } : null;
    if (!targetNodeBase) {
      const _fbRows = await select(
        'SELECT * FROM rcm_downline_nodes WHERE buyer_id = :memberId LIMIT 1',
        { memberId }
      ).catch(() => []);
      if (Array.isArray(_fbRows) && _fbRows[0]) {
        targetNodeBase = normalizeNode(_fbRows[0], 0);
      }
    }
    if (!isPastMonth && targetNodeBase && typeof retrieveSessionSafely === 'function') {
      try {
        const _sess = await retrieveSessionSafely(rootId);
        if (_sess && typeof rcmGroupScraper.fetchDistributorInfo === 'function') {
          const _now = new Date();
          const [_dInfo, _pvInfo] = await Promise.race([
            Promise.all([
              rcmGroupScraper.fetchDistributorInfo(_sess, memberId).catch(() => ({ ok: false })),
              typeof rcmGroupScraper.fetchPvOnlyFull === 'function'
                ? rcmGroupScraper.fetchPvOnlyFull(_sess, memberId, _now.getMonth() + 1, _now.getFullYear()).catch(() => ({ ok: false }))
                : Promise.resolve({ ok: false })
            ]),
            new Promise((r) => setTimeout(() => r([{ ok: false }, { ok: false }]), 6500))
          ]);
          if (_dInfo?.ok || _pvInfo?.ok) {
            const _liveSelf = round2(Math.max(safeNumber(_pvInfo?.selfPv, 0), safeNumber(_dInfo?.selfPv, 0)));
            const _liveGroup = round2(Math.max(safeNumber(_pvInfo?.groupPv, 0), safeNumber(targetNodeBase.total_group_pv, 0), _liveSelf));
            const _liveAmt = _dInfo?.ok ? round2(safeNumber(_dInfo.amt, 0)) : round2(safeNumber(targetNodeBase.repurchase_amt, 0));
            const _liveStatus = _dInfo?.ok ? (_dInfo.terminated ? 0 : 1) : targetNodeBase.status;
            if (_liveSelf > 0 || _dInfo?.ok) {
              targetNodeBase.self_pv = _liveSelf;
              targetNodeBase.pv = _liveSelf;
              targetNodeBase.repurchase_amt = _liveAmt;
              targetNodeBase.total_group_pv = _liveGroup;
              targetNodeBase.status = _liveStatus;
              sequelize.query(
                `UPDATE rcm_downline_nodes
                    SET self_pv = :selfPv, current_pv = :selfPv, repurchase_amt = :amt,
                        total_group_pv = :groupPv, status = :status, month_key = :mk, last_synced_at = NOW()
                  WHERE buyer_id = :bid`,
                { replacements: { selfPv: _liveSelf, amt: _liveAmt, groupPv: _liveGroup, status: _liveStatus, mk: currentKey, bid: String(memberId) } }
              ).catch(() => {});
              if (_rawTargetNode) {
                _rawTargetNode.self_pv = _liveSelf;
                _rawTargetNode.pv = _liveSelf;
                _rawTargetNode.repurchase_amt = _liveAmt;
                _rawTargetNode.total_group_pv = _liveGroup;
                _rawTargetNode.status = _liveStatus;
                _rawTargetNode.month_key = currentKey;
              }
              if (globalGraph?.value?.nodeMap) {
                const _gNode = globalGraph.value.nodeMap.get(String(memberId));
                if (_gNode) {
                  _gNode.self_pv = _liveSelf;
                  _gNode.pv = _liveSelf;
                  _gNode.repurchase_amt = _liveAmt;
                  _gNode.total_group_pv = _liveGroup;
                  _gNode.status = _liveStatus;
                  _gNode.month_key = currentKey;
                }
              }
              if (MemberMonthlySnapshot) {
                MemberMonthlySnapshot.upsert({
                  buyer_id: String(memberId),
                  month_key: currentKey,
                  month: _now.getMonth() + 1,
                  year: _now.getFullYear(),
                  associate_name: _dInfo?.name || targetNodeBase.name || `Associate #${memberId}`,
                  pv: _liveSelf,
                  self_pv: _liveSelf,
                  total_pv: _liveGroup,
                  total_group_pv: _liveGroup,
                  repurchase_amt: _liveAmt,
                  status: _liveStatus,
                  last_synced_at: new Date()
                }).catch(() => {});
              }
              invalidateTree(rootId);
            }
          }
        }
      } catch {}
    }
    const isRootMember = Number(memberId) === Number(rootId);
    const legLetter = findRootLegLetter(tree, rootId, memberId);

    const baseYear = isPastMonth ? parseInt(activeMonthKey.slice(0, 4), 10) : new Date().getFullYear();
    const baseMonthIdx = isPastMonth ? parseInt(activeMonthKey.slice(4, 6), 10) - 1 : new Date().getMonth();
    const monthStart = new Date(baseYear, baseMonthIdx, 1);
    const nextMonthStart = new Date(baseYear, baseMonthIdx + 1, 1);

    const directKidsOfTarget = tree.childrenMap.get(String(memberId)) || [];
    const orderedLocalLegs = assignLegLetters(directKidsOfTarget, { useStoredLeg: isRootMember });

    const legBuckets = new Map();
    orderedLocalLegs.forEach(({ head: kid, letter: code }) => {
      legBuckets.set(kid.buyer_id, {
        legCode: code,
        legLabel: `Leg ${code}`,
        headId: kid.buyer_id,
        headName: kid.name || `Associate #${kid.buyer_id}`,
        count: 0,
        joinings: []
      });
    });

    const coreIds = new Set([memberId]);
    if (targetNodeBase?.parent_id) coreIds.add(targetNodeBase.parent_id);
    directKidsOfTarget.forEach((k) => coreIds.add(k.buyer_id));

    const [coreMap, recentJoinMap] = await Promise.all([
      withTimeout(loadIdentities([...coreIds]), 2500, new Map()),
      loadRecentJoiningIdentities(monthStart, nextMonthStart)
    ]);

    const identityMap = new Map(coreMap);
    recentJoinMap.forEach((v, k) => {
      if (!identityMap.has(k)) identityMap.set(k, v);
    });

    const identity = identityMap.get(memberId) || {};

    const candidateIds = new Set(tree.joinIndex?.get(monthKeyOf(monthStart)) || []);
    recentJoinMap.forEach((_, id) => candidateIds.add(id));

    const resolveOwnerHead = (descId) => {
      let cur = tree.nodeMap.get(String(descId));
      for (let hop = 0; hop < 150 && cur; hop += 1) {
        if (cur.parent_id === null || cur.parent_id === undefined) return null;
        if (Number(cur.parent_id) === memberId) return cur.buyer_id;
        cur = tree.nodeMap.get(String(cur.parent_id));
      }
      return null;
    };

    const ownedDescendants = [];
    if (legBuckets.size > 0) {
      for (const descId of candidateIds) {
        const descIdNum = Number(descId);
        if (descIdNum === memberId) continue;
        const ownerHead = resolveOwnerHead(descIdNum);
        if (ownerHead === null || !legBuckets.has(ownerHead)) continue;
        const descNode = tree.nodeMap.get(String(descIdNum));
        if (!descNode) continue;
        ownedDescendants.push({ descIdNum, ownerHead, descNode });
      }
    }

    let raw = null;
    if (!targetNodeBase) {
      const nodeRows = await select('SELECT * FROM rcm_downline_nodes WHERE buyer_id = :memberId LIMIT 1', { memberId }).catch(() => []);
      raw = nodeRows[0] || null;
    }
    const nodeBase = targetNodeBase || (raw ? normalizeNode(raw, 0) : null);
    const nodeProfileRows = await select(
      'SELECT mobile_no, city, district, state, proposer_id, proposer_name, doj, is_display_wall FROM rcm_downline_nodes WHERE buyer_id = :memberId LIMIT 1',
      { memberId }
    ).catch(() => []);
    const nodeProfile = nodeProfileRows[0] || null;

    if (!identity.buyer_id && !identity.name && !nodeBase) {
      return sendSafe(res, 404, { success: false, message: 'Member profile not found.' });
    }

    const sponsorId = firstDefined(identity.sponsor_id, nodeBase?.sponsor_id, nodeBase?.parent_id) || null;
    const proposerId = firstDefined(identity.proposer_id, nodeProfile?.proposer_id, nodeBase?.proposer_id) || null;

    const discoveredDescIds = [];
    for (const { descIdNum, descNode } of ownedDescendants) {
      if (Number(descNode.is_baseline ?? 1) === 0 && descNode.discovered_at && !identityMap.has(descIdNum)) {
        discoveredDescIds.push(descIdNum);
      }
    }

    const extraLookupIds = [];
    for (const refId of [sponsorId, proposerId]) {
      if (!refId) continue;
      const numId = Number(refId);
      if (!identityMap.has(numId) && !tree.nodeMap.get(String(refId))?.name) extraLookupIds.push(numId);
    }

    const snapshotIds = isPastMonth ? [memberId, ...ownedDescendants.map((d) => d.descIdNum)] : [];

    const [discMap, extraMap, snapMap] = await Promise.all([
      discoveredDescIds.length > 0 ? withTimeout(loadIdentities(discoveredDescIds), 2500, new Map()) : Promise.resolve(new Map()),
      extraLookupIds.length > 0 ? withTimeout(loadIdentities(extraLookupIds), 2000, new Map()) : Promise.resolve(new Map()),
      isPastMonth ? withTimeout(loadSnapshotMapForIds(snapshotIds, activeMonthKey), 2500, new Map()) : Promise.resolve(new Map())
    ]);
    discMap.forEach((v, k) => identityMap.set(k, v));
    extraMap.forEach((v, k) => identityMap.set(k, v));

    const effective = (n) => (n && isPastMonth ? overlaySnapshot(n, snapMap.get(n.buyer_id) || null) : n);
    const node = effective(nodeBase);

    const resolvePersonName = (id, explicitName) => {
      if (isValidDisplayName(explicitName)) return String(explicitName).trim();
      if (!id) return null;
      const numId = Number(id);
      return pickValidName(identityMap.get(numId)?.name, tree.nodeMap.get(String(id))?.name) || null;
    };

    const sponsorName = resolvePersonName(sponsorId, firstDefined(identity.sponsor_name, nodeBase?.sponsor_name));
    const proposerName = resolvePersonName(proposerId, firstDefined(identity.proposer_name, nodeBase?.proposer_name));

    for (const { descIdNum, ownerHead, descNode: descNodeBase } of ownedDescendants) {
      const descIdentity = identityMap.get(descIdNum) || {};
      const joinInfo = resolveEffectiveJoinDate(descIdentity, descNodeBase);
      if (!joinInfo) continue;

      const joined = joinInfo.date;
      if (joined < monthStart || joined >= nextMonthStart) continue;

      const bucket = legBuckets.get(ownerHead);
      if (!bucket) continue;

      const descNode = effective(descNodeBase);
      const descSponsorId = firstDefined(descIdentity.sponsor_id, descNode?.sponsor_id, descNode?.parent_id) || null;
      const descProposerId = firstDefined(descIdentity.proposer_id, descNode?.proposer_id) || null;

      bucket.count += 1;
      bucket.joinings.push({
        buyer_id: descIdNum,
        name: pickValidName(descIdentity.name, descNode?.name) || `Associate #${descIdNum}`,
        mobile_no: pickMobile(descIdentity) || null,
        join_date: formatDateOnly(joined),
        join_date_source: joinInfo.source,
        leg_code: bucket.legCode,
        leg_type: bucket.legLabel,
        sponsor_id: descSponsorId ? String(descSponsorId) : null,
        sponsor_name: resolvePersonName(descSponsorId, firstDefined(descIdentity.sponsor_name, descNode?.sponsor_name)),
        proposer_id: descProposerId ? String(descProposerId) : null,
        proposer_name: resolvePersonName(descProposerId, firstDefined(descIdentity.proposer_name, descNode?.proposer_name)),
        self_pv: descNode ? descNode.self_pv : 0,
        repurchase_amt: descNode ? descNode.repurchase_amt : 0
      });
    }

    const legsSummary = {};
    const legJoiningsList = [];
    for (const bucket of legBuckets.values()) {
      bucket.joinings.sort((a, b) => String(b.join_date).localeCompare(String(a.join_date)) || b.buyer_id - a.buyer_id);
      legsSummary[bucket.legCode] = {
        leg_code: bucket.legCode,
        leg_type: bucket.legLabel,
        head_id: bucket.headId,
        head_name: pickValidName(identityMap.get(bucket.headId)?.name, bucket.headName) || `Associate #${bucket.headId}`,
        new_joinings_count: bucket.count,
        joinings: bucket.joinings
      };
      legJoiningsList.push(...bucket.joinings);
    }

    const legAJoinings = legsSummary.A?.joinings || [];
    const legBJoinings = legsSummary.B?.joinings || [];
    const legACount = legsSummary.A?.new_joinings_count || 0;
    const legBCount = legsSummary.B?.new_joinings_count || 0;

    if (!isValidDisplayName(identity.name) && isValidDisplayName(node?.name)) {
      scheduleIdentityNameHeal(memberId, node.name);
    }
    const name = pickValidName(identity.name, node?.name) || `Associate #${memberId}`;
    const terminated = node && isNodeTerminatedStrict(node, identity);
    const actualDirectCount = Math.max(directKidsOfTarget.length, node ? node.children_count : 0);
    const monthlyPvRows = await select(
      `SELECT month_key, COALESCE(self_pv, 0) AS self_pv
         FROM rcm_member_monthly_snapshots
        WHERE buyer_id = :memberId AND COALESCE(self_pv, 0) > 0
        ORDER BY month_key DESC
        LIMIT 7`,
      { memberId }
    ).catch(() => []);

    const sent = sendSafe(res, 200, {
      success: true,
      data: {
        buyer_id: memberId,
        name,
        applicant_name: name,
        join_date: identity.join_date || nodeProfile?.doj || nodeBase?.doj || node?.doj || node?.join_date || null,
        doj: identity.join_date || nodeProfile?.doj || nodeBase?.doj || node?.doj || null,
        is_display_wall: Boolean(nodeProfile?.is_display_wall || nodeBase?.is_display_wall || node?.is_display_wall),
        kyc_status: node?.kyc_status || identity.kyc_status || (terminated ? 'Terminated' : null),
        curr_pin: identity.curr_pin || null,
        max_pin: identity.max_pin || null,
        highest_pin: identity.highest_pin || identity.max_pin || 'ASSOCIATE BUYER',
        pin: identity.highest_pin || identity.max_pin || 'ASSOCIATE BUYER',
        leg_letter: legLetter,
        leg_type: legLetter && legLetter !== 'ROOT' ? `Leg ${legLetter}` : null,
        sponsor_id: sponsorId ? String(sponsorId) : null,
        sponsor_name: sponsorName,
        proposer_id: proposerId ? String(proposerId) : null,
        proposer_name: proposerName,
        address_line: identity.address || null,
        post_village: identity.post_village || null,
        tehsil: identity.tehsil || null,
        city: identity.city || nodeProfile?.city || nodeBase?.city || node?.city || null,
        district: identity.district || nodeProfile?.district || nodeBase?.district || node?.district || null,
        state: identity.state || nodeProfile?.state || nodeBase?.state || node?.state || null,
        pincode: identity.pincode || null,
        mobile: pickMobile(identity) || nodeProfile?.mobile_no || nodeBase?.mobile_no || node?.mobile_no || null,
        mobile_no: pickMobile(identity) || nodeProfile?.mobile_no || nodeBase?.mobile_no || node?.mobile_no || null,
        self_pv: node ? round2(node.self_pv) : 0,
        current_pv: node ? round2(node.self_pv) : 0,
        repurchase_amt: node ? round2(node.repurchase_amt) : 0,
        total_group_pv: node ? round2(node.total_group_pv) : 0,
        children_count: actualDirectCount,
        direct_referrals: actualDirectCount,
        status: node ? node.status : 1,
        photo_url: pickPhoto(identity),
        monthly_pv_history: monthlyPvRows.map((r) => ({ month_key: String(r.month_key), self_pv: round2(r.self_pv) })),
        selected_month_key: activeMonthKey,
        is_viewing_past_month: isPastMonth,
        this_month_key: activeMonthKey,
        this_month_joinings: {
          total: legJoiningsList.length,
          legA: { count: legACount, joinings: legAJoinings },
          legB: { count: legBCount, joinings: legBJoinings },
          byLeg: legsSummary,
          allJoinings: legJoiningsList
        }
      }
    });

    if (!isPastMonth) scheduleMemberEnrichment(rootId, memberId, identity);

    return sent;
  } catch (error) {
    console.error('Error in getMemberFullProfile:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to load member profile.' });
  }
};

// ---------------------------------------------------------------------------
// GET /search
// ---------------------------------------------------------------------------
async function runLifelineSearch({ rootId, rawQ, limit, requestedMonthKey }) {
  const tree = await loadTree(rootId);
  const index = getSearchIndex(tree);

  const qLower = rawQ.toLowerCase();
  const compactQ = qLower.replace(/[^a-z0-9]/g, '');
  const qTokens = qLower.split(/\s+/).filter(Boolean);
  const digitsOnly = rawQ.replace(/\D/g, '');
  const isNumericQuery = /^\d+$/.test(rawQ);

  const scored = [];
  for (let i = 0; i < index.length; i += 1) {
    const e = index[i];
    let rank = -1;

    if (e.id === qLower) {
      rank = 0;
    } else if (isNumericQuery && e.id.startsWith(qLower)) {
      rank = 1;
    } else if (e.nameLower && e.nameLower === qLower) {
      rank = 2;
    } else if (e.nameLower && (e.nameLower.startsWith(qLower) || (compactQ && e.compactName.startsWith(compactQ)))) {
      rank = 3;
    } else {
      let allTokens = qTokens.length > 0;
      for (let t = 0; t < qTokens.length; t += 1) {
        const tok = qTokens[t];
        if (!(e.nameLower.includes(tok) || e.id.includes(tok))) {
          allTokens = false;
          break;
        }
      }
      if (allTokens) rank = 4;
      else if (compactQ && e.compactName.includes(compactQ)) rank = 5;
    }

    if (rank !== -1) scored.push({ node: e.node, rank });
  }

  if (scored.length === 0 && digitsOnly.length >= 6 && RcmIdentity && RcmIdentity.rawAttributes) {
    const mobileAttr = RcmIdentity.rawAttributes.mobile_no
      ? 'mobile_no'
      : (RcmIdentity.rawAttributes.mobile ? 'mobile' : null);
    if (mobileAttr) {
      const mobileKey = digitsOnly.length > 10 ? digitsOnly.slice(-10) : digitsOnly;
      const extraRows = await withTimeout(
        RcmIdentity.findAll({
          where: { [mobileAttr]: { [Op.like]: `${mobileKey}%` } },
          attributes: ['buyer_id'],
          limit: 20,
          raw: true
        }),
        1500,
        []
      );
      const seenIds = new Set();
      for (const r of extraRows) {
        const id = Number(r.buyer_id);
        if (seenIds.has(id)) continue;
        const node = tree.nodeMap.get(String(id));
        if (node) {
          seenIds.add(id);
          scored.push({ node, rank: 4 });
        }
      }
    }
  }

  if (scored.length === 0) {
    const seenFallback = new Set();
    let fallbackRows = [];
    if (digitsOnly.length >= 6) {
      const mobileKey = digitsOnly.length > 10 ? digitsOnly.slice(-10) : digitsOnly;
      fallbackRows = await withTimeout(
        select(
          'SELECT buyer_id FROM rcm_downline_nodes WHERE mobile_no LIKE :mk LIMIT 30',
          { mk: `%${mobileKey}%` }
        ).catch(() => []),
        1500,
        []
      );
    } else if (qLower.length >= 3) {
      fallbackRows = await withTimeout(
        select(
          'SELECT buyer_id FROM rcm_downline_nodes WHERE LOWER(city) LIKE :ql OR LOWER(district) LIKE :ql LIMIT 30',
          { ql: `%${qLower}%` }
        ).catch(() => []),
        1500,
        []
      );
    }
    for (const r of fallbackRows) {
      const id = Number(r.buyer_id);
      if (seenFallback.has(id)) continue;
      const node = tree.nodeMap.get(String(id));
      if (node) {
        seenFallback.add(id);
        scored.push({ node, rank: 4 });
      }
    }
  }

  scored.sort((a, b) =>
    a.rank - b.rank ||
    b.node.self_pv - a.node.self_pv ||
    b.node.total_group_pv - a.node.total_group_pv ||
    a.node.buyer_id - b.node.buyer_id
  );

  const baseMatched = scored.slice(0, limit).map((s) => s.node);
  const matchedIds = baseMatched.map((n) => n.buyer_id);

  const { currentKey } = getCurrentAndClosedMonthKeys();
  const isPastMonth = Boolean(requestedMonthKey && requestedMonthKey !== currentKey);

  const [matchedIdentities, snapMap] = await Promise.all([
    withTimeout(loadIdentities(matchedIds), 2500, new Map()),
    isPastMonth ? withTimeout(loadSnapshotMapForIds(matchedIds, requestedMonthKey), 2500, new Map()) : Promise.resolve(new Map())
  ]);

  const rootHeads = tree.childrenMap.get(String(rootId)) || [];
  const rootLegMap = new Map(
    assignLegLetters(rootHeads, { useStoredLeg: true }).map((h) => [Number(h.head.buyer_id), h.letter])
  );

  const filtered = baseMatched.map((baseNode) => {
    const node = isPastMonth ? overlaySnapshot(baseNode, snapMap.get(baseNode.buyer_id) || null) : baseNode;
    const idRow = matchedIdentities.get(node.buyer_id) || {};
    const pin = pickPin(idRow) || 'ASSOCIATE BUYER';
    const actualKids = Math.max((tree.childrenMap.get(String(node.buyer_id)) || []).length, node.children_count || 0);
    const legLetter = findRootLegLetter(tree, rootId, node.buyer_id, rootLegMap);
    const isTerm = isNodeTerminatedStrict(node, idRow);

    return {
      id: node.buyer_id,
      buyer_id: node.buyer_id,
      parent_id: node.parent_id,
      depth: node.depth,
      name: pickValidName(idRow.name, node.name) || `Associate #${node.buyer_id}`,
      highest_pin: pin,
      curr_pin: idRow.curr_pin || pin,
      max_pin: idRow.max_pin || pin,
      mobile_no: pickMobile(idRow) || null,
      district: idRow.district || null,
      state: idRow.state || null,
      leg_letter: legLetter,
      leg_type: legLetter && legLetter !== 'ROOT' ? `Leg ${legLetter}` : (node.leg_type || null),
      level: node.level ?? node.depth,
      status: isTerm ? 0 : node.status,
      statusLabel: isTerm ? 'TERMINATED' : 'ACTIVE',
      kyc_status: node.kyc_status || idRow.kyc_status || (isTerm ? 'Terminated' : null),
      self_pv: round2(node.self_pv),
      current_pv: round2(node.self_pv),
      repurchase_amt: round2(node.repurchase_amt),
      total_group_pv: round2(node.total_group_pv),
      children_count: actualKids,
      direct_referrals: actualKids,
      has_children: actualKids > 0,
      photo_url: pickPhoto(idRow)
    };
  });

  let selectedPath = null;
  if (filtered.length === 1 && digitsOnly && String(filtered[0].buyer_id) === digitsOnly) {
    try {
      selectedPath = await buildAncestorPath(rootId, filtered[0].buyer_id, requestedMonthKey);
    } catch {
      selectedPath = null;
    }
  }

  if (!isPastMonth && filtered.length > 0 && filtered.length <= 5) {
    try {
      const session = await retrieveSessionSafely(rootId);
      if (session && typeof rcmGroupScraper.fetchDistributorInfo === 'function') {
        const now = new Date();
        const m = now.getMonth() + 1;
        const y = now.getFullYear();
        const candidates = filtered.slice(0, 3).filter((item) => {
          const last = liveSearchFreshMap.get(String(item.buyer_id)) || 0;
          return Date.now() - last > 25 * 1000;
        });

        if (candidates.length > 0) {
          await Promise.all(
            candidates.map(async (item) => {
              liveSearchFreshMap.set(String(item.buyer_id), Date.now());
              const [info, pvRes] = await Promise.all([
                withTimeout(rcmGroupScraper.fetchDistributorInfo(session, item.buyer_id), 3500, { ok: false }),
                typeof rcmGroupScraper.fetchPvOnlyFull === 'function'
                  ? withTimeout(rcmGroupScraper.fetchPvOnlyFull(session, item.buyer_id, m, y), 3500, { ok: false })
                  : Promise.resolve({ ok: false })
              ]);

              if ((info && info.ok) || (pvRes && pvRes.ok)) {
                const prevPv = round2(item.self_pv || 0);
                const liveSelf = round2(
                  info && info.ok && info.selfPv > 0 ? info.selfPv : (pvRes && pvRes.ok && pvRes.selfPv > 0 ? pvRes.selfPv : prevPv)
                );
                const liveAmt = round2(info && info.ok ? info.amt : item.repurchase_amt);
                const liveGroup = round2(pvRes && pvRes.ok && pvRes.groupPv > 0 ? pvRes.groupPv : Math.max(item.total_group_pv, liveSelf));

                item.self_pv = liveSelf;
                item.current_pv = liveSelf;
                item.repurchase_amt = liveAmt;
                item.total_group_pv = liveGroup;
                item.liveSynced = true;

                if (liveSelf > prevPv + 0.05) {
                  await alertService.processMemberAlertDelta({
                    ownerId: rootId,
                    buyerId: item.buyer_id,
                    buyerName: item.name,
                    leg: item.leg_type || '',
                    level: item.level || 0,
                    newPv: liveSelf,
                    newAmt: liveAmt,
                    prevPv,
                    parentId: item.parent_id || null,
                    district: item.district || '',
                    monthKey: currentKey
                  }).catch(() => {});
                }

                if (DownlineNode) {
                  await DownlineNode.update(
                    {
                      self_pv: liveSelf,
                      current_pv: liveSelf,
                      repurchase_amt: liveAmt,
                      total_group_pv: liveGroup,
                      month_key: currentKey,
                      last_synced_at: new Date()
                    },
                    { where: { buyer_id: Number(item.buyer_id) } }
                  ).catch(() => {});
                }
              }
            })
          );
        }
      }
    } catch {}
  }

  return { success: true, data: filtered, selectedPath };
}

exports.searchLifelines = async (req, res) => {
  setNoStore(res);
  let rootId = null;
  let rawQ = '';
  let limit = 20;
  try {
    rootId = resolveRoot(req, res, req.query.rootBuyerId || req.query.rootBuyerID || req.query.buyerId);
    if (!rootId) return undefined;

    rawQ = String(req.query.q || req.query.search || req.query.query || '').trim().slice(0, 64);
    if (!rawQ) return sendSafe(res, 400, { success: false, message: 'Search query is required.' });

    const requestedMonthKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    limit = Math.min(Math.max(Math.floor(safeNumber(req.query.limit, 20)), 1), 30);

    const cacheKey = `${rootId}|search|${requestedMonthKey || 'live'}|${limit}|${rawQ.toLowerCase()}`;
    const payload = await cachedCompute(cacheKey, SEARCH_CACHE_TTL_MS, () =>
      runLifelineSearch({ rootId, rawQ, limit, requestedMonthKey })
    );

    return sendSafe(res, 200, payload);
  } catch (error) {
    if (res.headersSent || res.writableEnded) return undefined;
    console.warn('Search fallback triggered:', error.message);
    try {
      const helperRes = await withTimeout(
        searchLifelineMembers({ rootBuyerId: rootId, searchQuery: rawQ, limit }),
        3000,
        []
      );
      return sendSafe(res, 200, { success: true, data: Array.isArray(helperRes) ? helperRes : [], selectedPath: null });
    } catch {
      return sendSafe(res, 200, { success: true, data: [], selectedPath: null });
    }
  }
};

exports.getMemberPath = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.query.rootBuyerId || req.query.buyerId);
    if (!rootId) return undefined;
    const memberId = safeNumber(req.params.memberId || req.query.memberId, 0);
    if (!memberId) return sendSafe(res, 400, { success: false, message: 'memberId is required.' });
    if (!(await isInSubtree(rootId, memberId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }
    const requestedMonthKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    const path = await buildAncestorPath(rootId, memberId, requestedMonthKey);
    return sendSafe(res, 200, { success: true, data: path });
  } catch {
    return sendSafe(res, 200, { success: true, data: [] });
  }
};

// ---------------------------------------------------------------------------
// GET /territory/:buyerId
// ---------------------------------------------------------------------------

exports.updateCustomPhoto = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, null);
    if (!rootId) return undefined;

    const targetId = safeNumber(req.body?.buyerId || req.body?.buyer_id, rootId) || rootId;
    const photoUrl = String(req.body?.custom_photo_url || req.body?.photoUrl || req.body?.photo_url || '').trim();

    if (!photoUrl) return sendSafe(res, 400, { success: false, message: 'custom_photo_url is required.' });
    if (!photoUrl.startsWith('http://') && !photoUrl.startsWith('https://') && !photoUrl.startsWith('/uploads/')) {
      return sendSafe(res, 400, { success: false, message: 'Invalid photo URL.' });
    }
    if (!(await isInSubtree(rootId, targetId))) {
      return sendSafe(res, 403, { success: false, message: 'You can only update photos in your own tree.' });
    }

    const member = await RcmIdentity.findByPk(targetId);
    if (!member) return sendSafe(res, 404, { success: false, message: 'Member not found.' });

    member.custom_photo_url = photoUrl;
    member.updated_at = new Date();
    await member.save();

    dropIdentityCache(targetId);
    invalidateResponseCache(rootId);

    return sendSafe(res, 200, {
      success: true,
      message: 'Custom photo updated.',
      data: { buyer_id: targetId, custom_photo_url: photoUrl }
    });
  } catch {
    return sendSafe(res, 400, { success: false, message: 'Failed to update custom photo.' });
  }
};

// ---------------------------------------------------------------------------
// Canonical Aliases & Exports
// ---------------------------------------------------------------------------

exports.getMemberDetail = exports.getMemberFullProfile;
