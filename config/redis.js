'use strict';

/**
 * @file config/redis.js
 * @description Titan Centralized Redis Core (High-Scale Safe Offline/Cloud Fallback with Bounded In-Memory Store)
 */

require('dotenv').config();
const IORedis = require('ioredis');

const MAX_MEM_KEYS = Math.max(1000, Number(process.env.REDIS_FALLBACK_MAX_KEYS) || 20000);
const DEFAULT_TTL_SEC = Math.max(10, Number(process.env.REDIS_TTL) || 3600);

let actualRedisUrl = '';
const cloudRedisUrl =
  process.env.REDIS_URL || process.env.REDIS_CLOUD_URL || process.env.REDIS_PUBLIC_URL;

if (cloudRedisUrl && typeof cloudRedisUrl === 'string' && cloudRedisUrl.trim() !== '') {
  actualRedisUrl = cloudRedisUrl.trim();
  const maskedUrl = actualRedisUrl.replace(/:([^:]*)@/, ':*****@');
  console.log(`✅ [TITAN-REDIS] Cloud URL Detected: ${maskedUrl}`);
} else if (process.env.NODE_ENV !== 'production') {
  actualRedisUrl = 'redis://127.0.0.1:6379';
  console.log(`⚠️ [TITAN-REDIS] Using Localhost (Dev Mode): ${actualRedisUrl}`);
} else {
  actualRedisUrl = '';
  console.log('ℹ️ [TITAN-REDIS] No REDIS_URL set in production. Running in In-Memory Fallback mode.');
}

// Bounded in-memory fallback store with TTL tracking
const memStore = new Map();
const memExpiry = new Map();

function pruneMemory(now = Date.now()) {
  for (const [k, exp] of memExpiry.entries()) {
    if (exp && now > exp) {
      memStore.delete(k);
      memExpiry.delete(k);
    }
  }
  for (const k of memStore.keys()) {
    if (!memExpiry.has(k)) memStore.delete(k);
  }
  while (memStore.size > MAX_MEM_KEYS) {
    const oldestKey = memStore.keys().next().value;
    if (oldestKey === undefined) break;
    memStore.delete(oldestKey);
    memExpiry.delete(oldestKey);
  }
}

function setMemoryEntry(key, value, ttlSec = 0) {
  if (memStore.size >= MAX_MEM_KEYS && !memStore.has(key)) {
    pruneMemory();
  }
  memStore.delete(key);
  memStore.set(key, value);
  if (ttlSec && Number(ttlSec) > 0) {
    memExpiry.set(key, Date.now() + Number(ttlSec) * 1000);
  } else {
    memExpiry.delete(key);
  }
}

function getMemoryEntry(key) {
  const exp = memExpiry.get(key);
  if (exp && Date.now() > exp) {
    memStore.delete(key);
    memExpiry.delete(key);
    return null;
  }
  return memStore.has(key) ? memStore.get(key) : null;
}

const pruneTimer = setInterval(() => pruneMemory(), 60 * 1000);
if (typeof pruneTimer.unref === 'function') pruneTimer.unref();

let redisClient = null;
let redisConnectionErrorLogged = false;

function isOffline() {
  if (!redisClient) return true;
  return redisClient.status !== 'ready' && redisClient.status !== 'connecting';
}

if (actualRedisUrl) {
  redisClient = new IORedis(actualRedisUrl, {
    enableOfflineQueue: true,
    maxRetriesPerRequest: 2,
    lazyConnect: true,
    tls: actualRedisUrl.startsWith('rediss://') ? { rejectUnauthorized: false } : undefined,
    retryStrategy(times) {
      if (times > 3 && !redisConnectionErrorLogged) {
        console.warn(
          '⚠️ [TITAN-REDIS] Initial reconnect attempts reached. Continuing in in-memory fallback with slow background retry.'
        );
        redisConnectionErrorLogged = true;
      }
      if (times <= 3) return Math.min(times * 250, 1000);
      return 10000;
    }
  });

  redisClient.connect().catch((e) => {
    if (!redisConnectionErrorLogged) {
      console.warn(
        '⚠️ [TITAN-REDIS] Initial Redis connection skipped/failed (in-memory fallback active):',
        e.message
      );
      redisConnectionErrorLogged = true;
    }
  });

  redisClient.on('error', (err) => {
    if (!redisConnectionErrorLogged) {
      console.warn('⚠️ [TITAN-REDIS] Connection warning (in-memory fallback active):', err.message);
      redisConnectionErrorLogged = true;
    }
  });

  redisClient.on('ready', () => {
    console.log('🔌 [TITAN-REDIS] Connected and ready.');
    redisConnectionErrorLogged = false;
  });
}

