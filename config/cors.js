'use strict';

/**
 * @file config/cors.js
 * @description Single source of truth for allowed origins and CORS options.
 */

const IS_PROD = process.env.NODE_ENV === 'production';

const envOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);

const allowedOrigins = [
  'http://localhost:3000',
  'http://localhost:3001',
  'http://localhost:3002',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:3001',
  'http://127.0.0.1:3002',
  'http://127.0.0.1:5173',
  ...envOrigins,
  process.env.FRONTEND_URL,
  process.env.ADMIN_URL,
  process.env.CLIENT_URL
]
  .filter(Boolean)
  .map((origin) => String(origin).trim().replace(/\/+$/, ''));

const uniqueAllowedOrigins = [...new Set(allowedOrigins)];

// Local network testing (phone on the same Wi-Fi) is allowed only outside production.
const LAN_ORIGIN_REGEX = /^http:\/\/192\.168\.\d+\.\d+(:\d+)?$/;

const isOriginAllowed = (origin) =>
  !origin || // same-origin, server-to-server, curl, mobile apps
  uniqueAllowedOrigins.includes(origin) ||
  (!IS_PROD && LAN_ORIGIN_REGEX.test(origin));

const corsOptions = {
  origin: (origin, callback) => {
    if (isOriginAllowed(origin)) return callback(null, true);

    const err = new Error(`CORS violation: origin not allowed (${origin})`);
    err.status = 403;
    return callback(err);
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'x-lifelines-token',
    'X-Requested-With',
    'Accept',
    'Origin',
    'X-Trace-Id',
    'Cache-Control',
    'Pragma'
  ],
  maxAge: 86400
};

module.exports = {
  allowedOrigins: uniqueAllowedOrigins,
  corsOptions,
  isOriginAllowed
};