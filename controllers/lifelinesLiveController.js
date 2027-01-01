'use strict';
/* rcm-patch-v2 */

/**
 * controllers/lifelinesLiveController.js
 * Hyper-scale live counters & bucket analytics (10 to 50M+ scale safe):
 *  - total_members, terminated_members, inactive_members, active_buyers
 *  - total_sale (Rs.) and group PV
 *  - Paginated PV buckets and leg splits (A, B, C, ...)
 *  - Portal-safe smart live-check refresh with concurrency cap, cooldown & timeouts
 */

const activeView = require('../services/rcmActiveView');
const rcmGroupScraper = require('../services/rcmGroupScraper');
const { getSession, clearSession } = require('../services/rcmSessionService');

let treeSearchHelper = null;
try {
  treeSearchHelper = require('../utils/treeSearchHelper');
} catch {
  // Optional cache invalidator
}

const MONEY_EPS = 0.05;
const REFRESH_LOCK_TTL_MS = 10 * 60 * 1000;
const REFRESH_COOLDOWN_MS = Math.max(60 * 1000, Number(process.env.RCM_REFRESH_COOLDOWN_MS) || (5 * 60 * 1000));
const MAX_CONCURRENT_REFRESHES = Math.max(1, Math.min(2, Number(process.env.RCM_MAX_CONCURRENT_REFRESHES) || 1));
const MAX_TRACKED_ENTRIES = 2000;
const PORTAL_CHECK_TIMEOUT_MS = 4000;
const DB_READ_TIMEOUT_MS = 5000;
const SUMMARY_CACHE_TTL_MS = 5000;
const DEFAULT_BUCKET_LIMIT = 50;
const MAX_BUCKET_LIMIT = 200;

const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const round2 = (v) => Math.round(num(v, 0) * 100) / 100;
const truthy = (v) => ['1', 'true', 'yes'].includes(String(v || '').toLowerCase());
const monthKeyOf = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;

function cleanMonthKey(raw) {
  const cleaned = String(raw || '').replace(/\D/g, '').slice(0, 6);
  return /^\d{6}$/.test(cleaned) ? cleaned : '';
}

function sendSafe(res, statusCode, payload) {
  if (!res || res.headersSent || res.writableEnded) return undefined;
  return res.status(statusCode).json(payload);
}

