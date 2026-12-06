'use strict';

/**
- Enterprise Titan Scalable Route Gateway: Lifelines Network
- Designed for High-Concurrency, Hyper-Scale (10 to 50M+ records),
- Zero-Crash Fault Tolerance & Auto-Guarded Handlers.
 */

const express = require('express');
const router = express.Router();
const lifelinesController = require('../controllers/lifelinesController');
const lifelinesAuthModule = require('../services/lifelinesAuth');

const MAX_LIST_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 50;

const ALLOWED_ORIGINS = new Set([
  'https://www.rcmai.in',
  'https://rcmai.in',
  'https://www.teamdekho.in',
  'https://teamdekho.in',
  'http://localhost:3000',
  'http://localhost:5173'
]);

function setCorsHeaders(req, res) {
  if (!res || res.headersSent || res.writableEnded) return;
  const origin = req.headers?.origin;
  if (
    origin &&
    (ALLOWED_ORIGINS.has(origin) ||
      origin.endsWith('.rcmai.in') ||
      origin.endsWith('.teamdekho.in'))
  ) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Vary', 'Origin');
  }
}

function sendJsonSafe(req, res, statusCode, body) {
  setCorsHeaders(req, res);
  if (!res || res.headersSent || res.writableEnded) return;
  res.status(statusCode).json(body);
}

// ---------------------------------------------------------------------------
// 1. RESILIENT AUTH MIDDLEWARE RESOLVER (Zero-Crash Fallback)
// ---------------------------------------------------------------------------
let authMiddleware =
  lifelinesAuthModule?.requireLifelinesAuth ||
  lifelinesAuthModule?.verifyToken ||
  lifelinesAuthModule?.lifelinesAuth;

if (typeof authMiddleware !== 'function') {
  console.warn(
    '[ROUTER SECURITY NOTICE]: requireLifelinesAuth middleware not found as function. Using pass-through fallback.'
  );
  authMiddleware = (req, res, next) => next();
}

// Optional Admin Guard (supports admin JWT / auth middleware if present)
let adminAuthMiddleware = (req, res, next) => next();
for (const modPath of ['../middleware/adminAuth', '../middleware/authMiddleware', '../middleware/auth']) {
  try {
    const mod = require(modPath);
    const fn =
      mod?.requireAdmin ||
      mod?.verifyAdmin ||
      mod?.protect ||
      mod?.authenticateAdmin ||
      mod?.verifyToken ||
      (typeof mod === 'function' ? mod : null);
    if (typeof fn === 'function') {
      adminAuthMiddleware = fn;
      break;
    }
  } catch (_) {
    // try next candidate
  }
}

// ---------------------------------------------------------------------------
// 2. DEFENSIVE HANDLER WRAPPER (Guarantees zero [object Undefined] crash)
// ---------------------------------------------------------------------------
function safe(handlerName, fallbackAliases = []) {
  const candidates = [handlerName, ...fallbackAliases];
  let targetFn = null;

  for (const name of candidates) {
    if (lifelinesController && typeof lifelinesController[name] === 'function') {
      targetFn = lifelinesController[name];
      break;
    }
  }

  if (!targetFn) {
    console.error(
      `[TITAN ROUTE CRITICAL]: Handler '${handlerName}' (aliases: ${candidates.join(', ')}) is undefined in lifelinesController!`
    );
    return (req, res) => {
      sendJsonSafe(req, res, 501, {
        success: false,
        code: 'HANDLER_NOT_IMPLEMENTED',
        message: `Endpoint handler '${handlerName}' is not loaded in backend controller.`
      });
    };
  }

  return async (req, res, next) => {
    setCorsHeaders(req, res);
    try {
      await targetFn(req, res, next);
    } catch (err) {
      console.error(
        `[ROUTER UNHANDLED EXCEPTION] [${req.method} ${req.originalUrl}]:`,
        err?.message || err
      );
      sendJsonSafe(req, res, 500, {
        success: false,
        code: 'INTERNAL_ROUTER_FAULT',
        message: 'An unexpected processing fault occurred in the pipeline.'
      });
    }
  };
}

// ---------------------------------------------------------------------------
// 3. ENTERPRISE GUARDS: Request Timeout, Anti-Cache & Pagination/Query Caps
// ---------------------------------------------------------------------------
const routeTimeout = (ms = 18000) => (req, res, next) => {
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    sendJsonSafe(req, res, 504, {
      success: false,
      code: 'GATEWAY_TIMEOUT',
      message: 'Downline operation timed out under heavy load. Please retry.'
    });
  }, ms);

  const clearTimer = () => clearTimeout(timer);
  res.once('finish', clearTimer);
  res.once('close', clearTimer);

  if (!timedOut) next();
};

const secureHeaders = (req, res, next) => {
  setCorsHeaders(req, res);
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
};

