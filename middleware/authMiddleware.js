'use strict';

/**
 * @file src/middleware/authMiddleware.js
 * @description Titan Security Gatekeeper (Hyper-Scale Hardened)
 *  - Strict HS256 JWT verification (isolated from downstream handler errors)
 *  - Throttled Redis presence tracking (prevents write storms)
 *  - 30s bounded status cache + TiDB retry (protects DB pool at high concurrency)
 *  - Accurate mounted-path matching, schema-safe attributes & fresh premium verification
 */

const jwt = require('jsonwebtoken');
const { logger } = require('../utils/logger');
const models = require('../models');
const { User, Admin } = models;
const { connection: redis } = require('../config/redis');

// ============================================================
// ⚙️ SCALE & CACHE CONFIG
// ============================================================
const STATUS_CACHE_TTL_MS = 30 * 1000;       // 30s DB status cache per user/admin
const PRESENCE_THROTTLE_MS = 30 * 1000;      // Update Redis presence at most once per 30s
const PRESENCE_TTL_SEC = 120;                // Online marker TTL in Redis
const MAX_CACHE_ENTRIES = 10000;

const ADMIN_ROLES = new Set(['ADMIN', 'SUPER_ADMIN', 'SUPERADMIN']);
const SHORTS_ALLOWED_PREFIXES = [
  '/api/shorts/feed',
  '/api/shorts/seen',
  '/api/v1/shorts/feed',
  '/api/v1/shorts/seen'
];

const statusCache = new Map();
const presenceThrottle = new Map();

// ============================================================
// 🛡️ INTERNAL HELPERS
// ============================================================
const dbRetry =
  typeof models.withDbRetry === 'function'
    ? models.withDbRetry
    : async (fn, retries = 3, baseDelayMs = 200) => {
        let lastErr;
        for (let attempt = 1; attempt <= retries; attempt += 1) {
          try {
            return await fn();
          } catch (err) {
            lastErr = err;
            const msg = `${err?.code || ''} ${err?.message || ''}`;
            if (
              !/ECONNRESET|ETIMEDOUT|EPIPE|PROTOCOL_CONNECTION_LOST|Connection lost/i.test(msg) ||
              attempt === retries
            ) {
              throw err;
            }
            await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, attempt - 1)));
          }
        }
        throw lastErr;
      };

const normalizeRole = (role) => {
  const upper = String(role || '').trim().toUpperCase();
  if (upper === 'SUPERADMIN') return 'SUPER_ADMIN';
  return upper;
};

const isAdminRole = (role, isAdminFlag = false) =>
  Boolean(isAdminFlag) || ADMIN_ROLES.has(normalizeRole(role));

const parseEntityId = (rawId) => {
  if (rawId === undefined || rawId === null || rawId === '') return null;
  const parsed = parseInt(rawId, 10);
  return Number.isNaN(parsed) ? String(rawId) : parsed;
};

const pruneMap = (map, ttlMs) => {
  if (map.size <= MAX_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    const ts = typeof v === 'number' ? v : v?.at || 0;
    if (now - ts >= ttlMs) map.delete(k);
    if (map.size <= MAX_CACHE_ENTRIES * 0.75) break;
  }
  while (map.size > MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
};

const getUserAttributes = () => {
  const attrs = ['id', 'status', 'role'];
  if (User?.rawAttributes?.isApproved) attrs.push('isApproved');
  if (User?.rawAttributes?.isAdmin) attrs.push('isAdmin');
  return attrs;
};

const getAdminAttributes = () => {
  const attrs = ['id', 'status', 'role'];
  if (Admin?.rawAttributes?.isApproved) attrs.push('isApproved');
  return attrs;
};

const invalidateAuthCache = (entityId) => {
  if (entityId === undefined || entityId === null) {
    statusCache.clear();
    return;
  }
  const id = parseEntityId(entityId);
  statusCache.delete(`user:${id}`);
  statusCache.delete(`admin:${id}`);
};

const trackPresenceThrottled = (userId) => {
  if (!userId || !redis) return;
  if (redis.status && redis.status !== 'ready') return;

  const key = String(userId);
  const now = Date.now();
  const lastAt = presenceThrottle.get(key);
  if (lastAt && now - lastAt < PRESENCE_THROTTLE_MS) return;

  presenceThrottle.set(key, now);
  pruneMap(presenceThrottle, PRESENCE_THROTTLE_MS * 2);

  try {
    let pending = null;
    if (typeof redis.setex === 'function') {
      pending = redis.setex(`active_user:${key}`, PRESENCE_TTL_SEC, 'online');
    } else if (typeof redis.setEx === 'function') {
      pending = redis.setEx(`active_user:${key}`, PRESENCE_TTL_SEC, 'online');
    } else if (typeof redis.set === 'function') {
      pending = redis.set(`active_user:${key}`, 'online', 'EX', PRESENCE_TTL_SEC);
    }
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => {});
    }
  } catch {
    // Presence tracking is strictly best-effort
  }
};

