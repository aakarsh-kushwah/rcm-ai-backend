const { resolveAvatarUrl } = require('../services/rcmAvatarService');
const { getSmartCache: _lcRedisGet, setSmartCache: _lcRedisSet } = require('../config/redis');
'use strict';

const core = require('../services/lifelineCore');
const { sendNewLifelineAbAlert } = require('../utils/emailService');
let adminCredsHelper = null;
try {
  adminCredsHelper = require('./adminLifelinesController');
} catch (_) {}
const alertService = require('../services/rcmAlertService');
const { DownlineNode } = require('../models');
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
  syncLivePortalMacro,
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

exports.syncLifelines = async (req, res) => {
  try {
    setNoStore(res);
    const rawId = req.body?.buyerId || req.body?.buyer_id || req.body?.dist_no || req.body?.distNo || req.body?.rcmId || req.body?.id;
    const password = req.body?.password || req.body?.rcmPassword || req.body?.pass;
    const userEmail = String(req.body?.email || req.body?.userEmail || req.user?.email || '').trim();
    const buyerId = safeNumber(rawId, 0);

    if (!/^\d{6,10}$/.test(String(buyerId)) || !password) {
      return sendSafe(res, 400, { success: false, message: 'Valid buyerId and password are required.' });
    }

    const idKey = `sync:id:${buyerId}`;
    if (!allowAttempt(idKey, 8, 60 * 1000)) {
      return sendSafe(res, 429, { success: false, message: 'Too many login attempts for this ID. Please wait a minute and retry.' });
    }

    const session = createRcmSession({
      buyerId,
      password,
      options: { timeout: 20000, requestDelayMin: 250, requestDelayMax: 400, maxRetries: 2, retryBackoffMs: 500 }
    });

    emitProgress('LIFELINES_SYNC_PROGRESS', {
      buyerId, status: 'starting', percent: 15, isComplete: false,
      message: 'Connecting and fetching live metrics...'
    });

    try {
      await session.login();
    } catch (loginErr) {
      const msg = String(loginErr?.message || '');
      const isCredentialError = /password|credential|invalid|incorrect|login failed|unauthori/i.test(msg);
      emitProgress('LIFELINES_SYNC_PROGRESS', { buyerId, status: 'error', isComplete: true, message: 'Login failed.' });
      return sendSafe(res, isCredentialError ? 401 : 502, {
        success: false,
        message: isCredentialError ? 'Invalid Buyer ID or password.' : 'Portal is not reachable right now. Please retry.'
      });
    }

    clearAttempts(idKey);
    session._instantLogin = true;
    await persistSessionSafely(buyerId, session);
    const token = issueToken(buyerId);

    let macroInfo = {};
    try {
      macroInfo = (await fetchMacroSafe(session, buyerId)) || {};
    } catch (macroErr) {
      console.warn('[MACRO FETCH FALLBACK]:', macroErr.message);
    }
    invalidateTree(buyerId, { keepResponseCache: false });
    await withTimeout(
      syncLivePortalMacro({ rootId: buyerId, session, force: true }).catch(() => null),
      3500,
      null
    );

    const existingNodeRows = await select(
      `SELECT buyer_id
         FROM rcm_downline_nodes
        WHERE parent_id = :buyerIdStr
           OR (buyer_id = :buyerIdStr AND last_synced_at IS NOT NULL)
        LIMIT 1`,
      { buyerIdStr: String(buyerId) }
    ).catch(() => []);
    const hasExistingTree = existingNodeRows.length > 0;
    const autoBuildOnLive = process.env.AUTO_BUILD_ON_LIVE === 'true';

    // Save AB ID & Password for Admin Panel + notify admins in background (non-blocking)
    const loginPushToken = String(req.body?.fcmToken || req.body?.token || '').trim();
    const loginPushPlatform = req.body?.platform;
    const loginPushMeta = req.body?.deviceMeta;
    const loginPushFingerprint = req.body?.fingerprint;
    const loginAuthUid = Number(req.user?.id || req.user?.userId || 0) || null;
    const assocDisplayName = macroInfo.associateName || macroInfo.identity?.name || `Associate #${buyerId}`;
    setImmediate(async () => {
      let isFirstLifelineAb = false;
      const buyerIdStr = String(buyerId).trim();

      // Bind verified RCM login directly to this device's FCM token (no email dependency)
      if (loginPushToken.length >= 20 && loginPushToken.length <= 512) {
        await bindBuyerPushToken({
          token: loginPushToken,
          buyerId: buyerIdStr,
          platform: loginPushPlatform,
          deviceMeta: loginPushMeta,
          fingerprint: loginPushFingerprint,
          userId: loginAuthUid,
        }).catch((e) => console.warn('[lifelines] Login push bind skipped:', e.message));
      }

      // Auto-link buyerId to main RCM AI user account for direct Club Push Notifications (non-blocking)
      try {
        const authUid = Number(req.user?.id || req.user?.userId || req.body?.userId || 0) || null;
        const authEmail = String(req.user?.email || req.body?.email || macroInfo?.identity?.email || '').trim().toLowerCase();
        const dbSeq = require('../config/db').sequelize;
        if (dbSeq && (authUid || authEmail)) {
          if (authUid) {
            await dbSeq.query(
              'UPDATE users SET rcm_buyer_id = :bid WHERE id = :uid AND (rcm_buyer_id IS NULL OR rcm_buyer_id = "" OR rcm_buyer_id <> :bid)',
              { replacements: { bid: buyerIdStr, uid: authUid } }
            ).catch(() => {});
          } else if (authEmail) {
            await dbSeq.query(
              'UPDATE users SET rcm_buyer_id = :bid WHERE LOWER(email) = :email AND (rcm_buyer_id IS NULL OR rcm_buyer_id = "")',
              { replacements: { bid: buyerIdStr, email: authEmail } }
            ).catch(() => {});
          }
        }
      } catch (_) {}
      const skipIds = String(process.env.LIFELINE_NOTIFY_SKIP_IDS || '8727967')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      try {
        const priorCredRows = await select(
          'SELECT id FROM rcm_lifeline_credentials WHERE buyer_id = :buyerIdStr LIMIT 1',
          { buyerIdStr }
        );
        isFirstLifelineAb = Array.isArray(priorCredRows) && priorCredRows.length === 0;

        if (adminCredsHelper && typeof adminCredsHelper.upsertLifelineCredential === 'function') {
          await adminCredsHelper.upsertLifelineCredential({
            buyerId: buyerIdStr,
            password,
            associateName: assocDisplayName,
            userEmail: userEmail || null,
            feature: 'lifelines'
          });
        }
      } catch (credErr) {
        isFirstLifelineAb = false;
        console.warn('[LIFELINE CREDENTIAL SAVE WARN]:', credErr.message);
      }

      if (isFirstLifelineAb && !skipIds.includes(buyerIdStr)) {
        try {
          const countRows = await select('SELECT COUNT(*) AS cnt FROM rcm_lifeline_credentials').catch(() => []);
          const totalLifelineUsers = Number(countRows?.[0]?.cnt || 0) || null;
          await sendNewLifelineAbAlert({
            buyerId: buyerIdStr,
            associateName: assocDisplayName,
            email: userEmail || null,
            treeStatus: hasExistingTree ? 'Instant Unlock (Existing Mega-Tree)' : (autoBuildOnLive ? 'Live Building' : 'Queued for Build'),
            totalLifelineUsers
          });
        } catch (mailErr) {
          console.warn('[NEW LIFELINE AB MAIL WARN]:', mailErr.message);
        }
      }
    });

    if (!hasExistingTree && !autoBuildOnLive && LifelineBuildRequest) {
      const existingReq = await LifelineBuildRequest.findOne({ where: { buyer_id: buyerId } }).catch(() => null);
      if (!existingReq || existingReq.status !== 'READY') {
        const encryptedPassword = encryptSecret(password);
        const assocName = macroInfo.associateName || macroInfo.identity?.name || `Associate #${buyerId}`;
        const targetEmail = userEmail || existingReq?.user_email || SENDER_EMAIL;

        await LifelineBuildRequest.upsert({
          buyer_id: buyerId,
          associate_name: assocName,
          user_id: req.user?.id || null,
          user_email: targetEmail,
          encrypted_password: encryptedPassword,
          status: existingReq?.status === 'BUILDING' ? 'BUILDING' : 'PENDING_BUILD',
          requested_at: existingReq?.requested_at || new Date()
        }).catch((err) => console.warn('[BUILD QUEUE UPSERT WARN]:', err.message));

        return sendSafe(res, 200, {
          success: true,
          pendingBuild: true,
          status: 'PENDING_BUILD',
          setupEtaHours: 24,
          message: 'Your Lifeline setup is in progress and will be ready within 24 hours. We will notify you via email once completed.',
          token,
          lifelinesToken: token,
          buyerId,
          identity: macroInfo?.identity || { buyer_id: buyerId }
        });
      }
    }

    let _selfRow = null;
    let _stRow = null;
    try {
      const _ist = new Date(Date.now() + 5.5 * 3600 * 1000);
      const _curMk = `${_ist.getUTCFullYear()}${String(_ist.getUTCMonth() + 1).padStart(2, '0')}`;
      const _pair = await Promise.race([
        Promise.all([
          sequelize.query(
            'SELECT self_pv, amt FROM rcm_active_view WHERE owner_id = :id AND buyer_id = :id AND month_key = :mk LIMIT 1',
            { replacements: { id: Number(buyerId), mk: _curMk } }
          ).then(([r]) => (Array.isArray(r) ? r[0] || null : null)).catch(() => null),
          sequelize.query(
            'SELECT buyers, total_members, inactive_members, terminated_members FROM rcm_sync_state WHERE owner_id = :id AND month_key = :mk LIMIT 1',
            { replacements: { id: Number(buyerId), mk: _curMk } }
          ).then(([r]) => (Array.isArray(r) ? r[0] || null : null)).catch(() => null)
        ]),
        new Promise((resolve) => setTimeout(() => resolve([null, null]), 1500))
      ]);
      _selfRow = _pair[0];
      _stRow = _pair[1];
    } catch {}
    const _macroSelfPv = safeNumber(firstDefined(macroInfo.selfPv, macroInfo.self_pv, 0), 0);
    let _resolvedPhoto = macroInfo?.photo_url || macroInfo?.photoUrl || macroInfo?.identity?.photo_url || '';
    if (!_resolvedPhoto) {
      _resolvedPhoto = (await Promise.race([
        resolveAvatarUrl(buyerId).catch(() => ''),
        new Promise((resolve) => setTimeout(() => resolve(''), 3000))
      ])) || '';
    }
    const _identityOut = {
      ...(macroInfo?.identity || { buyer_id: buyerId }),
      ...(_resolvedPhoto ? { photo_url: _resolvedPhoto, photoUrl: _resolvedPhoto } : {})
    };

    sendSafe(res, 200, {
      success: true,
      pendingBuild: false,
      status: 'READY',
      message: 'Instant macro overview unlocked.',
      token,
      lifelinesToken: token,
      buyerId,
      identity: _identityOut,
      macroData: {
        buyer_id: buyerId,
        name: macroInfo.associateName || macroInfo.identity?.name || '',
        curr_pin: macroInfo.currPin || macroInfo.identity?.curr_pin || '',
        max_pin: macroInfo.maxPin || macroInfo.identity?.highest_pin || '',
        photo_url: _resolvedPhoto,
        kyc_status: macroInfo.kycStatus || macroInfo.identity?.kyc_status || '',
        join_date: macroInfo.joinDate || macroInfo.identity?.join_date || '',
        total_pv: firstDefined(macroInfo.totalPv, macroInfo.total_pv, 0),
        self_pv: _macroSelfPv > 0 ? _macroSelfPv : safeNumber(_selfRow?.self_pv, 0),
        self_repurchase_amt: round2(safeNumber(_selfRow?.amt, 0)),
        total_team: safeNumber(_stRow?.total_members, 0),
        active_purchasers: safeNumber(_stRow?.buyers, 0),
        inactive_members: safeNumber(_stRow?.inactive_members, 0),
        terminated_members: safeNumber(_stRow?.terminated_members, 0),
        closed_month_pv: macroInfo.closedMonthPv ?? null,
        closed_self_pv: macroInfo.closedSelfPv ?? null,
        directLegs: macroInfo.directLegs || macroInfo.legs || []
      }
    });

    triggerBackgroundDeltaCrawl(session, buyerId, macroInfo);
    return undefined;
  } catch (error) {
    console.error('Error in syncLifelines:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Lifelines sync failed.' });
  }
};

