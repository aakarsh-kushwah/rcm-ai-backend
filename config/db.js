'use strict';

/**
 * @file src/config/db.js
 * @description Titan DB v2: isolated pools (critical vs reports), report concurrency gate,
 *              safe server-side statement timeout probe (MySQL/TiDB/MariaDB), single-flight cache.
 *
 * BACKWARD COMPATIBLE EXPORTS (unchanged name + behavior contract):
 *   sequelize, Sequelize, connectDB, withDbRetry, pingDB, getDbPoolStats, isTransientDbError
 *
 * NEW EXPORTS:
 *   reportsSequelize, runReport, selectReport, coalesce, invalidateCoalesce,
 *   isOverloadError, ReportOverloadError, getAllDbPoolStats, getReportGateStats,
 *   getReportsStatementTimeoutInfo, closeAllDb, closeReportsDB
 *
 * RULES FOR CALLERS:
 *   - Models, auth, /sync, /status, alerts-read, health  -> `sequelize` (critical pool)
 *   - overview / active-purchasers / assistant-query reads -> `runReport()` / `selectReport()`
 *   - reportsSequelize must stay READ-ONLY (on MariaDB max_statement_time applies to every
 *     statement of that session, not only SELECT).
 */

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

// Support both root .env and src/.env safely
const envCandidates = [
  path.resolve(__dirname, '../.env'),
  path.resolve(__dirname, '../../.env')
];
for (const envPath of envCandidates) {
  if (fs.existsSync(envPath)) {
    require('dotenv').config({ path: envPath });
    break;
  }
}

const { Sequelize } = require('sequelize');

const DB_HOST = process.env.DB_HOST || 'gateway01.ap-southeast-1.prod.aws.tidbcloud.com';
const DB_USER = process.env.DB_USER;
const DB_PASS = process.env.DB_PASSWORD || process.env.DB_PASS;
const DB_NAME = process.env.DB_NAME || 'test';
const DB_PORT = parseInt(process.env.DB_PORT, 10) || 4000;

const isProduction = process.env.NODE_ENV === 'production';

const parsePositiveInt = (rawVal, fallback) => {
  const n = Number(rawVal);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
};

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

// ============================================================
// 1. ERROR CLASSIFICATION
// ============================================================
const CONNECTION_ERROR_PATTERNS = [
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /EPIPE/i,
  /ECONNREFUSED/i,
  /PROTOCOL_CONNECTION_LOST/i,
  /PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR/i,
  /Connection lost/i,
  /read ECONNRESET/i,
  /write ECONNRESET/i,
  /SequelizeConnectionError/i,
  /SequelizeConnectionTimedOutError/i
];

const LOCK_ERROR_PATTERNS = [
  /ER_LOCK_DEADLOCK/i,
  /ER_LOCK_WAIT_TIMEOUT/i,
  /Deadlock found when trying to get lock/i,
  /Lock wait timeout exceeded/i
];

// Retrying these amplifies overload, so they are NOT retried at Sequelize level.
const OVERLOAD_ERROR_PATTERNS = [
  /can't has more than/i,
  /too many connections/i
];

// Same full list as before -> isTransientDbError / withDbRetry behave exactly as in v1.
const TRANSIENT_DB_ERROR_PATTERNS = [
  ...CONNECTION_ERROR_PATTERNS,
  ...LOCK_ERROR_PATTERNS,
  ...OVERLOAD_ERROR_PATTERNS
];

// Sequelize-level automatic retry (critical pool only).
const SEQUELIZE_RETRY_PATTERNS = [...CONNECTION_ERROR_PATTERNS, ...LOCK_ERROR_PATTERNS];

class ReportOverloadError extends Error {
  constructor(code, message, retryAfterSec) {
    super(message);
    this.name = 'ReportOverloadError';
    this.code = code;
    this.statusCode = 503;
    this.retryAfterSec = retryAfterSec;
    this.isOverload = true;
  }
}

const isOverloadError = (err) => Boolean(err && err.isOverload === true);

const isTransientDbError = (err) => {
  if (!err) return false;
  if (isOverloadError(err)) return false;
  const msg = `${err.name || ''} ${err.code || ''} ${err.message || ''} ${err?.parent?.code || ''} ${err?.parent?.message || ''} ${err?.original?.code || ''}`;
  return TRANSIENT_DB_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
};

