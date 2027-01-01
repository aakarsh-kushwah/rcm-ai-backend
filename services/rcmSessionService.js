'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const axios = require('axios');
const { wrapper } = require('axios-cookiejar-support');
const { CookieJar } = require('tough-cookie');
const { connection: redisClient } = require('../config/redis');

const DEFAULT_BASE_URL = 'https://www.rcmworld.com';
const LOGIN_API_URL = 'https://ecomapi.rcmworld.com/api/generic/users/login-user';
const ECOM_BASE = 'https://ecomapi.rcmworld.com/api';
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const SESSION_TTL_SEC = 24 * 60 * 60; // 24 hours
const SESSION_TTL_MS = SESSION_TTL_SEC * 1000;
const MAX_CACHED_SESSIONS = 1000;
const DISK_STORE_PATH = path.join(process.cwd(), 'tmp', 'rcm-sessions.json');

const sessionCache = new Map();
const loginInflight = new Map();
let diskCache = null;
let diskWriteQueue = Promise.resolve();

class RcmAuthError extends Error {
  constructor(message = 'RCM authentication failed.') {
    super(message);
    this.name = 'RcmAuthError';
  }
}

class RcmUnavailableError extends Error {
  constructor(message = 'RCM is temporarily unavailable.') {
    super(message);
    this.name = 'RcmUnavailableError';
  }
}

class RcmParseError extends Error {
  constructor(message = 'Unable to parse the RCM response.') {
    super(message);
    this.name = 'RcmParseError';
  }
}

function redisKey(buyerId) {
  return `rcm:session:${String(buyerId).trim()}`;
}

function pruneSessionCache() {
  const now = Date.now();
  for (const [k, v] of sessionCache.entries()) {
    if (!v || !v.session || now - Number(v.savedAt || 0) >= SESSION_TTL_MS) {
      sessionCache.delete(k);
    }
  }
  while (sessionCache.size > MAX_CACHED_SESSIONS) {
    const oldestKey = sessionCache.keys().next().value;
    if (!oldestKey) break;
    sessionCache.delete(oldestKey);
  }
}

function readDiskSessions() {
  if (diskCache) {
    const now = Date.now();
    for (const [k, v] of Object.entries(diskCache)) {
      if (!v || !v.token || !v.savedAt || now - Number(v.savedAt) >= SESSION_TTL_MS) {
        delete diskCache[k];
      }
    }
    return diskCache;
  }

  try {
    if (!fs.existsSync(DISK_STORE_PATH)) {
      diskCache = {};
      return diskCache;
    }
    const raw = fs.readFileSync(DISK_STORE_PATH, 'utf8');
    const parsed = JSON.parse(raw || '{}');
    if (!parsed || typeof parsed !== 'object') {
      diskCache = {};
      return diskCache;
    }

    const now = Date.now();
    const clean = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v && v.token && v.savedAt && now - Number(v.savedAt) < SESSION_TTL_MS) {
        clean[k] = v;
      }
    }
    diskCache = clean;
    return diskCache;
  } catch {
    diskCache = {};
    return diskCache;
  }
}

function writeDiskSession(buyerId, entryOrNull) {
  const key = String(buyerId).trim();
  if (!key) return;
  const store = readDiskSessions();
  if (entryOrNull) {
    store[key] = entryOrNull;
  } else {
    delete store[key];
  }

  const snapshot = JSON.stringify({ ...store });
  const dir = path.dirname(DISK_STORE_PATH);
  diskWriteQueue = diskWriteQueue
    .then(async () => {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(DISK_STORE_PATH, snapshot, 'utf8');
    })
    .catch(() => {
      // ignore disk write issues in restricted envs
    });
}

function normalizeUrl(rawUrl, baseUrl) {
  if (!rawUrl) return baseUrl;
  if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
  return new URL(rawUrl, baseUrl).toString();
}

function cleanTokenValue(rawToken) {
  if (!rawToken) return '';
  let token = String(rawToken).trim();
  if (token.includes('%')) {
    try {
      token = decodeURIComponent(token);
    } catch {
      // ignore
    }
  }
  return token;
}

