/**
 * @file src/config/db.js
 * @description Titan DB: Optimized for Render (512MB), Tablet (Termux), and TiDB Cloud (Zero ECONNRESET)
 */

const path = require('path');
const fs = require('fs');

// Support both root .env and src/.env safely
const envCandidates = [
    path.resolve(__dirname, '../.env'),
    path.resolve(__dirname, '../../.env'),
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
const DB_PASS = process.env.DB_PASSWORD;
const DB_NAME = process.env.DB_NAME || 'test';
const DB_PORT = parseInt(process.env.DB_PORT, 10) || 4000;

const isProduction = process.env.NODE_ENV === 'production';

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
];

const isTransientDbError = (err) => {
    if (!err) return false;
    const msg = `${err.name || ''} ${err.code || ''} ${err.message || ''} ${err?.parent?.code || ''} ${err?.original?.code || ''}`;
    return TRANSIENT_DB_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
};

const sequelize = new Sequelize(DB_NAME, DB_USER, DB_PASS, {
    host: DB_HOST,
    port: DB_PORT,
    dialect: 'mysql',

    pool: {
        // Low-RAM safe defaults for Render (512MB) & Tablet; override via DB_POOL_MAX on bigger VPS
        max: parseInt(process.env.DB_POOL_MAX, 10) || (isProduction ? 6 : 8),
        min: parseInt(process.env.DB_POOL_MIN, 10) || 0,
        acquire: parseInt(process.env.DB_POOL_ACQUIRE, 10) || 30000,
        idle: parseInt(process.env.DB_POOL_IDLE, 10) || 8000,
        evict: parseInt(process.env.DB_POOL_EVICT, 10) || 5000,
    },

    dialectOptions: {
        ssl: {
            require: true,
            rejectUnauthorized: false,
            minVersion: 'TLSv1.2',
        },
        enableKeepAlive: true,
        keepAliveInitialDelay: 10000,
        connectTimeout: 30000,
    },

    retry: {
        match: TRANSIENT_DB_ERROR_PATTERNS,
        max: 3,
    },

    logging: false,
    benchmark: false,
    timezone: '+05:30',

    define: {
        charset: 'utf8mb4',
        collate: 'utf8mb4_unicode_ci',
        timestamps: true,
        underscored: false,
    },
});

/**
 * Reusable retry wrapper for heavy upserts, scraper batches, and critical auth/cron queries
 */
const withDbRetry = async (fn, retries = 3, baseDelayMs = 300) => {
    let lastErr;
    for (let attempt = 1; attempt <= retries; attempt++) {
        try {
            return await fn();
        } catch (err) {
            lastErr = err;
            if (!isTransientDbError(err) || attempt === retries) {
                throw err;
            }
            const waitMs = baseDelayMs * Math.pow(2, attempt - 1);
            await new Promise((resolve) => setTimeout(resolve, waitMs));
        }
    }
    throw lastErr;
};

/**
 * Resilient health-check ping so a single stale socket does not trigger false DB-down alarms
 */
const pingDB = async () => {
    return withDbRetry(() => sequelize.query('SELECT 1 AS ok'), 2, 250);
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
    isTransientDbError,
};