// ============================================================
// 2. CONFIG
// ============================================================
const buildSslConfig = () => {
  if (String(process.env.DB_SSL || '').toLowerCase() === 'false') return false;
  const sslConfig = {
    require: true,
    rejectUnauthorized: process.env.DB_SSL_REJECT_UNAUTHORIZED === 'true',
    minVersion: 'TLSv1.2'
  };

  if (process.env.DB_SSL_CA) {
    const caPath = path.isAbsolute(process.env.DB_SSL_CA)
      ? process.env.DB_SSL_CA
      : path.resolve(process.cwd(), process.env.DB_SSL_CA);
    if (fs.existsSync(caPath)) {
      sslConfig.ca = fs.readFileSync(caPath, 'utf8');
    }
  }

  return sslConfig;
};

const SSL_CONFIG = buildSslConfig();

// ---- Critical pool (auth, /sync, /status, alerts, health-adjacent, all Sequelize models) ----
const poolMax = Math.max(
  1,
  parsePositiveInt(process.env.DB_POOL_MAX, isProduction ? 6 : 5)
);
const poolMin = Math.min(
  poolMax,
  parsePositiveInt(process.env.DB_POOL_MIN, isProduction ? 2 : 0)
);
const acquireTimeoutMs = Math.max(
  1000,
  parsePositiveInt(process.env.DB_ACQUIRE_TIMEOUT ?? process.env.DB_ACQUIRE, 5000)
);
const idleTimeoutMs = Math.max(
  1000,
  parsePositiveInt(process.env.DB_IDLE_TIMEOUT ?? process.env.DB_IDLE, 10000)
);
const evictTimeoutMs = Math.max(
  1000,
  parsePositiveInt(process.env.DB_EVICT_TIMEOUT ?? process.env.DB_EVICT, 5000)
);
const connectTimeoutMs = Math.max(
  2000,
  parsePositiveInt(process.env.DB_CONNECT_TIMEOUT, 8000)
);

// ---- Reports pool (heavy reads only) ----
const reportsPoolMax = Math.max(
  1,
  parsePositiveInt(process.env.DB_REPORT_POOL_MAX, isProduction ? 6 : 3)
);
const reportsAcquireMs = Math.max(
  500,
  parsePositiveInt(process.env.DB_REPORT_ACQUIRE_TIMEOUT, 2500)
);
const REPORT_STATEMENT_TIMEOUT_MS = parsePositiveInt(process.env.DB_REPORT_STATEMENT_TIMEOUT_MS, 3000);

// ---- Reports gate ----
const REPORT_CONCURRENCY = clamp(
  parsePositiveInt(process.env.DB_REPORT_CONCURRENCY, 3),
  1,
  reportsPoolMax
);
const REPORT_QUEUE_MAX = parsePositiveInt(process.env.DB_REPORT_QUEUE_MAX, 20);
const REPORT_QUEUE_WAIT_MS = Math.max(200, parsePositiveInt(process.env.DB_REPORT_QUEUE_WAIT_MS, 15000));
const REPORT_CALL_TIMEOUT_MS = parsePositiveInt(process.env.DB_REPORT_CALL_TIMEOUT_MS, 6000);
const REPORT_SLOT_MAX_MS = Math.max(2000, parsePositiveInt(process.env.DB_REPORT_SLOT_MAX_MS, 20000));
const REPORT_RETRY_AFTER_SEC = Math.max(1, parsePositiveInt(process.env.DB_REPORT_RETRY_AFTER_SEC, 2));

// ---- Health pool (reserved, lazy) ----
const HEALTH_ACQUIRE_MS = Math.max(500, parsePositiveInt(process.env.DB_HEALTH_ACQUIRE_TIMEOUT, 3000));

// ============================================================
// 3. SEQUELIZE FACTORY
// ============================================================
const buildSequelize = ({ pool, retryMax }) =>
  new Sequelize(DB_NAME, DB_USER, DB_PASS, {
    host: DB_HOST,
    port: DB_PORT,
    dialect: 'mysql',

    pool,

    dialectOptions: {
      ssl: SSL_CONFIG,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      connectTimeout: connectTimeoutMs
    },

    // max = total attempts. 1 => no automatic retry.
    retry: retryMax > 1
      ? { match: SEQUELIZE_RETRY_PATTERNS, max: retryMax }
      : { max: 1 },

    logging: false,
    benchmark: false,
    timezone: '+05:30',

    define: {
      charset: 'utf8mb4',
      collate: 'utf8mb4_unicode_ci',
      timestamps: true,
      underscored: false
    }
  });

