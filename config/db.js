'use strict';

/**
 * @file src/config/db.js
 * @description Titan DB: Optimized for Render, Tablet/Termux, OCI, and TiDB Cloud (50M+ scale safe)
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

const TRANSIENT_DB_ERROR_PATTERNS = [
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
  /SequelizeConnectionTimedOutError/i,
  /ER_LOCK_DEADLOCK/i,
  /ER_LOCK_WAIT_TIMEOUT/i,
  /Deadlock found when trying to get lock/i,
  /Lock wait timeout exceeded/i,
  /can't has more than/i,
  /too many connections/i
];

const isTransientDbError = (err) => {
  if (!err) return false;
  const msg = `${err.name || ''} ${err.code || ''} ${err.message || ''} ${err?.parent?.code || ''} ${err?.parent?.message || ''} ${err?.original?.code || ''}`;
  return TRANSIENT_DB_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
};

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

const poolMax = Math.max(
  1,
  parsePositiveInt(process.env.DB_POOL_MAX, isProduction ? 12 : 8)
);
const poolMin = Math.min(
  poolMax,
  parsePositiveInt(process.env.DB_POOL_MIN, isProduction ? 2 : 0)
);
const acquireTimeoutMs = Math.max(
  5000,
  parsePositiveInt(process.env.DB_ACQUIRE_TIMEOUT ?? process.env.DB_ACQUIRE, 60000)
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
  5000,
  parsePositiveInt(process.env.DB_CONNECT_TIMEOUT, 30000)
);

const sequelize = new Sequelize(DB_NAME, DB_USER, DB_PASS, {
  host: DB_HOST,
  port: DB_PORT,
  dialect: 'mysql',

  pool: {
    max: poolMax,
    min: poolMin,
    acquire: acquireTimeoutMs,
    idle: idleTimeoutMs,
    evict: evictTimeoutMs
  },

  dialectOptions: {
    ssl: buildSslConfig(),
    enableKeepAlive: true,
    keepAliveInitialDelay: 10000,
    connectTimeout: connectTimeoutMs
  },

  retry: {
    match: TRANSIENT_DB_ERROR_PATTERNS,
    max: 3
  },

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
 * Resilient health-check ping so a single stale socket does not trigger false DB-down alarms
 */
const pingDB = async () => withDbRetry(() => sequelize.query('SELECT 1 AS ok'), 2, 250);

const getDbPoolStats = () => {
  const pool = sequelize?.connectionManager?.pool;
  if (!pool) return null;
  return {
    size: Number(pool.size || 0),
    available: Number(pool.available || 0),
    using: Number(pool.using || 0),
    waiting: Number(pool.waiting || 0),
    max: poolMax,
    min: poolMin
  };
};

// Guardian Function
const connectDB = async () => {
  try {
    await withDbRetry(() => sequelize.authenticate(), 3, 500);
    console.log('✅ [TITAN-DB] Connection Established Successfully.');
  } catch (err) {
    console.error('❌ [TITAN-DB] Connection Failed:', err.message);
    process.exit(1);
  }
};

module.exports = {
  sequelize,
  Sequelize,
  connectDB,
  withDbRetry,
  pingDB,
  getDbPoolStats,
  isTransientDbError
};