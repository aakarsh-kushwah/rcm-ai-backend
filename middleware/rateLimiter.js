'use strict';

/**
 * @file middleware/rateLimiter.js
 * @description Resilient Redis-backed rate limiters (lazy Redis attach + bounded memory fallback)
 *              and real client IP helper for Cloudflare/Vercel/Render/OCI deployments.
 */

const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const { logger } = require('../utils/logger');
const { connection: redisClient } = require('../config/redis');

const RATE_LIMIT_WINDOW_MS = Math.max(1000, Number(process.env.RATE_LIMIT_WINDOW_MS) || 60 * 1000);
const RATE_LIMIT_MAX = Math.max(10, Number(process.env.RATE_LIMIT_MAX) || 300);
const REDIS_OP_TIMEOUT_MS = Math.max(300, Number(process.env.RATE_LIMIT_REDIS_TIMEOUT_MS) || 2500);
const RATE_LIMIT_USE_REDIS = process.env.RATE_LIMIT_USE_REDIS !== 'false';
const MAX_MEM_KEYS = 25000;
const WARN_THROTTLE_MS = 60 * 1000;

// Keep enabled only when public traffic enters via Vercel/Cloudflare proxy layers.
const TRUST_VERCEL_IP = process.env.TRUST_VERCEL_IP !== 'false';
const TRUST_CF_IP = process.env.TRUST_CF_IP !== 'false';

let lastRedisWarnAt = 0;
function warnRedisThrottled(errMsg, context) {
  const now = Date.now();
  if (now - lastRedisWarnAt < WARN_THROTTLE_MS) return;
  lastRedisWarnAt = now;
  logger.warn({ err: errMsg, context }, 'RateLimiter Redis fallback active; using bounded local store');
}

function normalizeIp(raw) {
  if (!raw || typeof raw !== 'string') return '';
  let ip = raw.split(',')[0].trim();
  if (!ip) return '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  // Basic sanity guard against spoofed garbage strings
  if (ip.length > 64 || !/^[0-9a-fA-F:.]+$/.test(ip)) return '';
  return ip;
}

const getClientIp = (req) => {
  if (!req) return 'unknown';

  if (TRUST_CF_IP) {
    const cfIp = normalizeIp(req.headers?.['cf-connecting-ip']);
    if (cfIp) return cfIp;
  }

  if (TRUST_VERCEL_IP) {
    const vercelIp = normalizeIp(req.headers?.['x-vercel-forwarded-for']);
    if (vercelIp) return vercelIp;
  }

  const expressIp = normalizeIp(req.ip || req.socket?.remoteAddress || '');
  return expressIp || 'unknown';
};

function withOpTimeout(promise, ms) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('REDIS_RATE_LIMIT_TIMEOUT')), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------------------
// Resilient Hybrid Store: Lazily attaches to Redis once ready, with bounded
// in-memory fallback when Redis is starting, disconnected, or slow.
// ---------------------------------------------------------------------------
class ResilientRateLimitStore {
  constructor(prefix) {
    this.prefix = prefix;
    this.windowMs = RATE_LIMIT_WINDOW_MS;
    this.redisStore = null;
    this.redisPackageMissing = false;
    this.memHits = new Map();
    this.cleanupTimer = null;
  }

  init(options) {
    if (options && Number.isFinite(options.windowMs) && options.windowMs > 0) {
      this.windowMs = options.windowMs;
    }

    if (!this.cleanupTimer) {
      const intervalMs = Math.max(30 * 1000, Math.min(this.windowMs, 5 * 60 * 1000));
      this.cleanupTimer = setInterval(() => this.pruneMemory(), intervalMs);
      if (typeof this.cleanupTimer.unref === 'function') this.cleanupTimer.unref();
    }
  }

  pruneMemory(now = Date.now()) {
    for (const [k, rec] of this.memHits.entries()) {
      if (!rec || rec.resetTime <= now) this.memHits.delete(k);
    }
    while (this.memHits.size > MAX_MEM_KEYS) {
      const oldest = this.memHits.keys().next().value;
      if (!oldest) break;
      this.memHits.delete(oldest);
    }
  }