const fetchCachedRecord = async (kind, entityId) => {
  const cacheKey = `${kind}:${entityId}`;
  const now = Date.now();
  const hit = statusCache.get(cacheKey);
  if (hit && now - hit.at < STATUS_CACHE_TTL_MS) {
    return hit.value;
  }

  let row = null;
  if (kind === 'admin') {
    if (!Admin) throw new Error('ADMIN_MODEL_MISSING');
    row = await dbRetry(
      () => Admin.findByPk(entityId, { attributes: getAdminAttributes(), raw: true }),
      2,
      200
    );
  } else {
    if (!User) throw new Error('USER_MODEL_MISSING');
    row = await dbRetry(
      () => User.findByPk(entityId, { attributes: getUserAttributes(), raw: true }),
      2,
      200
    );
  }

  statusCache.set(cacheKey, { at: now, value: row || null });
  pruneMap(statusCache, STATUS_CACHE_TTL_MS);
  return row || null;
};

const extractToken = (req) => {
  const authHeader = req.headers?.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match && match[1]) {
      const candidate = match[1].trim();
      if (candidate && candidate !== 'null' && candidate !== 'undefined') {
        return candidate;
      }
    }
  }

  if (req.cookies) {
    // Never treat opaque refresh tokens as JWT access tokens
    const cookieToken = req.cookies.token || req.cookies.accessToken;
    if (typeof cookieToken === 'string') {
      const candidate = cookieToken.trim();
      if (candidate && candidate !== 'null' && candidate !== 'undefined') {
        return candidate;
      }
    }
  }

  return null;
};

// ============================================================
// 1. NEURAL TOKEN VALIDATOR (JWT Check)
// ============================================================
const verifyTokenLogic = (req, res, next) => {
  const token = extractToken(req);

  if (!token) {
    return res.status(401).json({
      success: false,
      code: 'TOKEN_MISSING',
      message: '🚫 Access Denied: Authentication Token Missing.'
    });
  }

  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    logger.error('[AuthMiddleware] JWT_SECRET is not configured.');
    return res.status(500).json({
      success: false,
      message: 'Server authentication configuration error.'
    });
  }

  // Only genuine JWT errors return 401 so frontend interceptors refresh cleanly
  let decoded;
  try {
    decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
  } catch (error) {
    if (error.name === 'TokenExpiredError') {
      logger.debug({ traceId: req.id }, '[AuthMiddleware] Access token expired.');
      return res.status(401).json({
        success: false,
        code: 'TOKEN_EXPIRED',
        message: 'Access token expired.'
      });
    }
    logger.warn(
      { traceId: req.id, err: error.message, name: error.name },
      '[AuthMiddleware] Token verification failed.'
    );
    return res.status(401).json({
      success: false,
      code: 'TOKEN_INVALID',
      message: '🚫 Invalid token.'
    });
  }

  // Reject any temp Phase-2 token if accidentally sent as Bearer token
  if (decoded?.purpose === 'ADMIN_PHASE2_TEMP') {
    return res.status(401).json({
      success: false,
      code: 'TOKEN_INVALID',
      message: '🚫 Invalid token.'
    });
  }

  req.user = decoded;
  req.userId = parseEntityId(decoded.id || decoded.userId || decoded._id);

  // Best-effort throttled Redis presence (never blocks or fails requests)
  if (req.userId) {
    trackPresenceThrottled(req.userId);
  }

  logger.debug(
    { traceId: req.id, userId: req.userId, role: req.user?.role },
    '[AuthMiddleware] Token verified.'
  );

  // Keep next() outside try/catch so downstream errors are never misclassified as auth failures
  return next();
};