// Default instance = CRITICAL pool (every model is bound to this one, so old code keeps working).
const sequelize = buildSequelize({
  pool: {
    max: poolMax,
    min: poolMin,
    acquire: acquireTimeoutMs,
    idle: idleTimeoutMs,
    evict: evictTimeoutMs
  },
  retryMax: 2
});

// Heavy-read pool. Never used by models, auth, /sync, /status.
const reportsSequelize = buildSequelize({
  pool: {
    max: reportsPoolMax,
    min: 0,
    acquire: reportsAcquireMs,
    idle: idleTimeoutMs,
    evict: evictTimeoutMs
  },
  retryMax: 1
});

let healthSequelize = null;
const getHealthSequelize = () => {
  if (!healthSequelize) {
    healthSequelize = buildSequelize({
      pool: { max: 1, min: 0, acquire: HEALTH_ACQUIRE_MS, idle: 30000, evict: 10000 },
      retryMax: 1
    });
  }
  return healthSequelize;
};

// ============================================================
// 4. SAFE SERVER-SIDE STATEMENT TIMEOUT (reports pool only)
//    - MySQL / TiDB : SET SESSION max_execution_time = <ms>
//    - MariaDB      : SET SESSION max_statement_time = <seconds>
//    Probed once per process; "Unknown system variable" => try next / disable silently.
//    Any other error (network etc.) is NOT cached and never breaks connection creation.
// ============================================================
const STATEMENT_TIMEOUT_CANDIDATES = [
  { name: 'max_execution_time', toValue: (ms) => ms },
  { name: 'max_statement_time', toValue: (ms) => ms / 1000 }
];

let statementTimeoutImpl; // undefined = not probed yet, null = unsupported, object = chosen

const rawQuery = (connection, sql) =>
  new Promise((resolve, reject) => {
    connection.query(sql, (err, result) => (err ? reject(err) : resolve(result)));
  });

const isUnknownVariableError = (err) =>
  Boolean(
    err &&
      (err.errno === 1193 ||
        err.code === 'ER_UNKNOWN_SYSTEM_VARIABLE' ||
        /Unknown system variable/i.test(String(err.message || '')))
  );

const applyStatementTimeout = async (connection) => {
  if (!REPORT_STATEMENT_TIMEOUT_MS || statementTimeoutImpl === null) return;
  const candidates = statementTimeoutImpl ? [statementTimeoutImpl] : STATEMENT_TIMEOUT_CANDIDATES;

  for (const cand of candidates) {
    try {
      await rawQuery(connection, `SET SESSION ${cand.name} = ${cand.toValue(REPORT_STATEMENT_TIMEOUT_MS)}`);
      if (!statementTimeoutImpl) {
        statementTimeoutImpl = cand;
        console.log(`[TITAN-DB] Reports statement timeout active via ${cand.name} (${REPORT_STATEMENT_TIMEOUT_MS}ms).`);
      }
      return;
    } catch (err) {
      if (isUnknownVariableError(err)) continue;
      return; // transient/network error: do not cache, do not throw
    }
  }

  if (statementTimeoutImpl === undefined) {
    statementTimeoutImpl = null;
    console.warn('[TITAN-DB] No server-side statement timeout variable supported; relying on gate + acquire timeouts.');
  }
};

reportsSequelize.addHook('afterConnect', async (connection) => {
  try {
    await applyStatementTimeout(connection);
  } catch (_) {
    /* never fail a connection because of the timeout probe */
  }
});

const getReportsStatementTimeoutInfo = () => ({
  enabled: REPORT_STATEMENT_TIMEOUT_MS > 0 && statementTimeoutImpl !== null,
  probed: statementTimeoutImpl !== undefined,
  variable: statementTimeoutImpl ? statementTimeoutImpl.name : null,
  ms: REPORT_STATEMENT_TIMEOUT_MS
});

// ============================================================
// 5. RETRY HELPERS
// ============================================================
const sleepWithJitter = (baseMs, attempt) => {
  const exp = baseMs * Math.pow(2, attempt - 1);
  const jitter = crypto.randomInt(0, 80);
  return new Promise((resolve) => setTimeout(resolve, Math.min(exp + jitter, 5000)));
};