function extractTokenDeep(data) {
  if (!data) return { token: '', refreshToken: '', associateName: '' };

  let payload = data;
  if (typeof data === 'string') {
    try {
      payload = JSON.parse(data);
    } catch {
      payload = data;
    }
  }

  if (typeof payload === 'string') {
    const t = cleanTokenValue(payload);
    return { token: t, refreshToken: t, associateName: '' };
  }

  if (typeof payload?.data === 'string' && payload.data.length > 20) {
    const t = cleanTokenValue(payload.data);
    return {
      token: t,
      refreshToken: cleanTokenValue(payload.refreshToken) || t,
      associateName: payload.name || payload.userName || ''
    };
  }

  let foundToken = '';
  let foundRefreshToken = '';
  let foundName = '';

  function search(obj, depth = 0) {
    if (!obj || depth > 5 || foundToken) return;

    if (typeof obj === 'string') {
      if (obj.startsWith('U2FsdGVkX1') || (obj.startsWith('ey') && obj.includes('.'))) {
        foundToken = cleanTokenValue(obj);
      }
      return;
    }

    if (Array.isArray(obj)) {
      for (const item of obj) search(item, depth + 1);
      return;
    }

    if (typeof obj === 'object') {
      for (const k of Object.keys(obj)) {
        const lk = k.toLowerCase();
        const v = obj[k];

        if (typeof v === 'string' && v.length > 20) {
          if (lk.includes('token') || lk.includes('jwt') || lk.includes('auth')) {
            if (lk.includes('refresh')) {
              foundRefreshToken = cleanTokenValue(v);
            } else if (!foundToken) {
              foundToken = cleanTokenValue(v);
            }
          }
        }

        if (typeof v === 'string' && (lk.includes('name') || lk === 'user_name') && !foundName) {
          foundName = v;
        }
      }

      if (!foundToken) {
        for (const k of Object.keys(obj)) {
          if (typeof obj[k] === 'object' || typeof obj[k] === 'string') {
            search(obj[k], depth + 1);
          }
        }
      }
    }
  }

  search(payload);

  return {
    token: foundToken,
    refreshToken: foundRefreshToken || foundToken,
    associateName: foundName,
    raw: payload
  };
}

