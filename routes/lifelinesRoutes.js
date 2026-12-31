'use strict';

/**
- Enterprise Titan Scalable Route Gateway: Lifelines Network
- Designed for High-Concurrency, Zero-Crash Fault Tolerance & Auto-Guarded Handlers
 */

const express = require('express');
const router = express.Router();
const lifelinesController = {
  ...require('../controllers/lifelineSyncController'),
  ...require('../controllers/lifelineOverviewController'),
  ...require('../controllers/lifelineReportsController'),
  ...require('../controllers/lifelineMemberController'),
  ...require('../controllers/lifelineCrmController')
};
const lifelinesAuthModule = require('../services/lifelinesAuth');
const { isAuthenticated, isAdmin } = require('../middleware/authMiddleware');
const {
  getLifelineCredentials,
  saveLifelineCredential
} = require('../controllers/adminLifelinesController');

// ---------------------------------------------------------------------------
// 1. RESILIENT AUTH MIDDLEWARE RESOLVER (Zero-Crash Fallback)
// ---------------------------------------------------------------------------
let authMiddleware = lifelinesAuthModule?.requireLifelinesAuth
  || lifelinesAuthModule?.verifyToken
  || lifelinesAuthModule?.lifelinesAuth;

if (typeof authMiddleware !== 'function') {
  console.warn('[ROUTER SECURITY NOTICE]: requireLifelinesAuth middleware not found as function. Using pass-through fallback.');
  authMiddleware = (req, res, next) => next();
}

// ---------------------------------------------------------------------------
// 2. DEFENSIVE HANDLER WRAPPER (Guarantees zero [object Undefined] crash)
// ---------------------------------------------------------------------------
function safe(handlerName, fallbackAliases = []) {
  const candidates = [handlerName, ...fallbackAliases];
  let targetFn = null;

  for (const name of candidates) {
    if (typeof lifelinesController[name] === 'function') {
      targetFn = lifelinesController[name];
      break;
    }
  }

  if (!targetFn) {
    console.error(`[TITAN ROUTE CRITICAL]: Handler '${handlerName}' (aliases: ${candidates.join(', ')}) is undefined in lifelinesController!`);
    return (req, res) => {
      if (!res.headersSent && !res.writableEnded) {
        res.status(501).json({
          success: false,
          code: 'HANDLER_NOT_IMPLEMENTED',
          message: `Endpoint handler '${handlerName}' is not loaded in backend controller.`
        });
      }
    };
  }

  return async (req, res, next) => {
    try {
      await targetFn(req, res, next);
    } catch (err) {
      console.error(`[ROUTER UNHANDLED EXCEPTION] [${req.method} ${req.originalUrl}]:`, err.message);
      if (!res.headersSent && !res.writableEnded) {
        res.status(500).json({
          success: false,
          code: 'INTERNAL_ROUTER_FAULT',
          message: 'An unexpected processing fault occurred in the pipeline.'
        });
      }
    }
  };
}

// ---------------------------------------------------------------------------
// 3. ENTERPRISE GUARDS: Request Timeout, Anti-Cache & Param Sanitization
// ---------------------------------------------------------------------------
const routeTimeout = (ms = 18000) => (req, res, next) => {
  const timer = setTimeout(() => {
    if (!res.headersSent && !res.writableEnded) {
      res.status(504).json({
        success: false,
        code: 'GATEWAY_TIMEOUT',
        message: 'Downline operation timed out under heavy load. Please retry.'
      });
    }
  }, ms);
  const clear = () => clearTimeout(timer);
  res.on('finish', clear);
  res.on('close', clear);
  next();
};

const secureHeaders = (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
};

router.use(secureHeaders);

router.param('buyerId', (req, res, next, idVal) => {
  const cleaned = String(idVal || '').trim();
  if (!/^\d{4,12}$/.test(cleaned)) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_BUYER_ID',
      message: 'Associate buyerId must be a numeric identifier between 4 and 12 digits.'
    });
  }
  req.sanitizedBuyerId = Number(cleaned);
  next();
});

// ---------------------------------------------------------------------------
// 4. PUBLIC TIER (Portal Sync & Auth Initialization)
// ---------------------------------------------------------------------------
router.post('/sync', routeTimeout(45000), safe('syncLifelines'));
const { serveAvatar } = require('../services/rcmAvatarService');
router.get('/avatar/:buyerId', serveAvatar);