function withTimeout(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

function invalidateTreeSafe(rootId) {
  try {
    if (treeSearchHelper && typeof treeSearchHelper.invalidateTree === 'function') {
      treeSearchHelper.invalidateTree(String(rootId));
    }
  } catch {
    // Best-effort cache invalidation
  }
  const prefix = `${String(rootId)}:`;
  for (const k of summaryCache.keys()) {
    if (k.startsWith(prefix)) summaryCache.delete(k);
  }
}

function resolveRoot(req, res, suppliedRoot) {
  const tokenRoot = req.lifelinesRoot ? Number(req.lifelinesRoot) : null;
  const supplied = num(suppliedRoot, 0);
  if (tokenRoot) {
    if (supplied && supplied !== tokenRoot) {
      sendSafe(res, 403, { success: false, message: 'You can only access your own tree.' });
      return null;
    }
    return tokenRoot;
  }
  if (!supplied) {
    sendSafe(res, 400, { success: false, message: 'buyerId is required.' });
    return null;
  }
  return supplied;
}

// ---------------------------------------------------------------------------
// Bounded Refresh Locks, Cooldowns & Short Single-Flight Summary Cache
// ---------------------------------------------------------------------------
const refreshing = new Map();
const lastRefreshStartedAt = new Map();
const summaryCache = new Map();
const summaryInflight = new Map();

function pruneRefreshMaps(now = Date.now()) {
  for (const [k, startedAt] of refreshing.entries()) {
    if (now - startedAt >= REFRESH_LOCK_TTL_MS) refreshing.delete(k);
  }
  if (lastRefreshStartedAt.size > MAX_TRACKED_ENTRIES) {
    for (const [k, at] of lastRefreshStartedAt.entries()) {
      if (now - at >= REFRESH_COOLDOWN_MS * 2) lastRefreshStartedAt.delete(k);
      if (lastRefreshStartedAt.size <= MAX_TRACKED_ENTRIES * 0.75) break;
    }
  }
  if (summaryCache.size > MAX_TRACKED_ENTRIES) {
    summaryCache.clear();
  }
}

function isRefreshing(rootId) {
  const key = String(rootId);
  const startedAt = refreshing.get(key);
  if (startedAt) {
    if (Date.now() - startedAt < REFRESH_LOCK_TTL_MS) return true;
    refreshing.delete(key);
  }
  const crawl = typeof rcmGroupScraper.getCrawlStatus === 'function'
    ? rcmGroupScraper.getCrawlStatus(key)
    : null;
  return Boolean(crawl && crawl.running);
}

function isInCooldown(rootId) {
  const at = lastRefreshStartedAt.get(String(rootId));
  return Boolean(at && Date.now() - at < REFRESH_COOLDOWN_MS);
}

const portalGovernor = require('../services/portalGovernor');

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
            if (isComplete || error) refreshing.delete(key);
          }
        })
      );
      if (isManual) {
        try {
          const smart = require('../services/smartReportService');
          if (smart && typeof smart.syncSmartReportForRoot === 'function') {
            smart.syncSmartReportForRoot(key, session, { pageSize: 500, maxPages: 4, delayMs: 250 }).catch(() => {});
          }
        } catch {}
      }
      return { started: true, refreshing: true, throttled: false };
    } catch (err) {
      console.warn(`[LIVE CRAWLER START WARN] ${key}:`, err.message);
      refreshing.delete(key);
    }
  }

  if (typeof rcmGroupScraper.syncSkeletonNow === 'function') {
    portalGovernor.runWithContext(crawlCtx, () =>
      rcmGroupScraper
        .syncSkeletonNow({ session, buyerId: key, month, year, knownMacroPv })
        .catch((err) => {
          if (err && (err.message === 'PORTAL_PAUSED' || err.message === 'PORTAL_BLOCKED')) return;
          console.warn(`[LIVE REFRESH WARN] ${key}:`, err.message);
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
}

async function getSummaryFast(rootId, monthKey, { bypassCache = false } = {}) {
  const cacheKey = `${rootId}:${monthKey}`;
  if (!bypassCache) {
    const hit = summaryCache.get(cacheKey);
    if (hit && Date.now() - hit.at < SUMMARY_CACHE_TTL_MS) {
      return hit.value;
    }
  }

  const inflight = summaryInflight.get(cacheKey);
  if (inflight) return inflight;

  const p = withTimeout(
    activeView.getSummary(rootId, monthKey),
    DB_READ_TIMEOUT_MS,
    { exists: false, monthKey, timedOut: true }
  )
    .then((summary) => {
      if (summary && !summary.timedOut) {
        summaryCache.set(cacheKey, { at: Date.now(), value: summary });
      }
      return summary;
    })
    .finally(() => {
      if (summaryInflight.get(cacheKey) === p) summaryInflight.delete(cacheKey);
    });

  summaryInflight.set(cacheKey, p);
  return p;
}

function shapeSummary(summary, live) {
  if (!summary || !summary.exists) {
    return {
      month: summary?.monthKey || monthKeyOf(new Date()),
      synced: false,
      state: 'NOT_SYNCED',
      status: live.refreshing ? 'UPDATING' : 'WAITING',
      macroPv: live.livePv || 0,
      totalSale: { exact: false, amt: 0, verifiedAmt: 0, estLow: 0, estHigh: 0 },
      counts: { totalMembers: 0, terminatedMembers: 0, inactiveMembers: 0, activeBuyers: 0 },
      buyers: 0,
      legs: [],
      live
    };
  }

  const exact = summary.state === 'VERIFIED' && summary.amtComplete && !live.pvChanged;
  let status = 'CACHED';
  if (live.refreshing) status = 'UPDATING';
  else if (summary.state === 'VERIFIED' && !live.pvChanged) status = 'LIVE';

  const effectiveMacroPv = live.livePv > 0
    ? Math.max(num(summary.macroPv, 0), live.livePv)
    : num(summary.macroPv, 0);

  return {
    month: summary.monthKey,
    synced: true,
    state: live.pvChanged ? 'BOUNDED' : summary.state,
    status,
    verified: summary.state === 'VERIFIED' && !live.pvChanged,
    verifiedAt: summary.verifiedAt,
    updatedAt: summary.updatedAt,
    macroPv: effectiveMacroPv,
    processedPv: summary.processedPv,
    residualPv: live.pvChanged
      ? Math.max(0, round2(effectiveMacroPv - num(summary.processedPv, 0)))
      : summary.residualPv,
    coveragePct: summary.coveragePct,
    totalSale: {
      exact,
      amt: exact ? summary.totals.amt : (summary.estLow || summary.totals.amt),
      verifiedAmt: summary.totals.amt,
      estLow: summary.estLow || summary.totals.amt,
      estHigh: summary.estHigh || summary.totals.amt
    },
    counts: summary.counts,
    buyers: summary.totals.buyers,
    buyersSelfPv: summary.totals.selfPv,
    legs: summary.legs,
    live
  };
}

// ---------------------------------------------------------------------------
// GET /live-summary/:buyerId
// ---------------------------------------------------------------------------
exports.getLiveSummary = async (req, res) => {
  try {
    if (!res.headersSent) res.set('Cache-Control', 'no-store');
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const now = new Date();
    const currentMonthKey = monthKeyOf(now);
    const requestedMonth = cleanMonthKey(req.query.monthKey || req.query.month_key);
    const monthKey = requestedMonth || currentMonthKey;
    const isCurrentMonth = monthKey === currentMonthKey;
    const force = truthy(req.query.force);
    const checkRequested = isCurrentMonth && (truthy(req.query.check) || force);

    const summary = await getSummaryFast(rootId, monthKey, { bypassCache: checkRequested });

    const live = {
      checkRequested,
      checked: false,
      sessionActive: false,
      sessionExpired: false,
      pvChanged: false,
      hasGap: false,
      throttled: false,
      livePv: 0,
      liveSelfPv: 0,
      refreshing: isCurrentMonth ? isRefreshing(rootId) : false
    };

    if (live.checkRequested) {
      live.checked = true;
      const session = await getSession(rootId);
      if (!session) {
        live.sessionExpired = true;
      } else {
        live.sessionActive = true;
        const m = now.getMonth() + 1;
        const y = now.getFullYear();

        const pvSnap = typeof rcmGroupScraper.fetchPvOnlyFull === 'function'
          ? await withTimeout(
              rcmGroupScraper.fetchPvOnlyFull(session, rootId, m, y),
              PORTAL_CHECK_TIMEOUT_MS,
              { ok: false, timeout: true }
            )
          : { ok: false };

        if (pvSnap?.error === 'SESSION_EXPIRED') {
          live.sessionActive = false;
          live.sessionExpired = true;
          if (typeof clearSession === 'function') {
            clearSession(rootId).catch(() => {});
          }
        } else {
          if (pvSnap?.ok) {
            live.livePv = round2(pvSnap.groupPv);
            live.liveSelfPv = round2(pvSnap.selfPv);
            live.pvChanged = Math.abs(live.livePv - num(summary?.macroPv, 0)) > MONEY_EPS;
          }

          live.hasGap =
            !summary?.exists ||
            summary.state !== 'VERIFIED' ||
            !summary.amtComplete ||
            (pvSnap?.ok && Math.abs(live.livePv - num(summary.processedPv, 0)) > MONEY_EPS);

          if (force || live.pvChanged || live.hasGap) {
            const refreshRes = startRefresh(rootId, session, {
              knownMacroPv: live.livePv || num(summary?.macroPv, 0),
              includeStructure: true,
              forceFullCrawl: false,
              bypassCooldown: force
            });
            live.refreshing = refreshRes.refreshing;
            live.throttled = refreshRes.throttled;
          }
        }
      }
    }

    return sendSafe(res, 200, { success: true, data: shapeSummary(summary, live) });
  } catch (error) {
    console.error('Error in getLiveSummary:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Could not load live summary.' });
  }
};

// ---------------------------------------------------------------------------
// GET /pv-buckets/:buyerId
// ---------------------------------------------------------------------------
exports.getPvBuckets = async (req, res) => {
  try {
    if (!res.headersSent) res.set('Cache-Control', 'no-store');
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const requestedMonth = cleanMonthKey(req.query.monthKey || req.query.month_key);
    const monthKey = requestedMonth || monthKeyOf(new Date());
    const legRaw = String(req.query.leg || '').trim().toUpperCase().replace(/^LEG\s*/, '').slice(0, 6);

    const limit = Math.min(Math.max(Math.floor(num(req.query.limit, DEFAULT_BUCKET_LIMIT)), 1), MAX_BUCKET_LIMIT);
    const page = Math.max(Math.floor(num(req.query.page, 1)), 1);
    const offset = req.query.offset !== undefined && req.query.offset !== ''
      ? Math.max(Math.floor(num(req.query.offset, 0)), 0)
      : (page - 1) * limit;

    const rawMinPv = req.query.minPv;
    const rawMaxPv = req.query.maxPv;
    const minPv = rawMinPv !== undefined && rawMinPv !== '' && Number.isFinite(Number(rawMinPv))
      ? Math.max(0, Number(rawMinPv))
      : null;
    const maxPv = rawMaxPv !== undefined && rawMaxPv !== '' && Number.isFinite(Number(rawMaxPv))
      ? Math.max(0, Number(rawMaxPv))
      : null;

    const result = await withTimeout(
      activeView.getBuckets({
        ownerId: rootId,
        monthKey,
        leg: legRaw || null,
        bucket: req.query.bucket ? String(req.query.bucket).trim().slice(0, 16) : null,
        minPv,
        maxPv,
        limit,
        offset
      }),
      DB_READ_TIMEOUT_MS,
      null
    );

    if (!result) {
      return sendSafe(res, 504, { success: false, message: 'PV bucket query timed out. Please retry.' });
    }

    return sendSafe(res, 200, {
      success: true,
      data: {
        month: monthKey,
        ...result,
        pagination: {
          page,
          limit,
          offset,
          returned: result.rows?.length || 0,
          hasMore: (result.rows?.length || 0) >= limit
        }
      }
    });
  } catch (error) {
    console.error('Error in getPvBuckets:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Could not load PV buckets.' });
  }
};

// ---------------------------------------------------------------------------
// POST /live-refresh
// ---------------------------------------------------------------------------
exports.postLiveRefresh = async (req, res) => {
  try {
    if (!res.headersSent) res.set('Cache-Control', 'no-store');
    const rootId = resolveRoot(req, res, req.body?.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const session = await getSession(rootId);
    if (!session) {
      return sendSafe(res, 409, {
        success: false,
        sessionExpired: true,
        message: 'Please log in again to refresh.'
      });
    }

    const forceFullCrawl = truthy(req.body?.forceFullCrawl || req.query.forceFullCrawl);
    const result = startRefresh(rootId, session, {
      includeStructure: true,
      forceFullCrawl,
      bypassCooldown: false
    });

    if (result.throttled && !result.refreshing) {
      return sendSafe(res, 429, {
        success: false,
        throttled: true,
        refreshing: false,
        message: 'Refresh recently triggered or server is busy. Please wait a few seconds.'
      });
    }

    return sendSafe(res, 202, {
      success: true,
      started: result.started,
      refreshing: result.refreshing
    });
  } catch (error) {
    console.error('Error in postLiveRefresh:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Could not start refresh.' });
  }
};