function buildSessionObject({ buyerId, token = '', refreshToken = '', baseUrl = DEFAULT_BASE_URL, userAgent = DEFAULT_UA }) {
  const safeBuyerId = String(buyerId).trim();
  const cleanBase = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const jar = new CookieJar();
  let currentToken = cleanTokenValue(token);
  let currentRefreshToken = cleanTokenValue(refreshToken) || currentToken;
  let sessionPassword = null;

  const client = wrapper(
    axios.create({
      baseURL: cleanBase,
      jar,
      withCredentials: true,
      timeout: 25000,
      headers: {
        Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9,hi;q=0.8',
        'User-Agent': userAgent || DEFAULT_UA,
        Origin: cleanBase,
        Referer: `${cleanBase}/`
      },
      maxRedirects: 5,
      validateStatus: () => true
    })
  );

  const applyTokenHeadersAndCookies = async (tok) => {
    const cleaned = cleanTokenValue(tok);
    if (!cleaned) return;
    currentToken = cleaned;
    client.defaults.headers.common['Authorization'] = `Bearer ${cleaned}`;

    const menuPerms = '["my_account","personal_info","your_purchase_volume","your_group","identity_card","monthly_statement"]';
    const encodedToken = encodeURIComponent(cleaned);

    await jar.setCookie(`ecomToken=${encodedToken}; Domain=.rcmworld.com; Path=/`, cleanBase).catch(() => null);
    await jar.setCookie(`ecomToken=${encodedToken}; Domain=www.rcmworld.com; Path=/`, cleanBase).catch(() => null);
    await jar.setCookie(`ecomRefreshToken=${encodedToken}; Domain=.rcmworld.com; Path=/`, cleanBase).catch(() => null);
    await jar.setCookie(`user_code=${safeBuyerId}; Domain=.rcmworld.com; Path=/`, cleanBase).catch(() => null);
    await jar.setCookie(`menu_permission=${encodeURIComponent(menuPerms)}; Domain=.rcmworld.com; Path=/`, cleanBase).catch(() => null);
  };

  if (currentToken) {
    client.defaults.headers.common['Authorization'] = `Bearer ${currentToken}`;
  }

  const syncCookiesToAxios = async () => {
    try {
      const cookieHeaderStr = await jar.getCookieString(cleanBase);
      if (cookieHeaderStr) {
        client.defaults.headers.common['Cookie'] = cookieHeaderStr;
      }
    } catch (err) {
      console.warn('[COOKIE SYNC WARN]:', err.message);
    }
  };

  const isAuthenticated = async () => {
    try {
      const month = new Date().getMonth() + 1;
      const year = new Date().getFullYear();
      const testUrl = `${ECOM_BASE}/user/business-info/your-purchase-volume/profile?distno=${safeBuyerId}&month=${month}&year=${year}`;

      await syncCookiesToAxios();
      const res = await client.get(testUrl, {
        headers: {
          Origin: cleanBase,
          Referer: `${cleanBase}/`
        },
        timeout: 6000
      });

      if (res.status === 401 || res.status === 403) return false;
      return Boolean(res.status === 200 && res.data && res.data.success !== false);
    } catch {
      return false;
    }
  };

  const setPassword = (pw) => {
    sessionPassword = pw ? String(pw).trim() : null;
  };

  const runLoginOnce = async () => {
    if (!sessionPassword) {
      throw new RcmAuthError('Password is required to authenticate with RCM.');
    }

    const apiPayload = {
      user_code: safeBuyerId,
      user_password: sessionPassword,
      versioncode: '186',
      appversion: 'ANDROID-2.5.57',
      user_type: 'user_id'
    };

    let apiRes = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        apiRes = await client.post(LOGIN_API_URL, apiPayload, {
          headers: {
            'Content-Type': 'application/json',
            Origin: cleanBase,
            Referer: `${cleanBase}/`,
            'User-Agent': userAgent || DEFAULT_UA
          },
          timeout: 15000
        });
        break;
      } catch (err) {
        const isTransient = /ETIMEDOUT|ECONNRESET|EAI_AGAIN|ENETUNREACH|timeout/i.test(err.message || '');
        if (attempt === 2 || !isTransient) {
          throw new RcmUnavailableError('RCM login gateway timed out or is temporarily unreachable.');
        }
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    let { token, refreshToken: extractedRefresh, raw } = extractTokenDeep(apiRes?.data);

    if (!token) {
      try {
        const jarCookies = await jar.getCookies(cleanBase);
        for (const c of jarCookies) {
          if (/token|jwt/i.test(c.key) && c.value && c.value.length > 20) {
            token = cleanTokenValue(c.value);
            break;
          }
        }
      } catch {
        // ignore
      }
    }

    if (token) {
      currentRefreshToken = cleanTokenValue(extractedRefresh) || token;
      await applyTokenHeadersAndCookies(token);
    }

    await syncCookiesToAxios();

    const isGatewaySuccess =
      apiRes?.status === 200 &&
      (apiRes.data?.login === true ||
        apiRes.data?.success === true ||
        /logged in successful/i.test(apiRes.data?.message || ''));

    if (isGatewaySuccess) {
      return true;
    }

    if (raw && (raw.login === false || raw.success === false)) {
      throw new RcmAuthError(raw.message || 'Invalid RCM Buyer ID or Password.');
    }

    if (await isAuthenticated()) {
      return true;
    }

    throw new RcmAuthError('Invalid RCM Buyer ID or Password.');
  };

  const login = async () => {
    const existing = loginInflight.get(safeBuyerId);
    if (existing) return existing;

    const promise = runLoginOnce().finally(() => {
      if (loginInflight.get(safeBuyerId) === promise) {
        loginInflight.delete(safeBuyerId);
      }
    });
    loginInflight.set(safeBuyerId, promise);
    return promise;
  };

  const get = async (url, config = {}) => {
    await syncCookiesToAxios();
    return client.get(normalizeUrl(url, cleanBase), { timeout: 15000, ...config });
  };

  const post = async (url, data, config = {}) => {
    await syncCookiesToAxios();
    return client.post(normalizeUrl(url, cleanBase), data, { timeout: 15000, ...config });
  };

  const close = () => {
    jar.removeAllCookiesSync();
    delete client.defaults.headers.common['Authorization'];
    delete client.defaults.headers.common['Cookie'];
    sessionPassword = null;
    clearSession(safeBuyerId);
  };

  const toSerializable = () => ({
    buyerId: safeBuyerId,
    token: currentToken,
    refreshToken: currentRefreshToken,
    baseUrl: cleanBase,
    savedAt: Date.now()
  });

  const sessionInstance = {
    login,
    setPassword,
    get,
    post,
    close,
    isAuthenticated,
    toSerializable,
    jar,
    client,
    buyerId: safeBuyerId,
    safeBuyerId,
    get token() {
      return currentToken;
    },
    saveSession: async () => saveSession(safeBuyerId, sessionInstance)
  };

  return sessionInstance;
}