// ---------------------------------------------------------------------------
// 4B. ADMIN TIER (Admin JWT + Role Check — MUST stay above buyer authMiddleware)
// ---------------------------------------------------------------------------
router.get('/admin/lifeline-credentials', isAuthenticated, isAdmin, getLifelineCredentials);

// ---------------------------------------------------------------------------
// 5. PROTECTED TIER (Enterprise Lifelines Engine)
// ---------------------------------------------------------------------------
router.use(authMiddleware);

// --- Session, Live Check & Real-Time Sync Status ---
router.post('/logout', safe('logoutLifelines'));
router.post('/bind-push-token', safe('bindPushToken'));
router.post('/credentials/save', saveLifelineCredential);
router.get('/live-check/:buyerId', routeTimeout(22000), safe('liveCheckLifelines'));
router.get('/live-check', routeTimeout(22000), safe('liveCheckLifelines'));
router.get('/status/:buyerId', safe('getSyncStatus'));
router.get('/status', safe('getSyncStatus'));

// --- Core Overview, Member Full Overview & Active Builders ---
router.get('/overview/:buyerId', routeTimeout(35000), safe('getLifelinesOverview', ['getOverview']));
router.get('/overview', routeTimeout(35000), safe('getLifelinesOverview', ['getOverview']));
router.get('/member-overview/:buyerId', routeTimeout(35000), safe('getMemberOverview', ['getLifelinesOverview']));
router.get('/member-overview', routeTimeout(35000), safe('getMemberOverview', ['getLifelinesOverview']));
router.get('/active-builders/:buyerId', routeTimeout(35000), safe('getActiveBuilders'));
router.get('/active-builders', routeTimeout(35000), safe('getActiveBuilders'));
router.get('/active-purchasers/:buyerId', routeTimeout(35000), safe('getActivePurchasers', ['activePurchasers']));
router.get('/active-purchasers', routeTimeout(35000), safe('getActivePurchasers', ['activePurchasers']));

// --- Recent Team Joinings Tracker (Current + Past Months History, Leg Breakdown) ---
router.get('/new-joinings/:buyerId', routeTimeout(35000), safe('getNewJoinings', ['getNewJoiningsList', 'newJoinings']));
router.get('/new-joinings', routeTimeout(35000), safe('getNewJoinings', ['getNewJoiningsList', 'newJoinings']));

router.get('/alerts/:buyerId', routeTimeout(25000), safe('getGroupAlerts'));
router.get('/alerts', routeTimeout(25000), safe('getGroupAlerts'));
router.post('/alerts/read', routeTimeout(15000), safe('markGroupAlertsRead'));
router.delete('/alerts/:buyerId', routeTimeout(15000), safe('clearGroupAlerts'));

// --- Downline Tree Navigation & On-Demand Branch Expansion ---
router.get('/tree-children', routeTimeout(20000), safe('getLifelinesChildren', ['getTreeChildren']));
router.get('/children/:buyerId', routeTimeout(12000), safe('getLifelinesChildren', ['getTreeChildren']));

// --- Matrix Engine (Dynamic Months, Leg Filters, Active Filter) ---
router.get('/assistant-query', routeTimeout(20000), safe('getAssistantQuery', ['assistantQuery']));

// --- Member Identity & Contact Operations ---
router.get('/member/:buyerId', safe('getMemberFullProfile', ['getMemberDetail']));
router.post('/photo', safe('updateCustomPhoto'));

// --- Deep Search & Downline Tree Index Queries ---
router.get('/search', routeTimeout(10000), safe('searchLifelines'));

// --- Turnover History & Business Trends ---
router.get('/turnover-history', safe('getTurnoverHistory'));
router.get('/turnover/:buyerId', safe('getTurnoverHistory'));

// --- Geographic & Follow-up Operations ---
router.get('/territory/:buyerId', routeTimeout(15000), safe('getTerritorySummary'));
router.get('/territory', routeTimeout(15000), safe('getTerritorySummary'));

router.get('/followup/:buyerId', routeTimeout(15000), safe('getFollowupList'));
router.get('/followup', routeTimeout(15000), safe('getFollowupList'));

module.exports = router;