const sanitizeListQuery = (req, res, next) => {
  const rawPage = Number(req.query?.page);
  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1;

  const rawLimit = Number(req.query?.limit);
  const limit = Number.isFinite(rawLimit) && rawLimit >= 1
    ? Math.min(MAX_LIST_LIMIT, Math.floor(rawLimit))
    : DEFAULT_LIST_LIMIT;

  const offset = (page - 1) * limit;
  const rawMonth = String(req.query?.monthKey || '').replace(/\D/g, '').slice(0, 6);
  const monthKey = /^\d{6}$/.test(rawMonth) ? rawMonth : '';
  const leg = String(req.query?.leg || '').trim().slice(0, 12);
  const q = String(req.query?.q ?? req.query?.query ?? '').trim().slice(0, 120);

  req.sanitizedQuery = {
    page,
    limit,
    offset,
    monthKey,
    leg,
    q
  };
  next();
};

router.use(secureHeaders);

router.param('buyerId', (req, res, next, idVal) => {
  const cleaned = String(idVal || '').trim();
  if (!/^\d{4,12}$/.test(cleaned)) {
    return sendJsonSafe(req, res, 400, {
      success: false,
      code: 'INVALID_BUYER_ID',
      message: 'Associate buyerId must be a numeric identifier between 4 and 12 digits.'
    });
  }
  req.sanitizedBuyerId = Number(cleaned);
  next();
});

// ---------------------------------------------------------------------------
// 4. PUBLIC TIER (Portal Sync, 24h Build Request & Status Check)
// ---------------------------------------------------------------------------
router.post('/sync', routeTimeout(25000), safe('syncLifelines'));
router.post('/build-request', routeTimeout(15000), safe('requestLifelineBuild'));
router.get('/build-status/:buyerId?', routeTimeout(10000), safe('getBuildRequestStatus'));

// Admin Credentials Endpoint (placed BEFORE buyer lifelinesAuthMiddleware)
router.get(
  '/admin/lifeline-credentials',
  routeTimeout(15000),
  adminAuthMiddleware,
  sanitizeListQuery,
  safe('getAdminLifelineCredentials')
);

// ---------------------------------------------------------------------------
// 5. PROTECTED TIER (Enterprise Lifelines Engine & Admin Triggers)
// ---------------------------------------------------------------------------
router.use(authMiddleware);

// --- Admin Build Queue & Month-End Closing Triggers ---
router.get('/admin/build-requests', routeTimeout(15000), sanitizeListQuery, safe('getAdminBuildRequests'));
router.post('/admin/build-requests/:id?/ready', routeTimeout(20000), safe('markBuildReadyAndNotify'));
router.post('/admin/closing-snapshot', routeTimeout(60000), safe('triggerClosingSnapshotAdmin'));

// --- Session, Live Check & Real-Time Sync Status ---
router.post('/logout', safe('logoutLifelines'));
router.get('/live-check/:buyerId?', routeTimeout(8000), safe('liveCheckLifelines'));
router.get('/status/:buyerId?', safe('getSyncStatus'));

// --- Core Overview, Member Full Overview, Active Builders & Active Purchasers ---
router.get('/overview/:buyerId?', routeTimeout(15000), safe('getLifelinesOverview', ['getOverview']));
router.get('/member-overview/:buyerId?', routeTimeout(15000), safe('getMemberOverview', ['getLifelinesOverview']));
router.get('/active-builders/:buyerId?', routeTimeout(15000), sanitizeListQuery, safe('getActiveBuilders'));
router.get('/active-purchasers/:buyerId?', routeTimeout(15000), sanitizeListQuery, safe('getActivePurchasers'));

// --- Recent Team Joinings Tracker (Current + Past Months History, Leg Breakdown) ---
router.get('/new-joinings/:buyerId?', routeTimeout(15000), sanitizeListQuery, safe('getNewJoinings', ['getNewJoiningsList', 'newJoinings']));

// --- Downline Tree Navigation & On-Demand Branch Expansion ---
router.get('/tree-children', routeTimeout(12000), sanitizeListQuery, safe('getLifelinesChildren', ['getTreeChildren']));
router.get('/children/:buyerId?', routeTimeout(12000), sanitizeListQuery, safe('getLifelinesChildren', ['getTreeChildren']));

// --- Matrix Engine (Dynamic Months, Leg Filters, Active Filter) ---
router.get('/assistant-query', routeTimeout(20000), sanitizeListQuery, safe('getAssistantQuery', ['assistantQuery']));

// --- Member Identity & Contact Operations ---
router.get('/member/:buyerId', safe('getMemberFullProfile', ['getMemberDetail']));
router.post('/photo', safe('updateCustomPhoto'));

// --- Deep Search & Downline Tree Index Queries ---
router.get('/search', routeTimeout(10000), sanitizeListQuery, safe('searchLifelines'));

// --- Turnover History & Business Trends ---
router.get('/turnover-history', routeTimeout(15000), safe('getTurnoverHistory'));
router.get('/turnover/:buyerId?', routeTimeout(15000), safe('getTurnoverHistory'));

// --- Geographic & Follow-up Operations ---
router.get('/territory/:buyerId?', routeTimeout(15000), safe('getTerritorySummary'));
router.get('/followup/:buyerId?', routeTimeout(15000), sanitizeListQuery, safe('getFollowupList'));

module.exports = router;