// ===========================================================================
// TiDB Shared Encrypted Sessions (Enables Multi-Device Split + PV Watcher)
// ===========================================================================
const nodeCrypto = require('crypto');
const activityTouchCache = new Map();
let sharedSessionTableReady = null;

function getSessionSequelize() {
  try {
    const models = require('../models');
    return models && models.sequelize ? models.sequelize : null;
  } catch {
    return null;
  }
}

function getSessionEncKey() {
  const secret = process.env.SESSION_ENC_SECRET || process.env.LIFELINES_TOKEN_SECRET || process.env.JWT_SECRET || 'rcm-titan-shared-session-key';
  return nodeCrypto.createHash('sha256').update(String(secret)).digest();
}

function encryptSessionJson(obj) {
  const iv = nodeCrypto.randomBytes(12);
  const cipher = nodeCrypto.createCipheriv('aes-256-gcm', getSessionEncKey(), iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, enc]).toString('base64');
}

function decryptSessionJson(b64) {
  if (!b64 || typeof b64 !== 'string') return null;
  try {
    const buf = Buffer.from(b64, 'base64');
    if (buf.length <= 28) return null;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const data = buf.subarray(28);
    const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', getSessionEncKey(), iv);
    decipher.setAuthTag(tag);
    const dec = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    return JSON.parse(dec);
  } catch {
    return null;
  }
}

async function ensureSessionTable() {
  if (sharedSessionTableReady) return sharedSessionTableReady;
  const seq = getSessionSequelize();
  if (!seq) return false;
  sharedSessionTableReady = seq.query(`
    CREATE TABLE IF NOT EXISTS rcm_shared_sessions (
      buyer_id        BIGINT NOT NULL PRIMARY KEY,
      payload_enc     TEXT NOT NULL,
      last_active_at  DATETIME(3) NOT NULL,
      last_checked_at DATETIME(3) NULL,
      next_check_at   DATETIME(3) NULL,
      last_macro_pv   DECIMAL(14,2) NOT NULL DEFAULT 0,
      needs_relogin   TINYINT NOT NULL DEFAULT 0,
      saved_at        DATETIME(3) NOT NULL,
      expires_at      DATETIME(3) NOT NULL,
      KEY idx_watcher_due (needs_relogin, expires_at, next_check_at),
      KEY idx_last_active (last_active_at)
    )
  `).then(() => true).catch(() => { sharedSessionTableReady = null; return false; });
  return sharedSessionTableReady;
}

async function saveDbSession(buyerId, serialized) {
  const numId = Number(buyerId);
  if (!Number.isFinite(numId) || numId <= 0 || !serialized || !serialized.token) return;
  const ok = await ensureSessionTable();
  if (!ok) return;
  const seq = getSessionSequelize();
  const now = new Date();
  const ttlMs = typeof SESSION_TTL_MS === 'number' ? SESSION_TTL_MS : 12 * 60 * 60 * 1000;
  const expiresAt = new Date(now.getTime() + ttlMs);
  const nextCheckAt = new Date(now.getTime() + 2 * 60 * 1000);
  const enc = encryptSessionJson(serialized);
  await seq.query(
    `INSERT INTO rcm_shared_sessions (buyer_id, payload_enc, last_active_at, next_check_at, needs_relogin, saved_at, expires_at)
     VALUES (:buyerId, :enc, :now, :nextCheckAt, 0, :now, :expiresAt)
     ON DUPLICATE KEY UPDATE
       payload_enc = VALUES(payload_enc),
       last_active_at = VALUES(last_active_at),
       next_check_at = LEAST(COALESCE(next_check_at, VALUES(next_check_at)), VALUES(next_check_at)),
       needs_relogin = 0,
       saved_at = VALUES(saved_at),
       expires_at = VALUES(expires_at)`,
    { replacements: { buyerId: numId, enc, now, nextCheckAt, expiresAt } }
  ).catch(() => {});
}