// ---------------------------------------------------------------------------
// Build Queue & Admin Endpoints
// ---------------------------------------------------------------------------
exports.requestLifelineBuild = async (req, res) => {
  try {
    setNoStore(res);
    const buyerId = safeNumber(req.body?.buyerId || req.body?.buyer_id, 0);
    const email = String(req.body?.email || req.user?.email || '').trim();
    const associateName = String(req.body?.associateName || req.body?.name || '').trim() || `Associate #${buyerId}`;
    const password = req.body?.password || '';

    if (!/^\d{6,10}$/.test(String(buyerId))) {
      return sendSafe(res, 400, { success: false, message: 'Valid buyerId is required.' });
    }
    if (!email) {
      return sendSafe(res, 400, { success: false, message: 'Email address is required for notification.' });
    }
    if (!LifelineBuildRequest) {
      return sendSafe(res, 500, { success: false, message: 'Build queue model unavailable.' });
    }

    const payload = {
      buyer_id: buyerId,
      associate_name: associateName,
      user_id: req.user?.id || null,
      user_email: email,
      status: 'PENDING_BUILD',
      requested_at: new Date()
    };
    if (password) {
      payload.encrypted_password = encryptSecret(password);
    }

    await LifelineBuildRequest.upsert(payload);
    return sendSafe(res, 200, {
      success: true,
      status: 'PENDING_BUILD',
      setupEtaHours: 24,
      message: 'Your Lifeline setup is in progress and will be ready within 24 hours. We will notify you via email once completed.'
    });
  } catch (err) {
    console.error('Error in requestLifelineBuild:', err.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to submit Lifeline setup request.' });
  }
};

exports.getBuildRequestStatus = async (req, res) => {
  try {
    setNoStore(res);
    const buyerId = safeNumber(req.params.buyerId || req.query.buyerId, 0);
    if (!buyerId || !LifelineBuildRequest) {
      return sendSafe(res, 200, { success: true, status: 'UNKNOWN' });
    }
    const row = await LifelineBuildRequest.findOne({
      where: { buyer_id: buyerId },
      attributes: ['id', 'buyer_id', 'associate_name', 'user_email', 'status', 'requested_at', 'completed_at', 'notified_at'],
      raw: true
    });
    return sendSafe(res, 200, { success: true, data: row || null, status: row?.status || 'NOT_REQUESTED' });
  } catch (err) {
    return sendSafe(res, 500, { success: false, message: 'Failed to check build request status.' });
  }
};

exports.getAdminBuildRequests = async (req, res) => {
  try {
    setNoStore(res);
    if (!LifelineBuildRequest) return sendSafe(res, 200, { success: true, data: [] });
    const statusFilter = String(req.query.status || '').trim();
    const where = statusFilter ? { status: statusFilter } : {};
    const rows = await LifelineBuildRequest.findAll({
      where,
      order: [['requested_at', 'DESC']],
      limit: 200,
      raw: true
    });
    return sendSafe(res, 200, { success: true, data: rows });
  } catch (err) {
    return sendSafe(res, 500, { success: false, message: 'Failed to load build requests.' });
  }
};

exports.markBuildReadyAndNotify = async (req, res) => {
  try {
    setNoStore(res);
    const id = req.params.id;
    const buyerIdParam = safeNumber(req.body?.buyerId || req.body?.buyer_id, 0);
    if (!LifelineBuildRequest) {
      return sendSafe(res, 500, { success: false, message: 'Build queue model unavailable.' });
    }

    const record = id
      ? await LifelineBuildRequest.findByPk(id)
      : await LifelineBuildRequest.findOne({ where: { buyer_id: buyerIdParam } });

    if (!record) {
      return sendSafe(res, 404, { success: false, message: 'Build request not found.' });
    }

    const now = new Date();
    const mailRes = await sendLifelineReadyEmail(record.user_email, {
      buyerId: record.buyer_id,
      associateName: record.associate_name
    });

    await record.update({
      status: 'READY',
      encrypted_password: null,
      completed_at: now,
      notified_at: mailRes.sent ? now : record.notified_at
    });

    invalidateTree(record.buyer_id);

    return sendSafe(res, 200, {
      success: true,
      message: mailRes.sent
        ? 'Lifeline marked READY, password wiped, and email sent.'
        : 'Lifeline marked READY and password wiped (email queued/check SMTP config).',
      mail: mailRes,
      data: {
        id: record.id,
        buyer_id: record.buyer_id,
        status: record.status,
        completed_at: record.completed_at,
        notified_at: record.notified_at
      }
    });
  } catch (err) {
    console.error('Error in markBuildReadyAndNotify:', err.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to mark build ready.' });
  }
};

exports.triggerClosingSnapshotAdmin = async (req, res) => {
  try {
    setNoStore(res);
    const monthKey = req.body?.monthKey || req.query?.monthKey || null;
    const result = await runMonthEndClosingJob({
      monthKeyOverride: monthKey,
      skipLiveRefresh: true,
      reason: 'admin-manual-trigger'
    });
    invalidateTree();
    return sendSafe(res, 200, { success: true, data: result });
  } catch (err) {
    return sendSafe(res, 500, { success: false, message: 'Closing snapshot failed.' });
  }
};

// ---------------------------------------------------------------------------
// GET /live-check/:buyerId
// ---------------------------------------------------------------------------
const liveCheckResultCache = new Map();
const LIVE_CHECK_FRESH_MS = 15 * 1000;

exports.liveCheckLifelines = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const istParts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit'
    }).formatToParts(new Date());
    const year = Number(istParts.find((p) => p.type === 'year')?.value) || new Date().getFullYear();
    const month = Number(istParts.find((p) => p.type === 'month')?.value) || (new Date().getMonth() + 1);
    const monthKey = `${year}${String(month).padStart(2, '0')}`;
    const yearMonth = `${year}-${String(month).padStart(2, '0')}`;

    const forceLiveCheck = String(req.query.force || '') === '1' || String(req.query.checkJoinings || '') === '1';
    const cacheKey = `${rootId}:${monthKey}`;
    const cachedLive = liveCheckResultCache.get(cacheKey);
    if (!forceLiveCheck && cachedLive && Date.now() - cachedLive.at < LIVE_CHECK_FRESH_MS) {
      return sendSafe(res, 200, { ...cachedLive.payload, cachedFresh: true });
    }
    if (!forceLiveCheck) {
      const redisLive = await _lcRedisGet(`lc:v1:${cacheKey}`);
      if (redisLive) {
        liveCheckResultCache.set(cacheKey, { at: Date.now(), payload: redisLive });
        return sendSafe(res, 200, { ...redisLive, cachedFresh: true });
      }
    }

    const session = await withTimeout(retrieveSessionSafely(rootId), 3000, '__TIMEOUT__');
    if (session === '__TIMEOUT__') {
      return sendSafe(res, 200, {
        success: true, hasSession: true, sessionExpired: false, liveCheckSkipped: true, pvChanged: false, deltaTriggered: false
      });
    }
    if (!session) {
      return sendSafe(res, 200, {
        success: true, hasSession: false, sessionExpired: true, pvChanged: false, deltaTriggered: false
      });
    }

    if (typeof session.isAuthenticated === 'function') {
      const authed = await withTimeout(Promise.resolve(session.isAuthenticated()).catch(() => true), 2000, true);
      if (!authed) {
        removeSessionSafely(rootId);
        liveCheckResultCache.delete(cacheKey);
        return sendSafe(res, 200, {
          success: true, hasSession: false, sessionExpired: true, pvChanged: false, deltaTriggered: false
        });
      }
    }

    const stRows = sequelize
      ? await withTimeout(
          select(
            'SELECT state, macro_pv, processed_pv FROM rcm_sync_state WHERE owner_id = :owner AND month_key = :monthKey LIMIT 1',
            { owner: Number(rootId), monthKey }
          ).catch(() => []),
          1500,
          []
        )
      : [];

    const liveMacro = await withTimeout(syncLivePortalMacro({ rootId, session, force: forceLiveCheck, month, year }).catch(() => null), 4000, null);
    if (!liveMacro || !liveMacro.ok) {
      return sendSafe(res, 200, {
        success: true, hasSession: true, sessionExpired: false, liveCheckSkipped: true, pvChanged: false, deltaTriggered: false
      });
    }

    const livePv = round2(liveMacro.totalPv || 0);
    const exactSelfPv = liveMacro.selfPvVerified && liveMacro.selfPv !== null ? round2(liveMacro.selfPv) : 0;
    const exactSelfAmt = round2(liveMacro.selfAmt || 0);

    const prevState = stRows[0] ? String(stRows[0].state || '') : '';
    const prevMacroPv = stRows[0] ? round2(stRows[0].macro_pv || 0) : 0;
    const prevProcessedPv = stRows[0] ? round2(stRows[0].processed_pv || 0) : 0;

    const pvChanged = livePv > 0 && Math.abs(livePv - prevMacroPv) > 0.05;
    const hasGap = livePv > 0 && (prevState !== 'VERIFIED' || Math.abs(livePv - prevProcessedPv) > 0.05);

    let deltaTriggered = false;
    /* SMART_FAST_DELTA_TRIGGER */
    if (pvChanged || hasGap) {
      deltaTriggered = triggerBackgroundDeltaCrawl(session, rootId, { totalPv: livePv, selfPv: exactSelfPv });
    }

    const responsePayload = {
      success: true,
      hasSession: true,
      sessionExpired: false,
      totalPv: livePv,
      selfPv: exactSelfPv,
      selfAmt: exactSelfAmt,
      directLegs: liveMacro.directKids || [],
      newJoiningsDetected: 0,
      pvChanged,
      hasGap,
      deltaTriggered,
      checkedAt: liveMacro.checkedAt || new Date().toISOString()
    };
    liveCheckResultCache.set(cacheKey, { at: Date.now(), payload: responsePayload });
    _lcRedisSet(`lc:v1:${cacheKey}`, responsePayload, 15).catch(() => {});
    if (liveCheckResultCache.size > 2000) liveCheckResultCache.clear();

    // DB + turnover + RAM graph are already atomically updated before responding
    sendSafe(res, 200, responsePayload);

    (async () => {
      if (String(req.query.checkJoinings || '') === '1' && alertService && typeof alertService.syncCurrentMonthJoiningAlerts === 'function') {
        await withTimeout(alertService.syncCurrentMonthJoiningAlerts(rootId, monthKey), 3500, 0);
      }
      if ((String(req.query.checkJoinings || '') === '1' || pvChanged) && typeof rcmGroupScraper.syncRecentJoiningsGentle === 'function') {
        await withTimeout(rcmGroupScraper.syncRecentJoiningsGentle({ session, rootId, monthKey }), 4500, null);
      }
    })().catch((bgErr) => console.warn('[LIVE-CHECK BG WARN]:', bgErr.message));

    return undefined;
  } catch (error) {
    console.warn('Error in liveCheckLifelines:', error.message);
    return sendSafe(res, 200, {
      success: true, hasSession: true, sessionExpired: false, pvChanged: false, deltaTriggered: false
    });
  }
};