// ============================================================
// 2. ACTIVE STATUS ENFORCER (Cached Status Truth)
// ============================================================
const isActiveUser = async (req, res, next) => {
  try {
    const userId = parseEntityId(req.userId || req.user?.id);
    if (!userId) {
      logger.warn({ traceId: req.id }, '[AuthMiddleware] isActiveUser: Missing userId.');
      return res.status(401).json({
        success: false,
        message: '🚫 Identity Verification Failed.'
      });
    }

    // 1. Admin check (checks Admin table, falls back safely to User table for legacy User-Admins)
    if (isAdminRole(req.user?.role, req.user?.isAdmin)) {
      let admin = await fetchCachedRecord('admin', userId);
      if (!admin && User) {
        const userAdmin = await fetchCachedRecord('user', userId);
        if (userAdmin && isAdminRole(userAdmin.role, userAdmin.isAdmin)) {
          admin = userAdmin;
        }
      }

      if (!admin) {
        logger.warn({ traceId: req.id, userId }, '[AuthMiddleware] Admin not found.');
        return res.status(404).json({ success: false, message: '🚫 Admin Not Found.' });
      }

      if (admin.isApproved === false || admin.status !== 'active') {
        logger.warn(
          { traceId: req.id, userId, status: admin.status, isApproved: admin.isApproved },
          '[AuthMiddleware] Admin account pending approval or inactive.'
        );
        return res.status(403).json({
          success: false,
          message: '🚫 Admin Account Pending Approval or Inactive.'
        });
      }

      req.userStatus = admin.status;
      req.userRole = admin.role;
      return next();
    }

    // 2. Standard User check
    const user = await fetchCachedRecord('user', userId);
    if (!user) {
      logger.warn({ traceId: req.id, userId }, '[AuthMiddleware] User not found.');
      return res.status(404).json({ success: false, message: '🚫 User Not Found.' });
    }

    const userRole = normalizeRole(user.role);
    if (isAdminRole(userRole, user.isAdmin) || userRole === 'SUPPORT') {
      if (isAdminRole(userRole, user.isAdmin) && (user.isApproved === false || user.status !== 'active')) {
        logger.warn(
          { traceId: req.id, userId, status: user.status, isApproved: user.isApproved },
          '[AuthMiddleware] User-Admin account pending approval or inactive.'
        );
        return res.status(403).json({
          success: false,
          message: '🚫 Admin Account Pending Approval or Inactive.'
        });
      }
      req.userStatus = user.status;
      req.userRole = user.role;
      return next();
    }

    if (user.status === 'banned' || user.status === 'suspended') {
      logger.warn({ traceId: req.id, userId, status: user.status }, '[AuthMiddleware] User banned/suspended.');
      return res.status(403).json({
        success: false,
        message: '🚫 User is banned or suspended.'
      });
    }

    const fullPath = `${req.baseUrl || ''}${req.path || ''}`;
    const isShortsRoute = SHORTS_ALLOWED_PREFIXES.some((prefix) => fullPath.startsWith(prefix));

    if (isShortsRoute) {
      if (user.status === 'active' || user.status === 'premium' || user.status === 'pending') {
        req.userStatus = user.status;
        req.userRole = user.role;
        return next();
      }
      return res.status(403).json({
        success: false,
        message: '🚫 Access denied for this user status for shorts routes.'
      });
    }

    if (user.status === 'active' || user.status === 'premium') {
      req.userStatus = user.status;
      req.userRole = user.role;
      return next();
    }

    logger.warn(
      { traceId: req.id, userId, path: fullPath, status: user.status },
      '[AuthMiddleware] Subscription required.'
    );
    return res.status(403).json({
      success: false,
      message: '⛔ Subscription Required. Please complete payment.',
      code: 'SUBSCRIPTION_REQUIRED'
    });
  } catch (error) {
    if (error.message === 'ADMIN_MODEL_MISSING' || error.message === 'USER_MODEL_MISSING') {
      logger.error({ err: error.message }, '[AuthMiddleware] Critical DB model missing.');
      return res.status(500).json({ success: false, message: 'System Error: DB Model Missing.' });
    }
    logger.error({ traceId: req.id, err: error.message }, '[AuthMiddleware] isActiveUser internal error.');
    return res.status(500).json({ success: false, message: 'Internal Security Error.' });
  }
};