async function readDbSession(buyerId) {
  const numId = Number(buyerId);
  if (!Number.isFinite(numId) || numId <= 0) return null;
  const ok = await ensureSessionTable();
  if (!ok) return null;
  const seq = getSessionSequelize();
  const [rows] = await seq.query(
    `SELECT payload_enc, saved_at FROM rcm_shared_sessions
      WHERE buyer_id = :buyerId AND needs_relogin = 0 AND expires_at > :now LIMIT 1`,
    { replacements: { buyerId: numId, now: new Date() } }
  ).catch(() => [[]]);
  if (!rows || !rows[0]) return null;
  const parsed = decryptSessionJson(rows[0].payload_enc);
  if (!parsed || !parsed.token) return null;
  return { ...parsed, savedAt: new Date(rows[0].saved_at).getTime() || Date.now() };
}

function touchSessionActivity(buyerId) {
  const numId = Number(buyerId);
  if (!Number.isFinite(numId) || numId <= 0) return;
  const nowMs = Date.now();
  const prev = activityTouchCache.get(numId) || 0;
  if (nowMs - prev < 5 * 60 * 1000) return;
  activityTouchCache.set(numId, nowMs);
  if (activityTouchCache.size > 3000) activityTouchCache.clear();
  ensureSessionTable().then((ok) => {
    if (!ok) return;
    const seq = getSessionSequelize();
    seq.query(
      'UPDATE rcm_shared_sessions SET last_active_at = :now WHERE buyer_id = :buyerId',
      { replacements: { now: new Date(nowMs), buyerId: numId } }
    ).catch(() => {});
  }).catch(() => {});
}

async function bumpSessionCheckNow(buyerId) {
  const numId = Number(buyerId);
  if (!Number.isFinite(numId) || numId <= 0) return false;
  const ok = await ensureSessionTable();
  if (!ok) return false;
  const seq = getSessionSequelize();
  await seq.query(
    'UPDATE rcm_shared_sessions SET next_check_at = :now, last_active_at = :now WHERE buyer_id = :buyerId AND needs_relogin IN (0, 1)',
    { replacements: { now: new Date(), buyerId: numId } }
  ).catch(() => {});
  return true;
}

async function getDueWatcherSessions(limit = 5) {
  const ok = await ensureSessionTable();
  if (!ok) return [];
  const seq = getSessionSequelize();
  const now = new Date();
  const safeLim = Math.max(1, Math.min(20, Number(limit) || 5));

  try {
    const [rows] = await seq.query(
      `SELECT buyer_id, last_active_at, last_checked_at, last_macro_pv, needs_relogin, expires_at
         FROM (
           SELECT s.buyer_id,
                  s.last_active_at,
                  s.last_checked_at,
                  s.last_macro_pv,
                  s.needs_relogin,
                  s.expires_at,
                  COALESCE(s.next_check_at, s.saved_at) AS sort_at
             FROM rcm_shared_sessions s
            WHERE (s.next_check_at IS NULL OR s.next_check_at <= :now)
              AND (
                (s.needs_relogin = 0 AND s.expires_at > :now)
                OR (
                  s.needs_relogin IN (0, 1)
                  AND EXISTS (
                    SELECT 1 FROM rcm_lifeline_credentials c
                     WHERE CAST(c.buyer_id AS UNSIGNED) = s.buyer_id
                       AND c.password_enc IS NOT NULL
                       AND c.password_enc <> ''
                  )
                )
              )
           UNION ALL
           SELECT CAST(c.buyer_id AS UNSIGNED) AS buyer_id,
                  COALESCE(MAX(c.last_used_at), MAX(c.updated_at), :now) AS last_active_at,
                  NULL AS last_checked_at,
                  0 AS last_macro_pv,
                  1 AS needs_relogin,
                  NULL AS expires_at,
                  TIMESTAMP('1970-01-02 00:00:00') AS sort_at
             FROM rcm_lifeline_credentials c
            WHERE c.password_enc IS NOT NULL
              AND c.password_enc <> ''
              AND CAST(c.buyer_id AS UNSIGNED) > 0
              AND NOT EXISTS (
                SELECT 1 FROM rcm_shared_sessions s2
                 WHERE s2.buyer_id = CAST(c.buyer_id AS UNSIGNED)
              )
            GROUP BY CAST(c.buyer_id AS UNSIGNED)
         ) due
        ORDER BY (
          CASE
            WHEN EXISTS (
              SELECT 1 FROM NotificationTokens nt
               WHERE nt.activeBuyerId = CAST(due.buyer_id AS CHAR)
                 AND nt.status = 'ACTIVE'
                 AND nt.lifelineVerifiedAt IS NOT NULL
            ) THEN 2
            WHEN EXISTS (
              SELECT 1 FROM rcm_lifeline_credentials lc
               WHERE lc.buyer_id = CAST(due.buyer_id AS CHAR)
                 AND lc.last_used_at >= DATE_SUB(:now, INTERVAL 3 DAY)
            ) THEN 1
            ELSE 0
          END
        ) DESC, due.sort_at ASC
        LIMIT ${safeLim}`,
      { replacements: { now } }
    );
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    console.warn('[WATCHER QUEUE FALLBACK]:', err.message);
    const dormantCutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const [rows] = await seq.query(
      `SELECT buyer_id, last_active_at, last_checked_at, last_macro_pv, needs_relogin, expires_at
         FROM rcm_shared_sessions
        WHERE needs_relogin = 0
          AND expires_at > :now
          AND last_active_at >= :dormantCutoff
          AND (next_check_at IS NULL OR next_check_at <= :now)
        ORDER BY COALESCE(next_check_at, saved_at) ASC
        LIMIT ${safeLim}`,
      { replacements: { now, dormantCutoff } }
    ).catch(() => [[]]);
    return Array.isArray(rows) ? rows : [];
  }
}