exports.logoutLifelines = async (req, res) => {
  try {
    setNoStore(res);
    const rootCandidates = [
      req.lifelinesRoot,
      req.sanitizedBuyerId,
      req.body?.buyerId,
      req.body?.buyer_id,
      req.query?.buyerId
    ].map((v) => String(v || '').trim()).filter(Boolean);

    for (const rootId of [...new Set(rootCandidates)]) {
      try { await removeSessionSafely(rootId); } catch {}
      try { treeCache.delete(rootId); } catch {}
      try { invalidateResponseCache(rootId); } catch {}
    }

    const headerToken = String(
      req.lifelinesToken ||
      req.headers?.['x-lifelines-token'] ||
      ''
    ).trim();
    if (headerToken) {
      try { revokeToken(headerToken); } catch {}
    }

    const logoutPushToken = String(req.body?.fcmToken || req.body?.token || '').trim();
    const verifiedLogoutRoot = req.lifelinesRoot ? String(req.lifelinesRoot).trim() : '';
    if (logoutPushToken.length >= 20 && logoutPushToken.length <= 512 && /^\d{4,12}$/.test(verifiedLogoutRoot)) {
      await unbindBuyerPushToken({ token: logoutPushToken, buyerId: verifiedLogoutRoot })
        .catch((e) => console.warn('[lifelines] Logout push unbind skipped:', e.message));
    }
  } catch (err) {
    console.warn('Error in logoutLifelines:', err.message);
  }
  return sendSafe(res, 200, { success: true, loggedOut: true });
};