  getActiveRedisStore() {
    if (!RATE_LIMIT_USE_REDIS || this.redisPackageMissing) return null;
    if (!redisClient || redisClient.status !== 'ready') return null;

    if (!this.redisStore) {
      try {
        const { RedisStore } = require('rate-limit-redis');
        const sendCommand =
          typeof redisClient.call === 'function'
            ? (...args) => redisClient.call(...args) // ioredis
            : (...args) => redisClient.sendCommand(args); // node-redis

        const store = new RedisStore({ sendCommand, prefix: this.prefix });
        if (typeof store.init === 'function') {
          store.init({ windowMs: this.windowMs });
        }
        this.redisStore = store;
      } catch (err) {
        this.redisPackageMissing = true;
        warnRedisThrottled(err.message, 'init');
        return null;
      }
    }

    return this.redisStore;
  }

  memIncrement(key) {
    const now = Date.now();
    if (this.memHits.size >= MAX_MEM_KEYS) this.pruneMemory(now);

    let rec = this.memHits.get(key);
    if (!rec || rec.resetTime <= now) {
      rec = { totalHits: 1, resetTime: now + this.windowMs };
      this.memHits.set(key, rec);
    } else {
      rec.totalHits += 1;
    }

    return {
      totalHits: rec.totalHits,
      resetTime: new Date(rec.resetTime)
    };
  }

  async increment(key) {
    const store = this.getActiveRedisStore();
    if (store) {
      try {
        return await withOpTimeout(store.increment(key), REDIS_OP_TIMEOUT_MS);
      } catch (err) {
        warnRedisThrottled(err.message, 'increment');
      }
    }
    return this.memIncrement(key);
  }

  async decrement(key) {
    const store = this.getActiveRedisStore();
    if (store && typeof store.decrement === 'function') {
      try {
        await withOpTimeout(store.decrement(key), REDIS_OP_TIMEOUT_MS);
        return;
      } catch (err) {
        warnRedisThrottled(err.message, 'decrement');
      }
    }
    const rec = this.memHits.get(key);
    if (rec && rec.totalHits > 0) rec.totalHits -= 1;
  }

  async resetKey(key) {
    this.memHits.delete(key);
    const store = this.getActiveRedisStore();
    if (store && typeof store.resetKey === 'function') {
      try {
        await withOpTimeout(store.resetKey(key), REDIS_OP_TIMEOUT_MS);
      } catch (err) {
        warnRedisThrottled(err.message, 'resetKey');
      }
    }
  }

  shutdown() {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.memHits.clear();
  }
}

/** Default key: client IP (safe with IPv6 subnetting when supported). */
const ipBasedKey = (req) => {
  const ip = getClientIp(req);
  if (typeof ipKeyGenerator === 'function' && ip !== 'unknown') {
    try {
      return ipKeyGenerator(ip);
    } catch {
      return ip;
    }
  }
  return ip;
};

/** Per-user key (req.user.id). Falls back to IP for guests. Use AFTER auth middleware. */
const userKeyGenerator = (req) =>
  req.user && req.user.id ? `user:${req.user.id}` : ipBasedKey(req);

/** Per-Lifeline-root key (prevents CGNAT/seminar shared-IP false 429s). Use AFTER Lifelines auth. */
const lifelinesKeyGenerator = (req) => {
  if (req.lifelinesRoot) return `lifeline:${req.lifelinesRoot}`;
  if (req.user && req.user.id) return `user:${req.user.id}`;
  return ipBasedKey(req);
};

/** Factory so individual routes (upload, login, sync, broadcast) get isolated limits. */
const createLimiter = ({
  windowMs = RATE_LIMIT_WINDOW_MS,
  limit = RATE_LIMIT_MAX,
  prefix = 'rl:custom:',
  message,
  keyGenerator = ipBasedKey,
  skip = null
} = {}) => {
  const store = new ResilientRateLimitStore(prefix);

  return rateLimit({
    windowMs,
    limit,
    store,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    passOnStoreError: true,
    validate: {
      xForwardedForHeader: false,
      trustProxy: false
    },
    keyGenerator,
    skip: (req, res) => {
      if (req.method === 'OPTIONS') return true;
      return typeof skip === 'function' ? Boolean(skip(req, res)) : false;
    },
    handler: (req, res) => {
      const retryAfterSec = Math.max(1, Math.ceil(windowMs / 1000));
      return res.status(429).json({
        success: false,
        code: 'RATE_LIMIT_EXCEEDED',
        retryAfter: retryAfterSec,
        message: message || 'Too many requests, please try again later.'
      });
    }
  });
};

const globalLimiter = createLimiter({
  prefix: 'rl:global:',
  windowMs: RATE_LIMIT_WINDOW_MS,
  limit: RATE_LIMIT_MAX
});

module.exports = {
  globalLimiter,
  createLimiter,
  userKeyGenerator,
  lifelinesKeyGenerator,
  getClientIp
};