async function updateWatcherSessionMeta(buyerId, { nextCheckAt, lastMacroPv, needsRelogin, ensureRow } = {}) {
  const numId = Number(buyerId);
  if (!Number.isFinite(numId) || numId <= 0) return;
  const ok = await ensureSessionTable();
  if (!ok) return;
  const seq = getSessionSequelize();
  const now = new Date();
  const sets = ['last_checked_at = :now'];
  const replacements = { buyerId: numId, now };
  if (nextCheckAt) {
    sets.push('next_check_at = :nextCheckAt');
    replacements.nextCheckAt = nextCheckAt;
  }
  if (typeof lastMacroPv === 'number' && Number.isFinite(lastMacroPv)) {
    sets.push('last_macro_pv = :lastMacroPv');
    replacements.lastMacroPv = lastMacroPv;
  }
  let numericRelogin = null;
  if (typeof needsRelogin === 'boolean') {
    numericRelogin = needsRelogin ? 1 : 0;
  } else if (typeof needsRelogin === 'number' && (needsRelogin === 0 || needsRelogin === 1 || needsRelogin === 2)) {
    numericRelogin = needsRelogin;
  }
  if (numericRelogin !== null) {
    sets.push('needs_relogin = :needsRelogin');
    replacements.needsRelogin = numericRelogin;
  }
  await seq.query(
    `UPDATE rcm_shared_sessions SET ${sets.join(', ')} WHERE buyer_id = :buyerId`,
    { replacements }
  ).catch(() => {});

  if (ensureRow && numericRelogin !== null) {
    await seq.query(
      `INSERT IGNORE INTO rcm_shared_sessions
         (buyer_id, payload_enc, last_active_at, next_check_at, needs_relogin, saved_at, expires_at)
       VALUES (:buyerId, '', :now, :insNextCheck, :insNeedsRelogin, :now, :now)`,
      {
        replacements: {
          buyerId: numId,
          now,
          insNextCheck: nextCheckAt || new Date(now.getTime() + 24 * 60 * 60 * 1000),
          insNeedsRelogin: numericRelogin
        }
      }
    ).catch(() => {});
  }
}

async function saveSession(buyerIdOrSession, maybeSession) {
  try {
    let bId = '';
    let sess = null;

    if (maybeSession) {
      bId = String(buyerIdOrSession).trim();
      sess = maybeSession;
    } else if (buyerIdOrSession && typeof buyerIdOrSession === 'object') {
      sess = buyerIdOrSession;
      bId = String(sess.buyerId || sess.safeBuyerId || '').trim();
    }

    if (!bId || !sess) return false;

    const now = Date.now();
    sessionCache.set(bId, {
      session: sess,
      savedAt: now
    });
    pruneSessionCache();

    const serialized = typeof sess.toSerializable === 'function'
      ? sess.toSerializable()
      : { buyerId: bId, token: sess.token || '', savedAt: now };

    if (serialized.token) {
      writeDiskSession(bId, { ...serialized, savedAt: now });
      await saveDbSession(bId, { ...serialized, savedAt: now }).catch(() => {});
    }

    if (redisClient && typeof redisClient.set === 'function' && redisClient.status === 'ready') {
      await redisClient.set(redisKey(bId), JSON.stringify(serialized), 'EX', SESSION_TTL_SEC).catch(() => null);
    }

    return true;
  } catch (err) {
    console.warn('[SESSION SAVE WARN]:', err.message);
    return false;
  }
}