/**
 * Reusable retry wrapper for heavy upserts, scraper batches, and critical auth/cron queries
 */
const withDbRetry = async (fn, retries = 3, baseDelayMs = 300) => {
  const maxRetries = Math.max(1, Math.floor(Number(retries) || 3));
  let lastErr;

  for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!isTransientDbError(err) || attempt === maxRetries) {
        throw err;
      }
      await sleepWithJitter(baseDelayMs, attempt);
    }
  }

  throw lastErr;
};

/**
 * Health ping on a RESERVED 1-connection pool, so a saturated critical/reports pool
 * can never produce a false "database down". One stale-socket retry is still allowed.
 */
const pingDB = async () =>
  withDbRetry(() => getHealthSequelize().query('SELECT 1 AS ok'), 2, 250);

// ============================================================
// 6. REPORTS CONCURRENCY GATE (instant 503 instead of 45s pool wait)
// ============================================================
const gate = {
  running: 0,
  queue: [],
  stats: {
    started: 0,
    completed: 0,
    failed: 0,
    timedOut: 0,
    rejectedFull: 0,
    rejectedWait: 0,
    leakedSlots: 0
  }
};

const drainGate = () => {
  while (gate.running < REPORT_CONCURRENCY && gate.queue.length > 0) {
    const item = gate.queue.shift();
    clearTimeout(item.timer);
    item.start();
  }
};

/**
 * Runs `fn(reportsSequelize)` under the reports gate.
 *  - max REPORT_CONCURRENCY running, REPORT_QUEUE_MAX waiting
 *  - queue full / waited too long -> ReportOverloadError (statusCode 503, retryAfterSec)
 *  - opts.timeoutMs: caller gets ReportOverloadError('REPORT_TIMEOUT') early, but the slot stays
 *    occupied until the underlying query really settles (so the gate reflects real DB load).
 *  - watchdog force-releases a slot that never settles after REPORT_SLOT_MAX_MS.
 */
const runReport = (fn, opts = {}) => {
  if (typeof fn !== 'function') {
    return Promise.reject(new TypeError('runReport(fn): fn must be a function'));
  }
  const timeoutMs = opts.timeoutMs === undefined ? REPORT_CALL_TIMEOUT_MS : Math.max(0, Number(opts.timeoutMs) || 0);

  return new Promise((resolve, reject) => {
    let settled = false;
    let callTimer = null;

    const settle = (settleFn, value) => {
      if (settled) return;
      settled = true;
      if (callTimer) clearTimeout(callTimer);
      settleFn(value);
    };

    const start = () => {
      gate.running += 1;
      gate.stats.started += 1;

      let released = false;
      const releaseSlot = () => {
        if (released) return;
        released = true;
        clearTimeout(watchdog);
        gate.running = Math.max(0, gate.running - 1);
        drainGate();
      };

      const watchdog = setTimeout(() => {
        if (!released) {
          gate.stats.leakedSlots += 1;
          console.warn(`[TITAN-DB] Report slot force-released after ${REPORT_SLOT_MAX_MS}ms (query never settled).`);
          releaseSlot();
        }
      }, REPORT_SLOT_MAX_MS);

      if (timeoutMs > 0) {
        callTimer = setTimeout(() => {
          gate.stats.timedOut += 1;
          settle(
            reject,
            new ReportOverloadError('REPORT_TIMEOUT', 'Report query timed out. Please retry shortly.', REPORT_RETRY_AFTER_SEC)
          );
        }, timeoutMs);
      }

      let work;
      try {
        work = Promise.resolve(fn(reportsSequelize));
      } catch (err) {
        work = Promise.reject(err);
      }

      work.then(
        (value) => {
          gate.stats.completed += 1;
          settle(resolve, value);
          releaseSlot();
        },
        (err) => {
          gate.stats.failed += 1;
          settle(reject, err);
          releaseSlot();
        }
      );
    };

    if (gate.running < REPORT_CONCURRENCY) {
      start();
      return;
    }

    if (gate.queue.length >= REPORT_QUEUE_MAX) {
      gate.stats.rejectedFull += 1;
      reject(new ReportOverloadError('REPORTS_OVERLOADED', 'Reports are busy. Please retry shortly.', REPORT_RETRY_AFTER_SEC));
      return;
    }

    const item = { start, timer: null };
    item.timer = setTimeout(() => {
      const idx = gate.queue.indexOf(item);
      if (idx >= 0) gate.queue.splice(idx, 1);
      gate.stats.rejectedWait += 1;
      reject(new ReportOverloadError('REPORTS_QUEUE_TIMEOUT', 'Reports are busy. Please retry shortly.', REPORT_RETRY_AFTER_SEC));
    }, REPORT_QUEUE_WAIT_MS);
    gate.queue.push(item);
  });
};