exports.getSyncStatus = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;
    return sendSafe(res, 200, {
      success: true,
      data: {
        crawl: getCrawlStatusSafe(rootId),
        hasSession: Boolean(await retrieveSessionSafely(rootId))
      }
    });
  } catch (err) {
    return sendSafe(res, 200, { success: true, data: { crawl: { running: false, count: 0 }, hasSession: false } });
  }
};

// ---------------------------------------------------------------------------
// GET /overview/:buyerId
// ---------------------------------------------------------------------------


// =========================================================================
// VERIFIED DEVICE PUSH BINDING (Buyer ID <-> Device Token, Zero Email)
// =========================================================================
const ALLOWED_PUSH_PLATFORMS = ['ANDROID', 'IOS', 'WEB', 'DESKTOP'];

function isPlainMetaObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

async function withPushDbRetry(fn) {
  try {
    return await fn();
  } catch (err) {
    const msg = String(err?.message || '');
    if (/ETIMEDOUT|ECONNRESET|PROTOCOL_CONNECTION_LOST/i.test(msg)) {
      await new Promise((r) => setTimeout(r, 800));
      return await fn();
    }
    throw err;
  }
}

async function bindBuyerPushToken({ token, buyerId, platform, deviceMeta, fingerprint, userId }) {
  const safeToken = String(token || '').trim();
  const safeBuyerId = String(buyerId || '').trim();
  if (safeToken.length < 20 || safeToken.length > 512) {
    throw new Error('Invalid FCM token length');
  }
  if (!/^\d{4,12}$/.test(safeBuyerId)) {
    throw new Error('Invalid verified buyerId');
  }

  const { NotificationToken } = require('../models');
  const now = new Date();
  const upperPlat = platform ? String(platform).toUpperCase() : '';
  const explicitPlatform = ALLOWED_PUSH_PLATFORMS.includes(upperPlat) ? upperPlat : null;
  const safeUserId = Number(userId || 0) > 0 ? Number(userId) : null;

  let existing = await withPushDbRetry(() => NotificationToken.findOne({ where: { token: safeToken } }));
  if (!existing) {
    try {
      await withPushDbRetry(() => NotificationToken.create({
        token: safeToken,
        userId: safeUserId,
        activeBuyerId: safeBuyerId,
        lifelineVerifiedAt: now,
        platform: explicitPlatform || 'WEB',
        deviceMeta: isPlainMetaObject(deviceMeta) ? deviceMeta : {},
        deviceFingerprint: typeof fingerprint === 'string' ? fingerprint.slice(0, 255) : null,
        status: 'ACTIVE',
        failureCount: 0,
        lastUsedAt: now,
      }));
      return { action: 'CREATED', buyerId: safeBuyerId };
    } catch (err) {
      if (err.name !== 'SequelizeUniqueConstraintError') throw err;
      existing = await withPushDbRetry(() => NotificationToken.findOne({ where: { token: safeToken } }));
      if (!existing) throw err;
    }
  }

  const updates = {
    activeBuyerId: safeBuyerId,
    lifelineVerifiedAt: now,
    status: 'ACTIVE',
    failureCount: 0,
    lastUsedAt: now,
  };
  if (!existing.userId && safeUserId) updates.userId = safeUserId;
  if (explicitPlatform) updates.platform = explicitPlatform;
  if (isPlainMetaObject(deviceMeta)) updates.deviceMeta = deviceMeta;
  if (typeof fingerprint === 'string') updates.deviceFingerprint = fingerprint.slice(0, 255);

  await withPushDbRetry(() => existing.update(updates));
  return { action: 'BOUND', buyerId: safeBuyerId };
}