async function getSession(buyerId, opts = {}) {
  const bId = String(buyerId || '').trim();
  if (!bId) return null;

  pruneSessionCache();
  const cached = sessionCache.get(bId);
  if (cached && cached.session) {
    if (Date.now() - Number(cached.savedAt || 0) < SESSION_TTL_MS) {
      if (!opts || !opts.fromWatcher) touchSessionActivity(bId);
      return cached.session;
    }
    sessionCache.delete(bId);
  }

  try {
    if (redisClient && typeof redisClient.get === 'function' && redisClient.status === 'ready') {
      const raw = await redisClient.get(redisKey(bId));
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.token) {
          const rebuilt = buildSessionObject({
            buyerId: bId,
            token: parsed.token,
            refreshToken: parsed.refreshToken,
            baseUrl: parsed.baseUrl
          });
          sessionCache.set(bId, { session: rebuilt, savedAt: Date.now() });
          pruneSessionCache();
          return rebuilt;
        }
      }
    }
  } catch (err) {
    console.warn('[SESSION REDIS READ WARN]:', err.message);
  }

  const diskStore = readDiskSessions();
  const diskEntry = diskStore[bId];
  if (diskEntry && diskEntry.token) {
    const rebuilt = buildSessionObject({
      buyerId: bId,
      token: diskEntry.token,
      refreshToken: diskEntry.refreshToken,
      baseUrl: diskEntry.baseUrl
    });
    sessionCache.set(bId, { session: rebuilt, savedAt: Number(diskEntry.savedAt) || Date.now() });
    pruneSessionCache();
    return rebuilt;
  }

  try {
    const dbEntry = await readDbSession(bId);
    if (dbEntry && dbEntry.token) {
      const rebuilt = buildSessionObject({
        buyerId: bId,
        token: dbEntry.token,
        refreshToken: dbEntry.refreshToken,
        baseUrl: dbEntry.baseUrl
      });
      sessionCache.set(bId, { session: rebuilt, savedAt: Number(dbEntry.savedAt) || Date.now() });
      pruneSessionCache();
      if (!opts || !opts.fromWatcher) touchSessionActivity(bId);
      return rebuilt;
    }
  } catch (err) {
    console.warn('[SESSION DB READ WARN]:', err.message);
  }

  return null;
}

async function clearSession(buyerId, opts = {}) {
  const bId = String(buyerId || '').trim();
  if (bId) {
    sessionCache.delete(bId);
    writeDiskSession(bId, null);
    if (!opts || !opts.skipMeta) {
      const reloginCode = (opts && typeof opts.needsRelogin === 'number') ? opts.needsRelogin : true;
      await updateWatcherSessionMeta(bId, { needsRelogin: reloginCode }).catch(() => {});
    }
    try {
      if (redisClient && typeof redisClient.del === 'function' && redisClient.status === 'ready') {
        await redisClient.del(redisKey(bId)).catch(() => null);
      }
    } catch {
      // ignore
    }
  } else {
    sessionCache.clear();
  }
}

function createRcmSession({ buyerId, password, options = {} } = {}) {
  if (!buyerId) throw new RcmAuthError('A buyer ID is required.');
  if (!password) throw new RcmAuthError('A password is required.');

  const sess = buildSessionObject({
    buyerId,
    baseUrl: options.baseUrl,
    userAgent: options.userAgent
  });
  sess.setPassword(password);
  return sess;
}

module.exports = {
  createRcmSession,
  saveSession,
  getSession,
  clearSession,
  ensureSessionTable,
  touchSessionActivity,
  bumpSessionCheckNow,
  getDueWatcherSessions,
  updateWatcherSessionMeta,
  RcmAuthError,
  RcmUnavailableError,
  RcmParseError
};