function wildcardPatternToRegex(pattern) {
  const raw = String(pattern || '*');
  const escaped = raw.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

// Local pipeline/multi fallback when Redis is offline
class InMemoryPipeline {
  constructor() {
    this.ops = [];
  }

  get(key) {
    this.ops.push(() => [null, getMemoryEntry(key)]);
    return this;
  }

  set(key, value, mode, ttl) {
    this.ops.push(() => {
      const ttlSec = mode === 'EX' && ttl ? ttl : typeof mode === 'number' ? mode : 0;
      setMemoryEntry(key, String(value), ttlSec);
      return [null, 'OK'];
    });
    return this;
  }

  del(...keys) {
    this.ops.push(() => {
      let count = 0;
      for (const k of keys.flat()) {
        if (memStore.delete(k)) count += 1;
        memExpiry.delete(k);
      }
      return [null, count];
    });
    return this;
  }

  incr(key) {
    this.ops.push(() => {
      const current = parseInt(getMemoryEntry(key) || '0', 10);
      const next = (Number.isFinite(current) ? current : 0) + 1;
      const existingExp = memExpiry.get(key);
      const remSec = existingExp ? Math.max(1, Math.ceil((existingExp - Date.now()) / 1000)) : 0;
      setMemoryEntry(key, String(next), remSec);
      return [null, next];
    });
    return this;
  }

  expire(key, seconds) {
    this.ops.push(() => {
      if (getMemoryEntry(key) !== null) {
        memExpiry.set(key, Date.now() + Number(seconds) * 1000);
        return [null, 1];
      }
      return [null, 0];
    });
    return this;
  }

  zadd() {
    this.ops.push(() => [null, 1]);
    return this;
  }

  zrem() {
    this.ops.push(() => [null, 0]);
    return this;
  }

  zscore() {
    this.ops.push(() => [null, null]);
    return this;
  }

  zrange() {
    this.ops.push(() => [null, []]);
    return this;
  }

  hset() {
    this.ops.push(() => [null, 1]);
    return this;
  }

  hget() {
    this.ops.push(() => [null, null]);
    return this;
  }

  async exec() {
    return this.ops.map((fn) => {
      try {
        return fn();
      } catch (err) {
        return [err, null];
      }
    });
  }
}

const fallbackTarget = redisClient || {};

const connection = new Proxy(fallbackTarget, {
  get(target, prop, receiver) {
    if (isOffline()) {
      if (prop === 'status') return 'offline';
      if (prop === 'pipeline' || prop === 'multi') {
        return () => new InMemoryPipeline();
      }
      if (prop === 'get') {
        return async (key) => getMemoryEntry(key);
      }
      if (prop === 'set') {
        return async (key, value, mode, ttl) => {
          const ttlSec = mode === 'EX' && ttl ? ttl : typeof mode === 'number' ? mode : 0;
          setMemoryEntry(key, String(value), ttlSec);
          return 'OK';
        };
      }
      if (prop === 'setex') {
        return async (key, seconds, value) => {
          setMemoryEntry(key, String(value), seconds);
          return 'OK';
        };
      }
      if (prop === 'del') {
        return async (...keys) => {
          let count = 0;
          for (const k of keys.flat()) {
            if (memStore.delete(k)) count += 1;
            memExpiry.delete(k);
          }
          return count;
        };
      }
      if (prop === 'incr') {
        return async (key) => {
          const current = parseInt(getMemoryEntry(key) || '0', 10);
          const next = (Number.isFinite(current) ? current : 0) + 1;
          const existingExp = memExpiry.get(key);
          const remSec = existingExp ? Math.max(1, Math.ceil((existingExp - Date.now()) / 1000)) : 0;
          setMemoryEntry(key, String(next), remSec);
          return next;
        };
      }
      if (prop === 'expire') {
        return async (key, seconds) => {
          if (getMemoryEntry(key) !== null) {
            memExpiry.set(key, Date.now() + Number(seconds) * 1000);
            return 1;
          }
          return 0;
        };
      }
      if (prop === 'keys') {
        return async (pattern) => {
          pruneMemory();
          const regex = wildcardPatternToRegex(pattern);
          const results = [];
          for (const k of memStore.keys()) {
            if (regex.test(k)) results.push(k);
          }
          return results;
        };
      }
      if (prop === 'call' || prop === 'sendCommand') {
        return async () => null;
      }

      const orig = Reflect.get(target, prop, receiver);
      if (typeof orig === 'function') {
        return async (...args) => {
          try {
            return await orig.apply(target, args);
          } catch (_) {
            return null;
          }
        };
      }
      return orig;
    }

    return Reflect.get(target, prop, receiver);
  }
});

const getSmartCache = async (key) => {
  try {
    if (isOffline()) {
      const raw = getMemoryEntry(key);
      return raw ? JSON.parse(raw) : null;
    }
    const data = await redisClient.get(key);
    return data ? JSON.parse(data) : null;
  } catch (_) {
    return null;
  }
};

const setSmartCache = async (key, value, ttl = DEFAULT_TTL_SEC) => {
  try {
    const jsonVal = JSON.stringify(value);
    if (typeof jsonVal !== 'string') return;
    if (isOffline()) {
      setMemoryEntry(key, jsonVal, ttl);
      return;
    }
    await redisClient.set(key, jsonVal, 'EX', Math.max(1, Math.floor(Number(ttl) || DEFAULT_TTL_SEC)));
  } catch (_) {}
};

const delSmartCache = async (key) => {
  try {
    if (isOffline()) {
      memStore.delete(key);
      memExpiry.delete(key);
      return;
    }
    await redisClient.del(key);
  } catch (_) {}
};

const closeRedis = async () => {
  clearInterval(pruneTimer);
  if (redisClient && typeof redisClient.quit === 'function') {
    try {
      await redisClient.quit();
    } catch (_) {
      redisClient.disconnect();
    }
  }
};

module.exports = {
  connection,
  getSmartCache,
  setSmartCache,
  delSmartCache,
  closeRedis
};