// ============================================================
// 3. ADMIN PRIVILEGE GUARD (Legacy)
// ============================================================
const isAdmin = (req, res, next) => {
  if (isAdminRole(req.userRole || req.user?.role, req.user?.isAdmin)) {
    return next();
  }
  return res.status(403).json({
    success: false,
    message: '🚫 Access Denied: Admins Only.'
  });
};

// ============================================================
// 4. RBAC ROLE RESTRICTOR (Modern)
// ============================================================
const restrictTo = (...roles) => {
  const allowedRoles = new Set(roles.map(normalizeRole));
  return (req, res, next) => {
    const userRole = normalizeRole(req.userRole || req.user?.role);
    const hasAccess =
      allowedRoles.has(userRole) ||
      (req.user?.isAdmin && allowedRoles.has('ADMIN'));

    if (!hasAccess) {
      logger.warn(
        { traceId: req.id, userId: req.userId, userRole, required: [...allowedRoles] },
        '[AuthMiddleware] Role restriction denied.'
      );
      return res.status(403).json({
        success: false,
        message: `🚫 Access Denied: Required roles: [${roles.join(', ')}]`
      });
    }
    return next();
  };
};

// ============================================================
// 5. PREMIUM USER GUARD (Cache-Backed Fresh Status Check)
// ============================================================
const isPremiumUser = async (req, res, next) => {
  try {
    // Allow active admins to access AI endpoints without blocking
    if (isAdminRole(req.userRole || req.user?.role, req.user?.isAdmin)) {
      return next();
    }

    const userId = parseEntityId(req.userId || req.user?.id);
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: '🚫 Identity Verification Failed.'
      });
    }

    let currentStatus = req.userStatus;
    if (!currentStatus && User) {
      const user = await fetchCachedRecord('user', userId);
      if (!user) {
        return res.status(404).json({ success: false, message: '🚫 User Not Found.' });
      }
      currentStatus = user.status;
      req.userStatus = user.status;
      req.userRole = user.role;
    }

    if (!currentStatus) {
      currentStatus = req.user?.status;
    }

    if (currentStatus === 'banned' || currentStatus === 'suspended') {
      return res.status(403).json({
        success: false,
        message: '🚫 User is banned or suspended.'
      });
    }

    if (currentStatus === 'premium') {
      return next();
    }

    logger.warn(
      { traceId: req.id, userId, status: currentStatus || 'N/A' },
      '[AuthMiddleware] Premium subscription required.'
    );
    return res.status(403).json({
      success: false,
      message: 'Chat AI requires an active premium subscription',
      code: 'SUBSCRIPTION_REQUIRED'
    });
  } catch (error) {
    logger.error({ traceId: req.id, err: error.message }, '[AuthMiddleware] isPremiumUser internal error.');
    return res.status(500).json({ success: false, message: 'Internal Security Error.' });
  }
};

module.exports = {
  verifyToken: verifyTokenLogic,
  isAuthenticated: verifyTokenLogic,
  isActiveUser,
  isAdmin,
  restrictTo,
  isPremiumUser,
  invalidateAuthCache
};