/**
 * Convenience: gated, read-only SELECT on the reports pool. Returns an array of plain rows.
 */
const selectReport = (sql, replacements = {}, opts = {}) =>
  runReport(
    (sq) => sq.query(sql, { replacements, type: Sequelize.QueryTypes.SELECT }),
    opts
  );

const getReportGateStats = () => ({
  running: gate.running,
  queued: gate.queue.length,
  maxConcurrent: REPORT_CONCURRENCY,
  maxQueue: REPORT_QUEUE_MAX,
  queueWaitMs: REPORT_QUEUE_WAIT_MS,
  callTimeoutMs: REPORT_CALL_TIMEOUT_MS,
  ...gate.stats
});

// ============================================================
// 7. SINGLE-FLIGHT + SHORT-TTL CACHE (memory, optionally shared via Redis)
// ============================================================
const COALESCE_MAX_ENTRIES = 500;
const coalesceCache = new Map(); // key -> { at, keepUntil, value }
const coalesceInflight = new Map(); // key -> { promise, forced }

let redisApi; // undefined = not loaded, null = unavailable
const getRedisApi = () => {
  if (redisApi !== undefined) return redisApi;
  try {
    // eslint-disable-next-line global-require
    const mod = require('./redis');
    redisApi = mod && typeof mod.getSmartCache === 'function' && typeof mod.setSmartCache === 'function' ? mod : null;
  } catch (_) {
    redisApi = null;
  }
  return redisApi;
};

const softTimeout = (promise, ms, fallback) =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });

const redisGetShared = async (key) => {
  const api = getRedisApi();
  if (!api) return null;
  const value = await softTimeout(
    Promise.resolve().then(() => api.getSmartCache(`co:v1:${key}`)),
    300,
    null
  );
  return value === undefined ? null : value;
};

const redisSetShared = (key, value, ttlSec) => {
  const api = getRedisApi();
  if (!api) return;
  Promise.resolve()
    .then(() => api.setSmartCache(`co:v1:${key}`, value, ttlSec))
    .catch(() => {});
};

const storeCoalesced = (key, value, ttlMs, staleMs) => {
  if (coalesceCache.size >= COALESCE_MAX_ENTRIES && !coalesceCache.has(key)) {
    const now = Date.now();
    for (const [k, entry] of coalesceCache) {
      if (entry.keepUntil <= now) coalesceCache.delete(k);
    }
    if (coalesceCache.size >= COALESCE_MAX_ENTRIES) {
      const oldestKey = coalesceCache.keys().next().value;
      if (oldestKey !== undefined) coalesceCache.delete(oldestKey);
    }
  }
  const at = Date.now();
  coalesceCache.set(key, { at, keepUntil: at + Math.max(ttlMs, staleMs || 0), value });
};

/**
 * coalesce(key, ttlMs, fn, opts?)
 *  - Concurrent callers with the same key share ONE in-flight fn() call (no duplicate SQL).
 *  - Result cached in memory for ttlMs (and in Redis when ttlMs >= 1000 and opts.shared !== false).
 *  - opts.force   : skip caches, run fresh (still joins an in-flight forced run).
 *  - opts.staleMs : if fn() fails, serve a previous value younger than staleMs instead of throwing.
 *  - Returned values are shared references: callers must NOT mutate them.
 *  - Redis copies expire by TTL only; keep ttlMs short (<= 30s) for data that changes on sync.
 */