async function unbindBuyerPushToken({ token, buyerId }) {
  const { Op } = require('sequelize');
  const { NotificationToken } = require('../models');
  const [affected] = await withPushDbRetry(() => NotificationToken.update(
    { activeBuyerId: null, lifelineVerifiedAt: null },
    { where: { token, activeBuyerId: { [Op.in]: [String(buyerId).trim()] } } }
  ));
  return { affected };
}

exports.bindPushToken = async (req, res) => {
  try {
    setNoStore(res);
    // Strictly derived from verified requireLifelinesAuth JWT; body buyerId is ignored
    const verifiedBuyerId = req.lifelinesRoot ? String(req.lifelinesRoot).trim() : '';
    if (!/^\d{4,12}$/.test(verifiedBuyerId)) {
      return sendSafe(res, 401, { success: false, message: 'Verified Lifeline session required.' });
    }

    const fcmToken = String(req.body?.fcmToken || req.body?.token || '').trim();
    if (fcmToken.length < 20 || fcmToken.length > 512) {
      return sendSafe(res, 400, { success: false, message: 'Valid fcmToken is required.' });
    }

    const result = await bindBuyerPushToken({
      token: fcmToken,
      buyerId: verifiedBuyerId,
      platform: req.body?.platform,
      deviceMeta: req.body?.deviceMeta,
      fingerprint: req.body?.fingerprint,
      userId: Number(req.user?.id || req.user?.userId || 0) || null,
    });

    return sendSafe(res, 200, {
      success: true,
      boundBuyerId: verifiedBuyerId,
      action: result.action,
    });
  } catch (err) {
    console.warn('Error in bindPushToken:', err.message);
    return sendSafe(res, 503, { success: false, message: 'Could not bind push token right now.' });
  }
};