const coalesce = (key, ttlMs, fn, opts = {}) => {
  const k = String(key);
  const ttl = Math.max(0, Number(ttlMs) || 0);
  const force = opts.force === true;
  const staleMs = Math.max(0, Number(opts.staleMs) || 0);
  const useShared = opts.shared !== false && ttl >= 1000;

  if (typeof fn !== 'function') {
    return Promise.reject(new TypeError('coalesce(key, ttlMs, fn): fn must be a function'));
  }

  if (!force && ttl > 0) {
    const hit = coalesceCache.get(k);
    if (hit && Date.now() - hit.at < ttl) return Promise.resolve(hit.value);
  }

  const existing = coalesceInflight.get(k);
  if (existing && (!force || existing.forced)) return existing.promise;

  const run = (async () => {
    if (!force && useShared) {
      const shared = await redisGetShared(k);
      if (shared !== null && shared !== undefined) {
        storeCoalesced(k, shared, ttl, staleMs);
        return shared;
      }
    }

    const value = await fn();

    if (ttl > 0 && value !== undefined) {
      storeCoalesced(k, value, ttl, staleMs);
      if (useShared && value !== null) redisSetShared(k, value, Math.ceil(ttl / 1000));
    }
    return value;
  })();

  const entry = { promise: null, forced: force };
  entry.promise = run
    .catch((err) => {
      if (staleMs > 0) {
        const stale = coalesceCache.get(k);
        if (stale && Date.now() - stale.at < staleMs) return stale.value;
      }
      throw err;
    })
    .finally(() => {
      if (coalesceInflight.get(k) === entry) coalesceInflight.delete(k);
    });

  coalesceInflight.set(k, entry);
  return entry.promise;
};

/**
 * Drops in-memory entries whose key starts with `prefix` (all entries when prefix is omitted).
 * Returns number of removed entries. Redis copies expire via their short TTL.
 */
const invalidateCoalesce = (prefix) => {
  if (prefix === undefined || prefix === null || prefix === '') {
    const n = coalesceCache.size;
    coalesceCache.clear();
    return n;
  }
  const p = String(prefix);
  let removed = 0;
  for (const k of [...coalesceCache.keys()]) {
    if (k.startsWith(p)) {
      coalesceCache.delete(k);
      removed += 1;
    }
  }
  return removed;
};

// ============================================================
// 8. POOL STATS
// ============================================================
const readPoolStats = (sq, maxVal, minVal) => {
  const pool = sq?.connectionManager?.pool;
  if (!pool) return null;
  return {
    size: Number(pool.size || 0),
    available: Number(pool.available || 0),
    using: Number(pool.using || 0),
    waiting: Number(pool.waiting || 0),
    max: maxVal,
    min: minVal
  };
};

// Backward compatible: same shape as v1 (critical pool).
const getDbPoolStats = () => readPoolStats(sequelize, poolMax, poolMin);

const getAllDbPoolStats = () => ({
  critical: readPoolStats(sequelize, poolMax, poolMin),
  reports: readPoolStats(reportsSequelize, reportsPoolMax, 0),
  health: healthSequelize ? readPoolStats(healthSequelize, 1, 0) : null,
  gate: getReportGateStats(),
  statementTimeout: getReportsStatementTimeoutInfo()
});

// ============================================================
// 9. LIFECYCLE
// ============================================================
// Guardian Function (critical pool is fatal on failure, exactly like v1)
const connectDB = async () => {
  try {
    await withDbRetry(() => sequelize.authenticate(), 3, 500);
    console.log('✅ [TITAN-DB] Connection Established Successfully.');
  } catch (err) {
    console.error('❌ [TITAN-DB] Connection Failed:', err.message);
    process.exit(1);
  }

  // Warm the reports pool (non-fatal; also triggers the statement-timeout probe).
  try {
    await reportsSequelize.authenticate();
  } catch (err) {
    console.warn('⚠️ [TITAN-DB] Reports pool warm-up failed (will retry lazily):', err.message);
  }
};

const closeReportsDB = async () => {
  try {
    await reportsSequelize.close();
  } catch (_) {
    /* ignore */
  }
  if (healthSequelize) {
    try {
      await healthSequelize.close();
    } catch (_) {
      /* ignore */
    }
    healthSequelize = null;
  }
};

const closeAllDb = async () => {
  await closeReportsDB();
  try {
    await sequelize.close();
  } catch (_) {
    /* ignore */
  }
};

module.exports = {
  // v1 exports (unchanged)
  sequelize,
  Sequelize,
  connectDB,
  withDbRetry,
  pingDB,
  getDbPoolStats,
  isTransientDbError,

  // v2 additions
  reportsSequelize,
  runReport,
  selectReport,
  coalesce,
  invalidateCoalesce,
  isOverloadError,
  ReportOverloadError,
  getAllDbPoolStats,
  getReportGateStats,
  getReportsStatementTimeoutInfo,
  closeReportsDB,
  closeAllDb
};