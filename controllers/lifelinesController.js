'use strict';
const sanitizeMonthKeyParam = (v) => {
  if (!v || typeof v === 'object') return '';
  const s = String(v).trim();
  if (!s || s === '[object Object]' || s === 'undefined' || s === 'null') return '';
  const m = s.replace(/\D/g, '').slice(0, 6);
  return /^\d{6}$/.test(m) ? m : '';
};
﻿'use strict';

const crypto = require('crypto');
const axios = require('axios');
const { Op } = require('sequelize');
const {
  RcmIdentity,
  RcmMonthlyTurnoverHistory,
  MemberMonthlySnapshot,
  LifelineBuildRequest,
  sequelize
} = require('../models');
const { parseQuery } = require('../utils/queryParser');
const {
  createRcmSession,
  saveSession,
  getSession,
  clearSession
} = require('../services/rcmSessionService');
const rcmGroupScraper = require('../services/rcmGroupScraper');
const { searchLifelineMembers } = require('../utils/treeSearchHelper');
const { emitProgress } = require('../services/socketService');
const { issueToken, revokeToken, allowAttempt, clearAttempts } = require('../services/lifelinesAuth');
const activeView = require('../services/rcmActiveView');
const { runMonthEndClosingJob, syncSingleRootSnapshot } = require('../services/closingCronService');

const ECOM_BASE = 'https://ecomapi.rcmworld.com/api';
const SENDER_EMAIL = process.env.LIFELINE_SENDER_EMAIL || 'teamdekho777@gmail.com';

if (!process.env.LIFELINE_CRED_KEY && !process.env.CREDENTIAL_ENCRYPTION_KEY && !process.env.JWT_SECRET) {
  console.warn('[LIFELINES SECURITY NOTICE]: No credential encryption key configured; set LIFELINE_CRED_KEY in the environment.');
}

// ---------------------------------------------------------------------------
// Name sanitization (prevents status labels like "KYC NOT OK" from hiding real names)
// ---------------------------------------------------------------------------
const INVALID_NAME_RE = /^(?:kyc\s*(?:not\s*ok|pending|rejected|ok|incomplete|unverified)|not\s*ok|terminated|blocked|inactive|active|unknown|n\/?a|null|undefined|-+|associate\s*buyer)$/i;

function isValidDisplayName(value) {
  if (value === undefined || value === null) return false;
  const s = String(value).trim();
  if (!s) return false;
  return !INVALID_NAME_RE.test(s);
}

function pickValidName(...candidates) {
  for (const c of candidates) {
    if (isValidDisplayName(c)) return String(c).trim();
  }
  return '';
}

const healedIdentityIds = new Set();
function scheduleIdentityNameHeal(buyerId, validName) {
  const idNum = Number(buyerId);
  if (!idNum || !isValidDisplayName(validName) || !RcmIdentity || !RcmIdentity.rawAttributes?.name) return;
  if (healedIdentityIds.has(idNum)) return;
  healedIdentityIds.add(idNum);
  if (healedIdentityIds.size > 2000) healedIdentityIds.clear();

  setImmediate(() => {
    RcmIdentity.update({ name: String(validName).trim() }, { where: { buyer_id: idNum } })
      .then(() => dropIdentityCache(idNum))
      .catch(() => {});
  });
}

// ---------------------------------------------------------------------------
// AES-256-GCM Credential Encryption + Mailer Helper (Self-contained & safe)
// ---------------------------------------------------------------------------
function getCryptoKey() {
  const secret =
    process.env.LIFELINE_CRED_KEY ||
    process.env.CREDENTIAL_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    'teamdekho-lifeline-default-key-change-in-env';
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptSecret(plainText) {
  if (!plainText) return null;
  const key = getCryptoKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

async function sendLifelineReadyEmail(toEmail, { buyerId, associateName }) {
  if (!toEmail) return { sent: false, reason: 'missing_email' };
  const smtpUser = process.env.SMTP_USER || process.env.MAIL_USER || process.env.GMAIL_USER;
  const smtpPass = process.env.SMTP_PASS || process.env.MAIL_PASS || process.env.GMAIL_APP_PASSWORD;

  if (!smtpUser || !smtpPass) {
    console.warn(`[MAILER NOTICE] SMTP credentials not configured; queued notification for ${toEmail} (Buyer ID: ${buyerId})`);
    return { sent: false, reason: 'smtp_not_configured' };
  }

  try {
    const nodemailer = require('nodemailer');
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: smtpUser, pass: smtpPass }
    });

    const displayName = associateName || `Associate #${buyerId}`;
    await transporter.sendMail({
      from: `"TeamDekho Lifelines" <${SENDER_EMAIL}>`,
      to: toEmail,
      subject: `Your TeamDekho Lifeline Tree is Ready (${buyerId})`,
      html: `
        <div style="font-family:Arial,sans-serif;line-height:1.6;color:#111;">
          <h2>Lifeline Tree Ready</h2>
          <p>Namaste <strong>${displayName}</strong> (ID: <strong>${buyerId}</strong>),</p>
          <p>Aapka Lifeline network tree aur data TeamDekho par <strong>READY</strong> ho gaya hai.</p>
          <p>Ab aap login karke apna current month live data, legs summary, new joinings, aur past closed months ki history dekh sakte hain.</p>
          <p style="font-size:12px;color:#666;">TeamDekho Support • ${SENDER_EMAIL}</p>
        </div>
      `
    });
    return { sent: true };
  } catch (err) {
    console.warn('[MAILER WARN]:', err.message);
    return { sent: false, reason: err.message };
  }
}

// ---------------------------------------------------------------------------
// Resilient Scraper & Session Adapters
// ---------------------------------------------------------------------------
async function persistSessionSafely(buyerId, session) {
  try {
    if (typeof saveSession === 'function') return await saveSession(buyerId, session);
    if (typeof rcmGroupScraper.saveSession === 'function') return await rcmGroupScraper.saveSession(buyerId, session);
    if (session && typeof session.saveSession === 'function') return await session.saveSession();
  } catch (err) {
    console.warn('[SESSION PERSIST NOTICE]:', err.message);
  }
  return null;
}

async function retrieveSessionSafely(buyerId) {
  try {
    if (typeof getSession === 'function') return await getSession(buyerId);
    if (typeof rcmGroupScraper.getSession === 'function') return await rcmGroupScraper.getSession(buyerId);
  } catch (err) {
    console.warn('[SESSION READ NOTICE]:', err.message);
  }
  return null;
}

function removeSessionSafely(buyerId) {
  try {
    if (typeof clearSession === 'function') return clearSession(buyerId);
    if (typeof rcmGroupScraper.clearSession === 'function') return rcmGroupScraper.clearSession(buyerId);
  } catch (err) {
    console.warn('[SESSION CLEAR NOTICE]:', err.message);
  }
  return null;
}

async function fetchMacroSafe(session, buyerId) {
  if (typeof rcmGroupScraper.fetchMacroPvAndProfile === 'function') {
    return await rcmGroupScraper.fetchMacroPvAndProfile(session, buyerId);
  }
  if (typeof rcmGroupScraper.syncOverviewFast === 'function') {
    const overview = await rcmGroupScraper.syncOverviewFast({
      session,
      buyerId,
      month: new Date().getMonth() + 1,
      year: new Date().getFullYear()
    });
    return {
      identity: {
        name: overview.associateName,
        curr_pin: overview.currPin,
        highest_pin: overview.maxPin,
        buyer_id: buyerId,
        photo_url: overview.photoUrl,
        kyc_status: overview.kycStatus,
        join_date: overview.joinDate,
        proposer_id: overview.proposerId,
        proposer_name: overview.proposerName,
        sponsor_id: overview.sponsorId,
        sponsor_name: overview.sponsorName
      },
      total_pv: overview.totalPv,
      self_pv: overview.selfPv,
      legs: overview.directLegs,
      ...overview
    };
  }
  if (typeof rcmGroupScraper.scrapeGroupData === 'function') {
    const res = await rcmGroupScraper.scrapeGroupData(session, buyerId);
    return {
      identity: {
        name: res.associateName,
        highest_pin: res.pinLevel,
        buyer_id: buyerId,
        photo_url: res.photoUrl
      },
      total_pv: res.totalPv,
      self_pv: res.selfPv,
      legs: res.members,
      ...res
    };
  }
  return { identity: { buyer_id: buyerId }, total_pv: 0, self_pv: 0 };
}

const activeBackgroundCrawls = new Set();
const MAX_CONCURRENT_CRAWLS = 2;

function triggerBackgroundDeltaCrawl(session, buyerId, macroInfo = {}) {
  const crawlKey = String(buyerId);
  if (activeBackgroundCrawls.has(crawlKey)) return false;
  if (activeBackgroundCrawls.size >= MAX_CONCURRENT_CRAWLS) return false;
  activeBackgroundCrawls.add(crawlKey);
  setImmediate(async () => {
    try {
      await scrapeGroupSafe(session, buyerId, macroInfo);
      if (typeof syncSingleRootSnapshot === 'function') {
        await syncSingleRootSnapshot(buyerId).catch(() => {});
      }
    } catch (err) {
      console.error('[BACKGROUND CRAWL ERROR]:', err.message);
      try {
        emitProgress('LIFELINES_SYNC_PROGRESS', {
          buyerId,
          status: 'error',
          isComplete: true,
          message: 'Tree sync failed.'
        });
      } catch { /* ignore socket errors */ }
    } finally {
      activeBackgroundCrawls.delete(crawlKey);
      invalidateTree(buyerId);
    }
  });
  return true;
}

async function scrapeGroupSafe(session, buyerId, macroInfo) {
  if (typeof rcmGroupScraper.scrapeYourGroup === 'function') {
    return await rcmGroupScraper.scrapeYourGroup(session, buyerId, macroInfo);
  }
  if (typeof rcmGroupScraper.startBackgroundTreeCrawler === 'function') {
    return rcmGroupScraper.startBackgroundTreeCrawler({
      session,
      buyerId,
      directLegs: macroInfo?.legs || macroInfo?.directLegs || [],
      knownMacroPv: firstDefined(macroInfo?.totalPv, macroInfo?.total_pv, 0),
      month: new Date().getMonth() + 1,
      year: new Date().getFullYear(),
      forceFullCrawl: null,
      onComplete: ({ phase, count, isComplete, error }) => {
        invalidateTree(buyerId);
        if (typeof emitProgress === 'function' && isComplete) {
          emitProgress('LIFELINES_SYNC_PROGRESS', {
            buyerId,
            status: error ? 'error' : 'completed',
            percent: 100,
            count,
            phase,
            isComplete: true,
            message: error ? 'Tree sync interrupted.' : 'Lifelines tree and new joinings updated.'
          });
        }
      }
    });
  }
  return undefined;
}

function getCrawlStatusSafe(rootId) {
  try {
    if (typeof rcmGroupScraper.getCrawlStatus === 'function') return rcmGroupScraper.getCrawlStatus(rootId);
  } catch { /* ignore */ }
  return { running: false, count: 0 };
}

async function fetchChildrenOnDemandSafe(rootId, parentId) {
  if (typeof rcmGroupScraper.fetchChildrenOnDemand === 'function') {
    return await rcmGroupScraper.fetchChildrenOnDemand(rootId, parentId);
  }
  return { fetched: false, count: 0 };
}

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------
function sendSafe(res, statusCode, payload) {
  if (!res || res.headersSent || res.writableEnded) return undefined;
  return res.status(statusCode).json(payload);
}

function setNoStore(res) {
  if (res && !res.headersSent) res.set('Cache-Control', 'no-store');
}

function isForceRefreshReq(req) {
  const q = req?.query || {};
  return (
    q.forceRefresh === 'true' ||
    q.forceRefresh === '1' ||
    q.fresh === 'true' ||
    q.fresh === '1' ||
    q.refresh === 'true' ||
    q.refresh === '1'
  );
}

function safeNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

const round2 = (v) => Math.round(safeNumber(v) * 100) / 100;

function firstPositive(...values) {
  for (const v of values) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

function firstDefined(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && String(v).trim() !== '') return v;
  }
  return undefined;
}

const normalizeValue = (v) => (v === undefined || v === null || v === '' ? null : v);

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function withTimeout(promise, ms, fallback) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(() => fallback),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

const legLabel = (i) => (i < 26 ? String.fromCharCode(65 + i) : `L${i + 1}`);

function parseLegLetter(value) {
  const m = String(value || '').match(/^\s*(?:leg\s*)?([A-Za-z])\s*$/i);
  return m ? m[1].toUpperCase() : null;
}

const monthKeyOf = (d) => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`;
const monthLabelOf = (d) => d.toLocaleDateString('en-IN', { month: 'short', year: 'numeric' });

function cleanMonthKey(value) {
  const clean = String(value || '').replace(/[^0-9]/g, '').trim();
  return /^\d{6}$/.test(clean) ? clean : '';
}

function dashedMonthKey(cleanKey) {
  return /^\d{6}$/.test(cleanKey) ? `${cleanKey.slice(0, 4)}-${cleanKey.slice(4, 6)}` : cleanKey;
}

function parseDateLoose(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const str = String(value).trim();
  if (!str) return null;

  let m = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  m = str.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})/);
  if (m) {
    const d = new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  m = str.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const fallback = new Date(str);
  return Number.isNaN(fallback.getTime()) ? null : fallback;
}

const formatDateOnly = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

function resolveEffectiveJoinDate(identity = {}, node = null) {
  const official = parseDateLoose(firstDefined(identity?.join_date, node?.join_date));
  if (official) return { date: official, source: 'official' };
  if (node && Number(node.is_baseline ?? 1) === 0 && node.discovered_at) {
    const discovered = parseDateLoose(node.discovered_at);
    if (discovered) return { date: discovered, source: 'discovered' };
  }
  return null;
}

function getCurrentAndClosedMonthKeys() {
  const now = new Date();
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return { currentKey: monthKeyOf(now), closedKey: monthKeyOf(prev) };
}

function resolveRoot(req, res, suppliedRoot) {
  const tokenRoot = req.lifelinesRoot ? Number(req.lifelinesRoot) : null;
  const supplied = safeNumber(suppliedRoot, 0);
  if (tokenRoot) {
    if (supplied && supplied !== tokenRoot) {
      sendSafe(res, 403, { success: false, message: 'You can only access your own tree.' });
      return null;
    }
    return tokenRoot;
  }
  if (!supplied) {
    sendSafe(res, 400, { success: false, message: 'buyerId is required.' });
    return null;
  }
  return supplied;
}

const select = (sql, replacements = {}) =>
  sequelize.query(sql, { replacements, type: sequelize.QueryTypes.SELECT });

// ---------------------------------------------------------------------------
// Cache configuration
// ---------------------------------------------------------------------------
const GRAPH_TTL_MS = 5 * 60 * 1000;
const GRAPH_MIN_RELOAD_MS = 5 * 1000;
const GRAPH_FAIL_BACKOFF_MS = 15 * 1000;
const TREE_TTL_MS = 3 * 60 * 1000;
const PAST_TREE_TTL_MS = 3 * 60 * 1000;
const EMPTY_TREE_RECHECK_MS = 10 * 1000;
const FRESH_MISS_COOLDOWN_MS = 15 * 1000;
const MAX_CACHED_TREES = Math.min(Math.max(Math.floor(safeNumber(process.env.LIFELINES_MAX_CACHED_TREES, 5)), 2), 20);
const MAX_CACHED_PAST_TREES = 4;

const RESPONSE_CACHE_MAX = 300;
const SEARCH_CACHE_TTL_MS = 15 * 1000;
const LIST_CACHE_TTL_MS = 30 * 1000;
const HEAVY_CACHE_TTL_MS = 3 * 60 * 1000;
const RECENT_JOIN_TTL_MS = 60 * 1000;

const IDENTITY_CACHE_TTL_MS = 2 * 60 * 1000;
const IDENTITY_CACHE_MAX = 10000;
const IDENTITY_BULK_THRESHOLD = 2000;

// ---------------------------------------------------------------------------
// Bounded response cache with single-flight de-duplication
// ---------------------------------------------------------------------------
const responseCache = new Map();
const responseInflight = new Map();
let graphInvalidationSeq = 0;

async function cachedCompute(key, ttlMs, compute, { force = false } = {}) {
  if (!force) {
    const hit = responseCache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;

    const inflight = responseInflight.get(key);
    if (inflight) return inflight;
  }

  const seqAtStart = graphInvalidationSeq;
  const p = Promise.resolve()
    .then(compute)
    .then((value) => {
      if (seqAtStart === graphInvalidationSeq) {
        responseCache.delete(key);
        responseCache.set(key, { at: Date.now(), value });
        while (responseCache.size > RESPONSE_CACHE_MAX) {
          responseCache.delete(responseCache.keys().next().value);
        }
      }
      return value;
    })
    .finally(() => {
      if (responseInflight.get(key) === p) responseInflight.delete(key);
    });
  responseInflight.set(key, p);
  return p;
}

function invalidateResponseCache(rootId) {
  if (rootId === undefined || rootId === null) {
    responseCache.clear();
    return;
  }
  const prefix = `${rootId}|`;
  for (const k of responseCache.keys()) {
    if (k.startsWith(prefix)) responseCache.delete(k);
  }
}

// ---------------------------------------------------------------------------
// Identity loader (bounded TTL cache for small lookups)
// ---------------------------------------------------------------------------
const IDENTITY_WANTED = [
  'buyer_id', 'name', 'custom_photo_url', 'profile_photo_url', 'photo_url',
  'highest_pin', 'pin', 'curr_pin', 'max_pin',
  'kyc_status', 'join_date', 'mobile_no', 'mobile', 'state', 'district', 'tehsil', 'city',
  'post_village', 'pincode', 'address', 'sponsor_id', 'sponsor_name', 'proposer_id', 'proposer_name'
];

const identityCache = new Map();

function cacheIdentityRow(row) {
  const id = Number(row.buyer_id);
  identityCache.delete(id);
  identityCache.set(id, { at: Date.now(), row });
  while (identityCache.size > IDENTITY_CACHE_MAX) {
    identityCache.delete(identityCache.keys().next().value);
  }
}

function dropIdentityCache(id) {
  identityCache.delete(Number(id));
}

async function loadIdentities(ids) {
  const map = new Map();
  if (!ids || ids.length === 0 || !RcmIdentity || !RcmIdentity.rawAttributes) return map;
  const cleanIds = [...new Set(ids.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0))];
  if (cleanIds.length === 0) return map;

  const useCache = cleanIds.length <= IDENTITY_BULK_THRESHOLD;
  let missing = cleanIds;
  if (useCache) {
    missing = [];
    const now = Date.now();
    for (const id of cleanIds) {
      const hit = identityCache.get(id);
      if (hit && now - hit.at < IDENTITY_CACHE_TTL_MS) map.set(id, hit.row);
      else missing.push(id);
    }
    if (missing.length === 0) return map;
  }

  const attributes = IDENTITY_WANTED.filter((a) => RcmIdentity.rawAttributes[a]);
  const parts = chunk(missing, 2000);
  for (let i = 0; i < parts.length; i += 4) {
    const batch = parts.slice(i, i + 4);
    const results = await Promise.all(
      batch.map((part) => RcmIdentity.findAll({ where: { buyer_id: part }, attributes, raw: true }).catch(() => []))
    );
    for (const rows of results) {
      rows.forEach((r) => {
        map.set(Number(r.buyer_id), r);
        if (useCache) cacheIdentityRow(r);
      });
    }
  }
  return map;
}

async function loadRecentJoiningIdentities(cutoffDate, endDate = null) {
  if (!RcmIdentity || !RcmIdentity.rawAttributes || !RcmIdentity.rawAttributes.join_date) return new Map();
  const key = `global|recentJoins|${formatDateOnly(cutoffDate)}|${endDate ? formatDateOnly(endDate) : ''}`;
  try {
    return await cachedCompute(key, RECENT_JOIN_TTL_MS, async () => {
      const wanted = [
        'buyer_id', 'name', 'join_date',
        'sponsor_id', 'sponsor_name', 'proposer_id', 'proposer_name',
        'mobile_no', 'mobile'
      ];
      const attributes = wanted.filter((a) => RcmIdentity.rawAttributes[a]);
      const range = { [Op.gte]: cutoffDate };
      if (endDate) range[Op.lt] = endDate;
      const rows = await RcmIdentity.findAll({
        where: { join_date: range },
        attributes,
        limit: 60000,
        raw: true
      });
      const map = new Map();
      rows.forEach((r) => map.set(Number(r.buyer_id), r));
      return map;
    });
  } catch (err) {
    console.warn('[RECENT JOINS NOTICE]:', err.message);
    return new Map();
  }
}

const pickPhoto = (identity = {}) =>
  identity.custom_photo_url || identity.profile_photo_url || identity.photo_url || null;
const pickMobile = (identity = {}) => identity.mobile_no || identity.mobile || '';
const pickPin = (identity = {}) =>
  identity.max_pin || identity.highest_pin || identity.curr_pin || identity.pin || null;

function pickFieldFromSources(sources, keys) {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const k of keys) {
      const v = src[k];
      if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim();
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Live portal enrichment (ALWAYS run in the background, never in the request path)
// ---------------------------------------------------------------------------
const memberEnrichCooldown = new Map();
const ENRICH_COOLDOWN_MS = 10 * 60 * 1000;

async function fetchPortalJson(session, url, timeoutMs = 3000) {
  const authHeader =
    session?.client?.defaults?.headers?.common?.Authorization ||
    (session?.token ? `Bearer ${session.token}` : '');
  const cookieHeader = session?.client?.defaults?.headers?.common?.Cookie || '';

  const headers = {
    Origin: 'https://www.rcmworld.com',
    Referer: 'https://www.rcmworld.com/',
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    Resource: 'web',
    resource: 'web',
    'x-user-type': 'ab',
    Accept: 'application/json, text/plain, */*'
  };
  if (authHeader) headers.Authorization = authHeader;
  if (cookieHeader) headers.Cookie = cookieHeader;

  const client = session?.client || axios;
  const res = await client.get(url, { headers, timeout: timeoutMs, validateStatus: () => true });
  if (res.status !== 200 || !res.data) return null;
  const d = res.data.data;
  return Array.isArray(d) ? d[0] : (d && typeof d === 'object' ? d : null);
}

async function enrichMemberIdentityFromPortal(rootId, memberId, existing = {}) {
  const needsEnrich =
    !isValidDisplayName(existing?.name) ||
    !existing?.proposer_id ||
    !existing?.proposer_name ||
    !existing?.sponsor_name ||
    !existing?.join_date ||
    !pickMobile(existing) ||
    !existing?.district;

  if (!needsEnrich) return null;

  const ck = `${rootId}:${memberId}`;
  const lastAt = memberEnrichCooldown.get(ck);
  if (lastAt && Date.now() - lastAt < ENRICH_COOLDOWN_MS) return null;

  const session = await retrieveSessionSafely(rootId);
  if (!session) return null;

  memberEnrichCooldown.set(ck, Date.now());
  if (memberEnrichCooldown.size > 1500) memberEnrichCooldown.clear();

  const now = new Date();
  const m = now.getMonth() + 1;
  const y = now.getFullYear();

  try {
    const [profileData, infoData] = await Promise.race([
      Promise.all([
        fetchPortalJson(session, `${ECOM_BASE}/user/business-info/your-purchase-volume/profile?distno=${memberId}&month=${m}&year=${y}`, 3000).catch(() => null),
        fetchPortalJson(session, `${ECOM_BASE}/user/profile/get-distributor-info?dist_no=${memberId}`, 3000).catch(() => null)
      ]),
      new Promise((resolve) => setTimeout(() => resolve([null, null]), 3400))
    ]);

    const sources = [profileData, infoData].filter(Boolean);
    if (sources.length === 0) return null;

    const parsedJoin = parseDateLoose(pickFieldFromSources(sources, ['join_date', 'doj', 'joining_date', 'reg_date']));
    const enriched = {
      name: pickValidName(pickFieldFromSources(sources, ['dist_name', 'name', 'title'])) || null,
      proposer_id: pickFieldFromSources(sources, ['proposer_id', 'proposer_no', 'proposer_ab_no', 'proposer_distno', 'proposer']),
      proposer_name: pickValidName(pickFieldFromSources(sources, ['proposer_name', 'proposer_dist_name', 'proposer_ab_name'])) || null,
      sponsor_id: pickFieldFromSources(sources, ['sponsor_id', 'sponsor_no', 'sponsor_ab_no', 'sponsor_distno', 'sponsor', 'upline_id', 'upline_no']),
      sponsor_name: pickValidName(pickFieldFromSources(sources, ['sponsor_name', 'sponsor_dist_name', 'sponsor_ab_name', 'upline_name'])) || null,
      mobile_no: pickFieldFromSources(sources, ['mobile_no', 'mobile', 'mob_no', 'phone', 'contact_no']),
      district: pickFieldFromSources(sources, ['district', 'district_name', 'city']),
      state: pickFieldFromSources(sources, ['state', 'state_name']),
      tehsil: pickFieldFromSources(sources, ['tehsil', 'taluka']),
      post_village: pickFieldFromSources(sources, ['post_village', 'village']),
      pincode: pickFieldFromSources(sources, ['pincode', 'pin_code']),
      address: pickFieldFromSources(sources, ['address', 'address_line']),
      curr_pin: pickFieldFromSources(sources, ['curr_pin', 'current_pin', 'pin_level']),
      max_pin: pickFieldFromSources(sources, ['max_pin', 'highest_pin']),
      kyc_status: pickFieldFromSources(sources, ['kyc_status']),
      photo_url: pickFieldFromSources(sources, ['user_image', 'photo_url', 'profile_photo_url']),
      join_date: parsedJoin ? formatDateOnly(parsedJoin) : null
    };

    if (RcmIdentity && RcmIdentity.rawAttributes) {
      const attrs = RcmIdentity.rawAttributes;
      const upsertPayload = { buyer_id: Number(memberId) };
      for (const [k, v] of Object.entries(enriched)) {
        if (!v) continue;
        if (attrs[k]) upsertPayload[k] = k === 'join_date' ? parsedJoin : v;
      }
      if (enriched.mobile_no && attrs.mobile && !upsertPayload.mobile) upsertPayload.mobile = enriched.mobile_no;
      if (enriched.max_pin && attrs.highest_pin && !upsertPayload.highest_pin) upsertPayload.highest_pin = enriched.max_pin;
      if (enriched.photo_url && attrs.profile_photo_url && !upsertPayload.profile_photo_url) upsertPayload.profile_photo_url = enriched.photo_url;

      if (Object.keys(upsertPayload).length > 1) {
        await RcmIdentity.upsert(upsertPayload).catch((err) => console.warn('[ENRICH UPSERT WARN]:', err.message));
        dropIdentityCache(memberId);
      }
    }

    return enriched;
  } catch {
    return null;
  }
}

function scheduleMemberEnrichment(rootId, memberId, identity) {
  setImmediate(() => {
    Promise.resolve()
      .then(() => enrichMemberIdentityFromPortal(rootId, memberId, identity))
      .catch(() => {});
  });
}

// ---------------------------------------------------------------------------
// TREE ENGINE: Stale-While-Revalidate Graph + Single-Flight + Historical Overlay
// ---------------------------------------------------------------------------
const NODE_COLUMN_CANDIDATES = [
  'buyer_id', 'parent_id', 'name', 'status', 'kyc_status', 'leg_type', 'level',
  'current_pv', 'self_pv', 'repurchase_amt', 'purchase_amt', 'total_group_pv', 'children_count',
  'join_date', 'sponsor_id', 'sponsor_name', 'proposer_id', 'proposer_name',
  'is_baseline', 'discovered_at', 'lft', 'rgt', 'root_buyer_id', 'month_key'
];
const SNAPSHOT_COLUMN_CANDIDATES = [
  'buyer_id', 'self_pv', 'pv', 'current_pv',
  'repurchase_amt', 'purchase_amt',
  'total_group_pv', 'group_pv', 'total_pv',
  'status', 'root_buyer_id'
];

let nodeDescPromise = null;
function getNodeDesc() {
  if (!nodeDescPromise) {
    nodeDescPromise = sequelize.getQueryInterface().describeTable('rcm_downline_nodes')
      .then((desc) => {
        if (!desc.buyer_id || !desc.parent_id) {
          throw new Error('rcm_downline_nodes must have buyer_id and parent_id columns.');
        }
        return desc;
      })
      .catch((err) => {
        nodeDescPromise = null;
        throw err;
      });
  }
  return nodeDescPromise;
}

let snapDescPromise = null;
function getSnapshotDesc() {
  if (!snapDescPromise) {
    snapDescPromise = sequelize.getQueryInterface().describeTable('rcm_member_monthly_snapshots')
      .catch((err) => {
        snapDescPromise = null;
        console.warn('[SNAPSHOT DESC NOTICE]:', err.message);
        return {};
      });
  }
  return snapDescPromise;
}

async function getNodeColumns() {
  const desc = await getNodeDesc();
  return NODE_COLUMN_CANDIDATES.filter((c) => desc[c]);
}

const columnSql = (cols) => cols.map((c) => `\`${c}\``).join(', ');

function normalizeNode(row, depth) {
  const { currentKey } = getCurrentAndClosedMonthKeys();
  const rowMonthKey = row.month_key ? String(row.month_key).trim() : '';
  const isStaleMonthRow = Boolean(rowMonthKey && rowMonthKey !== currentKey);
  const selfPv = isStaleMonthRow ? 0 : safeNumber(firstDefined(row.self_pv, row.current_pv));
  return {
    buyer_id: Number(row.buyer_id),
    parent_id: row.parent_id === null || row.parent_id === undefined || row.parent_id === '' ? null : Number(row.parent_id),
    root_buyer_id: row.root_buyer_id ? Number(row.root_buyer_id) : null,
    month_key: rowMonthKey || currentKey,
    name: pickValidName(row.name) || null,
    status: Number(row.status ?? 1),
    kyc_status: row.kyc_status || null,
    leg_type: row.leg_type || null,
    level: row.level,
    self_pv: selfPv,
    pv: isStaleMonthRow ? 0 : Math.max(safeNumber(row.current_pv), safeNumber(row.self_pv)),
    repurchase_amt: isStaleMonthRow ? 0 : Math.max(safeNumber(row.repurchase_amt), safeNumber(row.purchase_amt)),
    total_group_pv: isStaleMonthRow ? 0 : safeNumber(row.total_group_pv),
    children_count: safeNumber(row.children_count),
    join_date: row.join_date || null,
    sponsor_id: row.sponsor_id || null,
    sponsor_name: pickValidName(row.sponsor_name) || null,
    proposer_id: row.proposer_id || null,
    proposer_name: pickValidName(row.proposer_name) || null,
    is_baseline: row.is_baseline === undefined || row.is_baseline === null ? 1 : Number(row.is_baseline),
    discovered_at: row.discovered_at || null,
    lft: row.lft !== undefined && row.lft !== null ? Number(row.lft) : null,
    rgt: row.rgt !== undefined && row.rgt !== null ? Number(row.rgt) : null,
    depth
  };
}

let globalGraph = null;
let globalGraphInflight = null;
let graphRefreshTimer = null;
let lastGraphRefreshFailure = 0;

async function buildGlobalGraph() {
  const cols = columnSql(await getNodeColumns());
  const rows = await select(`SELECT ${cols} FROM rcm_downline_nodes`);
  const nodeMap = new Map();
  const childrenMap = new Map();
  const joinIndex = new Map();

  for (const row of rows) {
    const key = String(row.buyer_id);
    const node = normalizeNode(row, 0);
    nodeMap.set(key, node);

    if (node.parent_id !== null && node.parent_id !== node.buyer_id) {
      const parentKey = String(node.parent_id);
      let list = childrenMap.get(parentKey);
      if (!list) {
        list = [];
        childrenMap.set(parentKey, list);
      }
      list.push(node);
    }

    let joined = node.join_date ? parseDateLoose(node.join_date) : null;
    if (!joined && node.is_baseline === 0 && node.discovered_at) joined = parseDateLoose(node.discovered_at);
    if (joined) {
      const mk = monthKeyOf(joined);
      let bucket = joinIndex.get(mk);
      if (!bucket) {
        bucket = [];
        joinIndex.set(mk, bucket);
      }
      bucket.push(node.buyer_id);
    }
  }

  return { nodeMap, childrenMap, joinIndex, builtAt: Date.now() };
}

function refreshGlobalGraph() {
  if (globalGraphInflight) return globalGraphInflight;
  const seqAtStart = graphInvalidationSeq;
  const p = buildGlobalGraph()
    .then((value) => {
      globalGraph = { value, at: Date.now(), seq: seqAtStart };
      return value;
    })
    .finally(() => {
      if (globalGraphInflight === p) globalGraphInflight = null;
    });
  globalGraphInflight = p;
  return p;
}

function isGraphStale(entry) {
  return entry.seq !== graphInvalidationSeq || Date.now() - entry.at >= GRAPH_TTL_MS;
}

function triggerBackgroundRefresh() {
  if (globalGraphInflight || graphRefreshTimer) return;
  const now = Date.now();
  const sinceBuild = globalGraph ? now - globalGraph.at : Infinity;
  const sinceFail = now - lastGraphRefreshFailure;
  const wait = Math.max(0, GRAPH_MIN_RELOAD_MS - sinceBuild, GRAPH_FAIL_BACKOFF_MS - sinceFail);

  const run = () => {
    graphRefreshTimer = null;
    refreshGlobalGraph().catch((err) => {
      lastGraphRefreshFailure = Date.now();
      console.warn('[GRAPH REFRESH NOTICE]:', err.message);
    });
  };

  if (wait <= 0) {
    run();
  } else {
    graphRefreshTimer = setTimeout(run, wait);
    if (typeof graphRefreshTimer.unref === 'function') graphRefreshTimer.unref();
  }
}

function loadGlobalGraph({ fresh = false } = {}) {
  if (!globalGraph) return refreshGlobalGraph();

  const age = Date.now() - globalGraph.at;
  if (fresh && age >= GRAPH_MIN_RELOAD_MS) {
    const staleValue = globalGraph.value;
    return refreshGlobalGraph().catch((err) => {
      lastGraphRefreshFailure = Date.now();
      console.warn('[GRAPH FORCED REFRESH NOTICE]:', err.message);
      return staleValue;
    });
  }

  if (isGraphStale(globalGraph)) triggerBackgroundRefresh();
  return Promise.resolve(globalGraph.value);
}

function sliceSubtreeFromGraph(graph, rootId) {
  const rootKey = String(rootId);
  if (!graph.nodeMap.has(rootKey)) {
    return {
      nodeMap: new Map(),
      childrenMap: new Map(),
      joinIndex: graph.joinIndex,
      builtAt: graph.builtAt,
      truncated: false
    };
  }

  const subtreeNodeMap = new Map();
  const subtreeChildrenMap = new Map();
  const queue = [{ id: rootKey, depth: 0 }];
  const visited = new Set();

  for (let qi = 0; qi < queue.length; qi += 1) {
    const { id, depth } = queue[qi];
    if (visited.has(id)) continue;
    visited.add(id);

    const src = graph.nodeMap.get(id);
    if (!src) continue;
    subtreeNodeMap.set(id, { ...src, depth });

    const kids = graph.childrenMap.get(id);
    if (kids && kids.length > 0) {
      subtreeChildrenMap.set(id, kids);
      for (const kid of kids) {
        const kidId = String(kid.buyer_id);
        if (!visited.has(kidId)) queue.push({ id: kidId, depth: depth + 1 });
      }
    }
  }

  return {
    nodeMap: subtreeNodeMap,
    childrenMap: subtreeChildrenMap,
    joinIndex: graph.joinIndex,
    builtAt: graph.builtAt,
    truncated: false
  };
}

const treeCache = new Map();
const pastTreeCache = new Map();
const freshMissAt = new Map();

function pruneTreeCache() {
  while (treeCache.size >= MAX_CACHED_TREES) {
    let oldestKey = null;
    let oldestAt = Infinity;
    for (const [k, v] of treeCache) {
      if (v.building && !v.value) continue;
      if (v.at < oldestAt) {
        oldestAt = v.at;
        oldestKey = k;
      }
    }
    if (oldestKey === null) break;
    treeCache.delete(oldestKey);
  }
}

function startTreeBuild(key, rootId, fresh) {
  let entry = treeCache.get(key);
  if (entry && entry.building) return entry.building;
  if (!entry) {
    pruneTreeCache();
    entry = { at: Date.now(), value: null, building: null };
    treeCache.set(key, entry);
  }
  const ref = entry;

  const building = loadGlobalGraph({ fresh })
    .then((graph) => {
      let value = ref.value;
      if (!value || value.builtAt !== graph.builtAt) {
        value = sliceSubtreeFromGraph(graph, rootId);
        ref.value = value;
        if (value.nodeMap.size > 0) prewarmTree(value, rootId);
      }
      ref.at = Date.now();
      return value;
    })
    .finally(() => {
      if (ref.building === building) ref.building = null;
      if (!ref.value && treeCache.get(key) === ref) treeCache.delete(key);
    });

  ref.building = building;
  return building;
}

async function rootExistsInDb(rootId) {
  try {
    const rows = await select('SELECT 1 AS ok FROM rcm_downline_nodes WHERE buyer_id = :id LIMIT 1', { id: Number(rootId) });
    return rows.length > 0;
  } catch {
    return false;
  }
}

async function loadTree(rootId, { fresh = false } = {}) {
  const key = String(rootId);
  const entry = treeCache.get(key);
  const now = Date.now();

  if (entry && entry.value) {
    const value = entry.value;
    const age = now - entry.at;

    if (fresh) {
      if (age < GRAPH_MIN_RELOAD_MS) return value;
      return startTreeBuild(key, rootId, true).catch(() => value);
    }

    if (value.nodeMap.size === 0) {
      if (age >= EMPTY_TREE_RECHECK_MS && !entry.building) {
        entry.at = now;
        if (await rootExistsInDb(rootId)) {
          return startTreeBuild(key, rootId, true).catch(() => value);
        }
      }
      return value;
    }

    const graphMoved = Boolean(globalGraph && value.builtAt !== globalGraph.value.builtAt);
    if ((graphMoved || age >= TREE_TTL_MS) && !entry.building) {
      startTreeBuild(key, rootId, false).catch((err) => console.warn('[TREE REVALIDATE NOTICE]:', err.message));
    }
    return value;
  }

  if (entry && entry.building) return entry.building;
  return startTreeBuild(key, rootId, false);
}

function invalidateTree(rootId) {
  graphInvalidationSeq += 1;
  if (rootId !== undefined && rootId !== null) {
    invalidateResponseCache(rootId);
  } else {
    treeCache.clear();
    pastTreeCache.clear();
    invalidateResponseCache();
  }
  if (globalGraph) triggerBackgroundRefresh();
}

if (process.env.LIFELINES_WARM_GRAPH !== 'false' && process.env.NODE_ENV !== 'test') {
  const warmTimer = setTimeout(() => {
    refreshGlobalGraph().catch((err) => console.warn('[GRAPH WARM NOTICE]:', err.message));
  }, 3000);
  if (typeof warmTimer.unref === 'function') warmTimer.unref();
}

// ---------------------------------------------------------------------------
// Historical Snapshot Map & Tree Overlay (for Past Closed Months)
// ---------------------------------------------------------------------------
function normalizeSnapshotRow(s) {
  const selfPv = round2(safeNumber(firstDefined(s.self_pv, s.pv, s.current_pv), 0));
  const repurchaseAmt = round2(safeNumber(firstDefined(s.repurchase_amt, s.purchase_amt), 0));
  const totalGroupPv = round2(safeNumber(firstDefined(s.total_group_pv, s.group_pv, s.total_pv), 0));
  return {
    self_pv: selfPv,
    pv: selfPv,
    repurchase_amt: repurchaseAmt,
    total_group_pv: totalGroupPv,
    status: s.status !== undefined && s.status !== null ? Number(s.status) : null
  };
}

function overlaySnapshot(node, snap) {
  return {
    ...node,
    self_pv: snap ? snap.self_pv : 0,
    pv: snap ? snap.pv : 0,
    repurchase_amt: snap ? snap.repurchase_amt : 0,
    total_group_pv: snap ? snap.total_group_pv : 0,
    status: snap && snap.status !== null ? snap.status : node.status
  };
}

async function loadSnapshotMapForIds(buyerIds, monthKey) {
  const map = new Map();
  const cleanKey = cleanMonthKey(monthKey);
  if (!cleanKey || !buyerIds || buyerIds.length === 0) return map;

  const desc = await getSnapshotDesc();
  const cols = SNAPSHOT_COLUMN_CANDIDATES.filter((c) => desc[c]);
  if (!cols.includes('buyer_id')) return map;

  const dashed = dashedMonthKey(cleanKey);
  const cleanIds = [...new Set(buyerIds.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0))];
  const parts = chunk(cleanIds, 1500);

  for (let i = 0; i < parts.length; i += 4) {
    const batch = parts.slice(i, i + 4);
    const results = await Promise.all(
      batch.map((part) =>
        select(
          `SELECT ${columnSql(cols)}
             FROM rcm_member_monthly_snapshots
            WHERE month_key IN (:cleanKey, :dashed)
              AND buyer_id IN (:ids)`,
          { cleanKey, dashed, ids: part }
        ).catch(() => [])
      )
    );
    for (const rows of results) {
      for (const r of rows) {
        map.set(Number(r.buyer_id), normalizeSnapshotRow(r));
      }
    }
  }
  return map;
}

async function buildPastTree(baseTree, cleanKey) {
  const desc = await getSnapshotDesc();
  const cols = SNAPSHOT_COLUMN_CANDIDATES.filter((c) => desc[c]);
  const snapMap = new Map();

  if (cols.includes('buyer_id')) {
    const dashed = dashedMonthKey(cleanKey);
    const rows = await select(
      `SELECT ${columnSql(cols)}
         FROM rcm_member_monthly_snapshots
        WHERE month_key IN (:cleanKey, :dashed)`,
      { cleanKey, dashed }
    ).catch(() => []);
    for (const r of rows) {
      snapMap.set(Number(r.buyer_id), normalizeSnapshotRow(r));
    }
  }

  const hasSnapshotData = snapMap.size > 0;
  const nodeMap = new Map();
  const childrenMap = new Map();

  for (const [key, src] of baseTree.nodeMap.entries()) {
    nodeMap.set(key, overlaySnapshot(src, snapMap.get(src.buyer_id) || null));
  }

  for (const [parentKey, kids] of baseTree.childrenMap.entries()) {
    childrenMap.set(
      parentKey,
      kids.map((k) => nodeMap.get(String(k.buyer_id)) || k)
    );
  }

  return {
    tree: {
      nodeMap,
      childrenMap,
      joinIndex: baseTree.joinIndex,
      builtAt: Date.now(),
      truncated: baseTree.truncated
    },
    isPastMonth: true,
    monthKey: cleanKey,
    hasSnapshotData
  };
}

function startPastTreeBuild(cacheKey, cleanKey, baseTree) {
  let entry = pastTreeCache.get(cacheKey);
  if (entry && entry.building) return entry.building;
  if (!entry) {
    while (pastTreeCache.size >= MAX_CACHED_PAST_TREES) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [k, v] of pastTreeCache) {
        if (v.building && !v.value) continue;
        if (v.at < oldestAt) {
          oldestAt = v.at;
          oldestKey = k;
        }
      }
      if (oldestKey === null) break;
      pastTreeCache.delete(oldestKey);
    }
    entry = { at: Date.now(), value: null, baseBuiltAt: 0, building: null };
    pastTreeCache.set(cacheKey, entry);
  }
  const ref = entry;

  const building = buildPastTree(baseTree, cleanKey)
    .then((value) => {
      ref.value = value;
      ref.at = Date.now();
      ref.baseBuiltAt = baseTree.builtAt;
      return value;
    })
    .finally(() => {
      if (ref.building === building) ref.building = null;
      if (!ref.value && pastTreeCache.get(cacheKey) === ref) pastTreeCache.delete(cacheKey);
    });

  ref.building = building;
  return building;
}

async function loadMonthAdjustedTree(rootId, requestedMonthKey, { fresh = false } = {}) {
  const { currentKey } = getCurrentAndClosedMonthKeys();
  const cleanKey = cleanMonthKey(requestedMonthKey);
  const isPastMonth = Boolean(cleanKey && cleanKey !== currentKey);
  const baseTree = await loadTree(rootId, { fresh });

  if (!isPastMonth) {
    return { tree: baseTree, isPastMonth: false, monthKey: currentKey, hasSnapshotData: true };
  }

  const cacheKey = `${rootId}:${cleanKey}`;
  const hit = pastTreeCache.get(cacheKey);

  if (hit && hit.value && !fresh) {
    const outdated = Date.now() - hit.at >= PAST_TREE_TTL_MS || hit.baseBuiltAt !== baseTree.builtAt;
    if (outdated && !hit.building) {
      startPastTreeBuild(cacheKey, cleanKey, baseTree).catch((err) => console.warn('[PAST TREE REVALIDATE NOTICE]:', err.message));
    }
    return hit.value;
  }
  if (hit && hit.building) return hit.building;
  return startPastTreeBuild(cacheKey, cleanKey, baseTree);
}

// ---------------------------------------------------------------------------
// Tree analysis helpers
// ---------------------------------------------------------------------------
async function buildAncestorPath(rootId, targetId, requestedMonthKey = '') {
  const tree = await loadTree(rootId);
  const { currentKey } = getCurrentAndClosedMonthKeys();
  const cleanKey = cleanMonthKey(requestedMonthKey);
  const isPastMonth = Boolean(cleanKey && cleanKey !== currentKey);

  const chain = [];
  const visited = new Set();
  let curr = String(targetId);

  for (let hop = 0; hop < 150 && curr; hop += 1) {
    if (visited.has(curr)) break;
    visited.add(curr);
    const node = tree.nodeMap.get(curr);
    if (!node) break;
    chain.push(node);
    if (Number(node.buyer_id) === Number(rootId) || !node.parent_id) break;
    curr = String(node.parent_id);
  }

  const chainIds = chain.map((n) => n.buyer_id);
  const [identities, snapMap] = await Promise.all([
    withTimeout(loadIdentities(chainIds), 2500, new Map()),
    isPastMonth ? withTimeout(loadSnapshotMapForIds(chainIds, cleanKey), 2500, new Map()) : Promise.resolve(new Map())
  ]);

  const path = [];
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    const n = isPastMonth ? overlaySnapshot(chain[i], snapMap.get(chain[i].buyer_id) || null) : chain[i];
    const idRow = identities.get(n.buyer_id) || {};
    path.push({
      buyer_id: n.buyer_id,
      parent_id: n.parent_id,
      name: pickValidName(idRow.name, n.name) || `Associate #${n.buyer_id}`,
      photo_url: pickPhoto(idRow),
      highest_pin: pickPin(idRow) || 'ASSOCIATE BUYER',
      status: n.status,
      self_pv: n.self_pv,
      repurchase_amt: n.repurchase_amt,
      total_group_pv: n.total_group_pv
    });
  }
  return path;
}

async function isInSubtree(rootId, memberId) {
  const r = Number(rootId);
  const m = Number(memberId);
  if (!r || !m) return false;
  if (r === m) return true;

  const tree = await loadTree(r);
  if (tree.nodeMap.has(String(m))) return true;
  if (tree.nodeMap.size === 0) return false;

  const now = Date.now();
  const last = freshMissAt.get(r) || 0;
  if (now - last < FRESH_MISS_COOLDOWN_MS) return false;
  freshMissAt.set(r, now);
  if (freshMissAt.size > 500) freshMissAt.clear();

  const fresh = await loadTree(r, { fresh: true });
  return fresh.nodeMap.has(String(m));
}

function isNodeTerminatedStrict(node, identity = {}) {
  if (!node && !identity) return false;
  if (Number(node?.status) === 0 || String(node?.status).trim() === '0') return true;
  const kyc = String(node?.kyc_status || identity?.kyc_status || '').trim().toUpperCase();
  return kyc === 'TERMINATED' || kyc === 'T';
}

function classifyNode(node) {
  if (isNodeTerminatedStrict(node)) return 'terminated';
  if (node.pv > 0 || node.repurchase_amt > 0) return 'active';
  return 'inactive';
}

function assignLegLetters(heads, { useStoredLeg = true } = {}) {
  const sortedById = heads.slice().sort((a, b) => a.buyer_id - b.buyer_id);
  const used = new Set();
  const letterOf = new Map();

  if (useStoredLeg) {
    for (const head of sortedById) {
      const letter = parseLegLetter(head.leg_type);
      if (letter && !used.has(letter)) {
        used.add(letter);
        letterOf.set(head.buyer_id, letter);
      }
    }
  }

  let cursor = 0;
  for (const head of sortedById) {
    if (letterOf.has(head.buyer_id)) continue;
    while (used.has(legLabel(cursor))) cursor += 1;
    const letter = legLabel(cursor);
    used.add(letter);
    letterOf.set(head.buyer_id, letter);
  }

  return sortedById
    .map((head) => ({ head, letter: letterOf.get(head.buyer_id) }))
    .sort((a, b) => (a.letter < b.letter ? -1 : a.letter > b.letter ? 1 : a.head.buyer_id - b.head.buyer_id));
}

function findRootLegLetter(tree, rootId, memberId, rootLegMap = null) {
  const rId = Number(rootId);
  const mId = Number(memberId);
  if (rId === mId) return 'ROOT';
  let cur = tree.nodeMap.get(String(mId));
  let topUnderRoot = null;
  const seen = new Set();
  for (let hop = 0; hop < 150 && cur && cur.parent_id; hop += 1) {
    const idStr = String(cur.buyer_id);
    if (seen.has(idStr)) break;
    seen.add(idStr);
    if (Number(cur.parent_id) === rId) {
      topUnderRoot = cur;
      break;
    }
    cur = tree.nodeMap.get(String(cur.parent_id));
  }
  if (!topUnderRoot) return null;
  if (rootLegMap && rootLegMap.has(Number(topUnderRoot.buyer_id))) {
    return rootLegMap.get(Number(topUnderRoot.buyer_id));
  }
  const heads = tree.childrenMap.get(String(rId)) || [];
  const ordered = assignLegLetters(heads, { useStoredLeg: true });
  const match = ordered.find((h) => Number(h.head.buyer_id) === Number(topUnderRoot.buyer_id));
  return match ? match.letter : (parseLegLetter(topUnderRoot.leg_type) || null);
}

function analyzeTree(tree, rootId, { useStoredLegForHeads = true } = {}) {
  const rootKey = String(rootId);
  const rootNode = tree.nodeMap.get(rootKey) || null;
  const heads = tree.childrenMap.get(rootKey) || [];
  const orderedHeads = assignLegLetters(heads, { useStoredLeg: useStoredLegForHeads });

  const totals = { members: 0, active: 0, inactive: 0, terminated: 0, pv: 0, repurchase: 0 };
  const members = [];
  const memberById = new Map();
  const visited = new Set([rootKey]);

  const legs = orderedHeads.map(({ head, letter }) => {
    const leg = { head, letter, members: 0, active: 0, inactive: 0, terminated: 0, pv: 0, repurchase: 0 };
    const queue = [{ node: head, depth: 1 }];
    for (let qi = 0; qi < queue.length; qi += 1) {
      const { node, depth } = queue[qi];
      const key = String(node.buyer_id);
      if (visited.has(key)) continue;
      visited.add(key);

      const kind = classifyNode(node);
      leg.members += 1;
      leg[kind] += 1;
      leg.pv += node.pv;
      leg.repurchase += node.repurchase_amt;

      totals.members += 1;
      totals[kind] += 1;
      totals.pv += node.pv;
      totals.repurchase += node.repurchase_amt;

      const member = { ...node, depth, leg_letter: leg.letter, leg_type: `Leg ${leg.letter}`, kind };
      members.push(member);
      memberById.set(node.buyer_id, member);

      const kids = tree.childrenMap.get(key);
      if (kids) {
        for (const child of kids) {
          if (!visited.has(String(child.buyer_id))) queue.push({ node: child, depth: depth + 1 });
        }
      }
    }
    return leg;
  });

  return { rootNode, legs, members, memberById, totals };
}

const analysisCache = new WeakMap();
function analyzeTreeCached(tree, rootId, opts = {}) {
  const useStored = opts.useStoredLegForHeads !== false;
  const key = `${rootId}:${useStored ? 1 : 0}`;
  let bucket = analysisCache.get(tree);
  if (!bucket) {
    bucket = new Map();
    analysisCache.set(tree, bucket);
  }
  const hit = bucket.get(key);
  if (hit) return hit;
  const result = analyzeTree(tree, rootId, { useStoredLegForHeads: useStored });
  if (bucket.size >= 4) bucket.delete(bucket.keys().next().value);
  bucket.set(key, result);
  return result;
}

function computeSubtreeStats(tree, rootId) {
  const rootKey = String(rootId);
  const visited = new Set([rootKey]);
  const order = [];
  const treeKids = new Map();

  if (tree.nodeMap.has(rootKey)) {
    const queue = [rootKey];
    for (let qi = 0; qi < queue.length; qi += 1) {
      const id = queue[qi];
      order.push(id);
      const kids = tree.childrenMap.get(id);
      if (kids && kids.length > 0) {
        const owned = [];
        for (let i = 0; i < kids.length; i += 1) {
          const kidId = String(kids[i].buyer_id);
          if (!visited.has(kidId) && tree.nodeMap.has(kidId)) {
            visited.add(kidId);
            owned.push(kidId);
            queue.push(kidId);
          }
        }
        if (owned.length > 0) treeKids.set(id, owned);
      }
    }
  }

  const stats = new Map();
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const id = order[i];
    const node = tree.nodeMap.get(id);
    const kind = classifyNode(node);
    let members = 1;
    let active = kind === 'active' ? 1 : 0;
    let pv = safeNumber(node.pv);
    let repurchase = safeNumber(node.repurchase_amt);

    const owned = treeKids.get(id);
    if (owned) {
      for (let j = 0; j < owned.length; j += 1) {
        const ks = stats.get(owned[j]);
        if (ks) {
          members += ks.members;
          active += ks.active;
          pv += ks.pv;
          repurchase += ks.repurchase;
        }
      }
    }

    stats.set(id, {
      members,
      active,
      pv: round2(pv),
      repurchase: round2(repurchase)
    });
  }

  return stats;
}

const statsCache = new WeakMap();
function computeSubtreeStatsCached(tree, rootId) {
  let bucket = statsCache.get(tree);
  if (!bucket) {
    bucket = new Map();
    statsCache.set(tree, bucket);
  }
  const key = String(rootId);
  const hit = bucket.get(key);
  if (hit) return hit;
  const result = computeSubtreeStats(tree, rootId);
  if (bucket.size >= 3) bucket.delete(bucket.keys().next().value);
  bucket.set(key, result);
  return result;
}

const searchIndexCache = new WeakMap();
function getSearchIndex(tree) {
  let index = searchIndexCache.get(tree);
  if (index) return index;
  index = [];
  for (const node of tree.nodeMap.values()) {
    const nameLower = node.name ? String(node.name).toLowerCase() : '';
    index.push({
      node,
      id: String(node.buyer_id),
      nameLower,
      compactName: nameLower ? nameLower.replace(/[^a-z0-9]/g, '') : ''
    });
  }
  searchIndexCache.set(tree, index);
  return index;
}

function prewarmTree(tree, rootId) {
  const steps = [
    () => getSearchIndex(tree),
    () => analyzeTreeCached(tree, rootId, { useStoredLegForHeads: true }),
    () => computeSubtreeStatsCached(tree, rootId)
  ];
  const run = (i) => {
    if (i >= steps.length) return;
    setImmediate(() => {
      try {
        steps[i]();
      } catch (err) {
        console.warn('[TREE PREWARM NOTICE]:', err.message);
      }
      run(i + 1);
    });
  };
  run(0);
}

// ---------------------------------------------------------------------------
// Historical Snapshot Reader & Available Months Filter (Current + Available Only)
// ---------------------------------------------------------------------------
async function getAvailableMonthKeys(rootId, historyRows = []) {
  const { currentKey } = getCurrentAndClosedMonthKeys();
  const keysWithData = new Set([currentKey]);

  for (const h of historyRows || []) {
    const k = cleanMonthKey(rowMonthKey(h));
    if (k && (safeNumber(h.total_pv ?? h.total_group_pv) > 0 || safeNumber(h.self_pv) > 0 || safeNumber(h.total_repurchase_amt) > 0)) {
      keysWithData.add(k);
    }
  }

  try {
    const snapDesc = await getSnapshotDesc();
    if (snapDesc && snapDesc.month_key) {
      const hasRootCol = Boolean(snapDesc.root_buyer_id);
      const rows = await select(
        `SELECT DISTINCT month_key
           FROM rcm_member_monthly_snapshots
          WHERE 1=1
            ${hasRootCol ? 'AND root_buyer_id = :rootId' : ''}
          ORDER BY month_key DESC
          LIMIT 24`,
        { rootId: Number(rootId) }
      ).catch(() => []);
      for (const r of rows) {
        const k = cleanMonthKey(r.month_key);
        if (k) keysWithData.add(k);
      }
    }
  } catch { /* ignore */ }

  return [...keysWithData].sort((a, b) => b.localeCompare(a));
}

async function loadHistoricalMonthData(rootId, monthKey) {
  const cleanKey = cleanMonthKey(monthKey);
  const dashedKey = dashedMonthKey(cleanKey);

  const histRows = await RcmMonthlyTurnoverHistory.findAll({
    where: { buyer_id: Number(rootId), year_month: [cleanKey, dashedKey] },
    raw: true
  }).catch(() => []);
  const summaryRow = histRows[0] || null;

  const snapCols = await getSnapshotDesc();
  const hasRootCol = Boolean(snapCols && snapCols.root_buyer_id);
  const orderCol = snapCols?.total_group_pv
    ? 'total_group_pv'
    : snapCols?.group_pv
      ? 'group_pv'
      : snapCols?.self_pv
        ? 'self_pv'
        : 'id';

  const snapRows = await select(
    `SELECT * FROM rcm_member_monthly_snapshots
     WHERE month_key IN (:cleanKey, :dashedKey)
       ${hasRootCol ? 'AND root_buyer_id = :rootId' : ''}
     ORDER BY \`${orderCol}\` DESC
     LIMIT 1000`,
    { cleanKey, dashedKey, rootId: Number(rootId) }
  ).catch(() => []);

  return { summaryRow, snapRows, monthKey: cleanKey };
}

async function buildSubtreeOverview({
  tree,
  focusId,
  rootId,
  historyMonths = 3,
  requestedMonthKey = '',
  liveSummary = null
}) {
  const focusNum = Number(focusId);
  const isRoot = focusNum === Number(rootId);
  const { currentKey, closedKey } = getCurrentAndClosedMonthKeys();
  const cleanRequestedMonth = cleanMonthKey(requestedMonthKey);
  const isViewingPastMonth = Boolean(cleanRequestedMonth && cleanRequestedMonth !== currentKey);

  const effectiveTree = isViewingPastMonth
    ? (await loadMonthAdjustedTree(rootId, cleanRequestedMonth)).tree
    : tree;

  const { rootNode, legs, members, memberById, totals } = analyzeTreeCached(effectiveTree, focusNum, { useStoredLegForHeads: isRoot });

  const now = new Date();
  let baseDate = now;
  if (/^\d{6}$/.test(cleanRequestedMonth)) {
    const y = parseInt(cleanRequestedMonth.slice(0, 4), 10);
    const m = parseInt(cleanRequestedMonth.slice(4, 6), 10);
    if (m >= 1 && m <= 12) baseDate = new Date(y, m - 1, 1);
  }
  const joinMonthsWindow = Math.max(historyMonths, 6);
  const joinCutoff = new Date(baseDate.getFullYear(), baseDate.getMonth() - (joinMonthsWindow - 1), 1);
  const joinEnd = new Date(baseDate.getFullYear(), baseDate.getMonth() + 1, 1);

  const headIds = legs.map((l) => l.head.buyer_id);

  const [historyRows, historicalSnapshot, identityMap, recentJoinMap] = await Promise.all([
    isRoot
      ? fetchTurnoverRows(focusNum, Math.max(historyMonths, 12)).catch(() => [])
      : Promise.resolve([]),
    isViewingPastMonth && isRoot
      ? loadHistoricalMonthData(rootId, cleanRequestedMonth).catch(() => null)
      : Promise.resolve(null),
    loadIdentities([focusNum, ...headIds]),
    loadRecentJoiningIdentities(joinCutoff, joinEnd)
  ]);

  const turnoverCurrent = isRoot ? (historyRows.find((h) => rowMonthKey(h) === currentKey) || null) : null;
  const turnoverClosed = isRoot ? (historyRows.find((h) => rowMonthKey(h) === closedKey) || null) : null;
  const closedSummary = historicalSnapshot?.summaryRow || null;

  const selfRepurchaseAmt = isViewingPastMonth
    ? firstPositive(closedSummary?.self_repurchase_amt, rootNode?.repurchase_amt)
    : (rootNode ? rootNode.repurchase_amt : 0);

  const selfPv = isViewingPastMonth
    ? firstPositive(closedSummary?.self_pv, rootNode?.self_pv)
    : firstPositive(turnoverCurrent?.self_pv, rootNode?.self_pv);

  const activeLive = (!isViewingPastMonth && isRoot && liveSummary?.exists) ? liveSummary : { exists: false };

  const totalPv = isViewingPastMonth
    ? firstPositive(closedSummary?.total_pv, closedSummary?.total_group_pv, rootNode?.total_group_pv, round2(totals.pv + selfPv))
    : firstPositive(
        activeLive.exists ? activeLive.macroPv : 0,
        turnoverCurrent?.total_pv,
        rootNode?.total_group_pv,
        totals.pv + selfPv
      );

  const totalTeamRepurchaseAmt = isViewingPastMonth
    ? firstPositive(closedSummary?.total_repurchase_amt, round2(totals.repurchase + selfRepurchaseAmt))
    : (activeLive.exists && activeLive.totals && activeLive.totals.amt > 0
        ? round2(activeLive.totals.amt)
        : round2(totals.repurchase + selfRepurchaseAmt));

  const rootIsActivePurchaser = Boolean(
    rootNode && !isNodeTerminatedStrict(rootNode) && (rootNode.pv > 0 || rootNode.repurchase_amt > 0 || selfPv > 0)
  );
  const treeActivePurchasers = totals.active + (rootIsActivePurchaser ? 1 : 0);

  const liveCounts = activeLive.exists && activeLive.counts ? activeLive.counts : null;
  const hasTreeData = totals.members > 0;

  // Keep Overview and Reports aligned with the traversed tree
  const effectiveTotalTeam = isViewingPastMonth
    ? firstPositive(closedSummary?.total_members, totals.members)
    : (hasTreeData ? totals.members : (liveCounts?.totalMembers || 0));

  const effectiveTerminated = isViewingPastMonth
    ? firstPositive(closedSummary?.terminated_members, totals.terminated)
    : (hasTreeData ? totals.terminated : (liveCounts?.terminatedMembers || 0));

  const effectiveActive = isViewingPastMonth
    ? firstPositive(closedSummary?.active_members, treeActivePurchasers)
    : treeActivePurchasers;

  const effectiveInactive = isViewingPastMonth
    ? safeNumber(closedSummary?.inactive_members, totals.inactive)
    : (hasTreeData ? totals.inactive : Math.max(0, effectiveTotalTeam - effectiveTerminated - totals.active));

  const identity = identityMap.get(focusNum) || {};

  const directLegs = legs.map((leg, idx) => {
    const head = leg.head;
    const legIdentity = identityMap.get(head.buyer_id) || {};
    const turnoverLegPv = isViewingPastMonth
      ? (isRoot ? (idx === 0 ? safeNumber(closedSummary?.leg_a_pv) : idx === 1 ? safeNumber(closedSummary?.leg_b_pv) : 0) : 0)
      : (isRoot
          ? (idx === 0 ? safeNumber(turnoverCurrent?.leg_a_pv) : idx === 1 ? safeNumber(turnoverCurrent?.leg_b_pv) : 0)
          : 0);
    const officialPv = isViewingPastMonth
      ? round2(Math.max(turnoverLegPv, safeNumber(head.total_group_pv), round2(leg.pv)))
      : round2(firstPositive(head.total_group_pv, turnoverLegPv, leg.pv));
    const liveLeg = activeLive.exists ? (activeLive.legs || []).find((l) => l.leg === leg.letter) : null;
    const legRepurchase = isViewingPastMonth
      ? round2(leg.repurchase)
      : (liveLeg && liveLeg.amt > 0 ? round2(liveLeg.amt) : round2(leg.repurchase));
    const legActivePurchasers = leg.active;
    if (!isValidDisplayName(legIdentity.name) && isValidDisplayName(head.name)) {
      scheduleIdentityNameHeal(head.buyer_id, head.name);
    }
    const name = pickValidName(legIdentity.name, head.name) || `Associate #${head.buyer_id}`;

    return {
      distno: head.buyer_id,
      buyer_id: head.buyer_id,
      head_id: head.buyer_id,
      name,
      head_name: name,
      leg: leg.letter,
      leg_type: `Leg ${leg.letter}`,
      photo_url: pickPhoto(legIdentity),
      highest_pin: pickPin(legIdentity),
      pv: officialPv,
      subtree_pv: officialPv,
      total_leg_subtree_pv: officialPv,
      crawled_pv: round2(leg.pv),
      repurchase_amt: legRepurchase,
      total_leg_repurchase_amt: legRepurchase,
      subtree_repurchase_amt: legRepurchase,
      total_members: leg.members,
      active_members: legActivePurchasers,
      active_purchasers: legActivePurchasers,
      inactive_members: leg.inactive,
      terminated_members: leg.terminated,
      status: head.status,
      has_children: (effectiveTree.childrenMap.get(String(head.buyer_id)) || []).length > 0
    };
  });

  const memberIdentities = new Map(recentJoinMap);
  const candidateIds = new Set();
  if (effectiveTree.joinIndex) {
    for (let i = 0; i < joinMonthsWindow; i += 1) {
      const d = new Date(baseDate.getFullYear(), baseDate.getMonth() - i, 1);
      const ids = effectiveTree.joinIndex.get(monthKeyOf(d));
      if (ids) for (const id of ids) candidateIds.add(id);
    }
    memberIdentities.forEach((_, id) => candidateIds.add(id));
  } else {
    members.forEach((m) => candidateIds.add(m.buyer_id));
  }

  const discoveredIds = [];
  candidateIds.forEach((id) => {
    const n = memberById.get(id);
    if (n && Number(n.is_baseline ?? 1) === 0 && n.discovered_at && !memberIdentities.has(id)) discoveredIds.push(id);
  });
  if (discoveredIds.length > 0) {
    const extraDisc = await withTimeout(loadIdentities(discoveredIds), 4000, new Map());
    extraDisc.forEach((v, k) => memberIdentities.set(k, v));
  }

  const joinRecords = [];
  candidateIds.forEach((id) => {
    const node = memberById.get(id);
    if (!node) return;
    const mId = memberIdentities.get(node.buyer_id) || {};
    const joinInfo = resolveEffectiveJoinDate(mId, node);
    if (!joinInfo) return;
    joinRecords.push({
      buyer_id: node.buyer_id,
      name: pickValidName(mId.name, node.name) || `Associate #${node.buyer_id}`,
      join_date: formatDateOnly(joinInfo.date),
      joinDateObj: joinInfo.date,
      monthKey: monthKeyOf(joinInfo.date),
      leg_letter: node.leg_letter,
      leg_type: node.leg_type,
      sponsor_id: firstDefined(mId.sponsor_id, node.sponsor_id, node.parent_id) || null,
      proposer_id: firstDefined(mId.proposer_id, node.proposer_id) || null,
      mobile_no: pickMobile(mId) || null,
      self_pv: node.self_pv,
      current_pv: node.pv,
      repurchase_amt: node.repurchase_amt,
      status: node.status
    });
  });

  joinRecords.sort((a, b) => String(b.join_date).localeCompare(String(a.join_date)) || b.buyer_id - a.buyer_id);

  const joiningHistoryByMonth = [];
  for (let i = 0; i < joinMonthsWindow; i += 1) {
    const d = new Date(baseDate.getFullYear(), baseDate.getMonth() - i, 1);
    const key = monthKeyOf(d);
    const label = monthLabelOf(d);
    const matched = joinRecords.filter((r) => r.monthKey === key);
    const byLeg = {};
    for (const l of directLegs) {
      byLeg[l.leg] = matched.filter((r) => r.leg_letter === l.leg).length;
    }
    joiningHistoryByMonth.push({
      monthKey: key,
      monthLabel: label,
      totalJoinings: matched.length,
      byLeg,
      joinings: matched.map(({ joinDateObj, monthKey, ...rest }) => rest)
    });
  }

  const availKeysSet = new Set(isRoot ? await getAvailableMonthKeys(rootId, historyRows) : [currentKey]);
  availKeysSet.add(currentKey);

  const monthlyHistory = [];
  for (let i = 0; i < historyMonths; i += 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const key = monthKeyOf(d);
    if (i > 0 && !availKeysSet.has(key)) continue;
    const hist = i === 0 ? turnoverCurrent : historyRows.find((h) => rowMonthKey(h) === key) || null;
    const monthJoinBucket = joiningHistoryByMonth.find((j) => j.monthKey === key);
    monthlyHistory.push({
      monthKey: key,
      monthLabel: monthLabelOf(d),
      isCurrent: i === 0,
      hasData: i === 0 || availKeysSet.has(key),
      totalPv: i === 0 ? totalPv : (hist ? safeNumber(hist.total_pv ?? hist.total_group_pv) : null),
      selfPv: i === 0 ? selfPv : (hist ? safeNumber(hist.self_pv) : null),
      selfRepurchaseAmt: i === 0 ? round2(selfRepurchaseAmt) : (hist && hist.self_repurchase_amt !== undefined ? round2(hist.self_repurchase_amt) : null),
      legAPv: i === 0 ? (directLegs[0]?.pv ?? 0) : (hist ? safeNumber(hist.leg_a_pv) : null),
      legBPv: i === 0 ? (directLegs[1]?.pv ?? 0) : (hist ? safeNumber(hist.leg_b_pv) : null),
      newJoiningsCount: monthJoinBucket ? monthJoinBucket.totalJoinings : 0
    });
  }

  const officialPin = pickPin(identity);
  const profilePic = pickPhoto(identity);
  if (!isValidDisplayName(identity.name) && isValidDisplayName(rootNode?.name)) {
    scheduleIdentityNameHeal(focusNum, rootNode.name);
  }
  const displayName = pickValidName(identity.name, rootNode?.name) || `Associate #${focusNum}`;

  return {
    buyerId: focusNum,
    buyer_id: focusNum,
    isRoot,
    name: displayName,
    associateName: displayName,
    pinLevel: officialPin,
    currPin: identity.curr_pin || null,
    maxPin: identity.max_pin || identity.highest_pin || null,
    curr_pin: identity.curr_pin || null,
    max_pin: identity.max_pin || identity.highest_pin || null,
    highest_pin: officialPin,
    photo_url: profilePic,
    photoUrl: profilePic,
    synced: Boolean(rootNode || turnoverCurrent || activeLive.exists || closedSummary),
    treeTruncated: Boolean(effectiveTree.truncated),
    isViewingPastMonth,
    selectedMonthKey: isViewingPastMonth ? cleanRequestedMonth : currentKey,
    availableMonthKeys: [...availKeysSet].sort((a, b) => b.localeCompare(a)),
    historicalSnapshot,
    total_pv: totalPv,
    totalPv,
    self_pv: selfPv,
    selfPv,
    self_repurchase_amt: round2(selfRepurchaseAmt),
    selfRepurchaseAmt: round2(selfRepurchaseAmt),
    total_repurchase_amt: totalTeamRepurchaseAmt,
    total_team_repurchase_amt: totalTeamRepurchaseAmt,
    totalTeamRepurchaseAmt,
    total_network_turnover: totalTeamRepurchaseAmt,
    totalNetworkTurnover: totalTeamRepurchaseAmt,
    closed_month_pv: turnoverClosed ? safeNumber(turnoverClosed.total_pv ?? turnoverClosed.total_group_pv) : null,
    closed_self_pv: turnoverClosed ? safeNumber(turnoverClosed.self_pv) : null,
    total_team: effectiveTotalTeam,
    active_purchasers: effectiveActive,
    self_purchased: rootIsActivePurchaser,
    active_purchasers_by_leg: directLegs.map((l) => ({
      leg: l.leg,
      leg_type: l.leg_type,
      head_id: l.head_id,
      head_name: l.head_name,
      active_purchasers: l.active_purchasers ?? l.active_members ?? 0,
      pv: l.pv
    })),
    inactive_members: effectiveInactive,
    terminated_members: effectiveTerminated,
    new_joinings_count: joiningHistoryByMonth[0]?.totalJoinings || 0,
    identity: {
      buyer_id: focusNum,
      name: displayName,
      curr_pin: identity.curr_pin || null,
      max_pin: identity.max_pin || identity.highest_pin || null,
      highest_pin: officialPin,
      pinLevel: officialPin,
      kyc_status: identity.kyc_status || rootNode?.kyc_status || (rootNode && isNodeTerminatedStrict(rootNode) ? 'Terminated' : null),
      photo_url: profilePic,
      photoUrl: profilePic,
      mobile: pickMobile(identity),
      join_date: identity.join_date || null,
      district: identity.district || null,
      state: identity.state || null
    },
    totals: {
      totalMembers: effectiveTotalTeam,
      active: effectiveActive,
      inactive: effectiveInactive,
      terminated: effectiveTerminated,
      zeroPv: effectiveInactive,
      totalPv,
      selfPv,
      totalRepurchaseAmt: totalTeamRepurchaseAmt,
      totalNetworkTurnover: totalTeamRepurchaseAmt,
      activePurchasers: effectiveActive,
      newJoinings: joiningHistoryByMonth[0]?.totalJoinings || 0
    },
    directLegs,
    legs: directLegs,
    monthlyHistory,
    joiningHistoryByMonth,
    crawl: getCrawlStatusSafe(rootId),
    live: activeLive,
    liveState: activeLive.exists ? activeLive.state : 'CACHED'
  };
}

// ---------------------------------------------------------------------------
// Direct SQL for fresh single-parent reads (with accurate children_count + past month support)
// ---------------------------------------------------------------------------
async function fetchChildrenRows(parentId, requestedMonthKey = '') {
  const { currentKey } = getCurrentAndClosedMonthKeys();
  const cleanKey = cleanMonthKey(requestedMonthKey);
  const isPastMonth = Boolean(cleanKey && cleanKey !== currentKey);

  const cols = columnSql(await getNodeColumns());
  const rows = await select(`SELECT ${cols} FROM rcm_downline_nodes WHERE parent_id = :parentId`, {
    parentId: String(parentId)
  });
  let nodes = rows.map((r) => normalizeNode(r, 0));

  if (isPastMonth && nodes.length > 0) {
    const snapMap = await loadSnapshotMapForIds(nodes.map((n) => n.buyer_id), cleanKey);
    nodes = nodes.map((n) => overlaySnapshot(n, snapMap.get(n.buyer_id) || null));
  }

  nodes.sort((a, b) => b.self_pv - a.self_pv || b.total_group_pv - a.total_group_pv || a.buyer_id - b.buyer_id);

  const childCounts = new Map();
  const ids = nodes.map((n) => n.buyer_id);
  const idParts = chunk(ids, 500);
  for (let i = 0; i < idParts.length; i += 4) {
    const results = await Promise.all(
      idParts.slice(i, i + 4).map((part) =>
        select(
          'SELECT parent_id, COUNT(*) AS cnt FROM rcm_downline_nodes WHERE parent_id IN (:ids) GROUP BY parent_id',
          { ids: part.map(String) }
        )
      )
    );
    for (const kidRows of results) {
      kidRows.forEach((r) => childCounts.set(Number(r.parent_id), Number(r.cnt) || 0));
    }
  }

  return nodes.map((n) => {
    const actualCount = Math.max(childCounts.get(n.buyer_id) || 0, n.children_count || 0);
    return { ...n, children_count: actualCount, has_children: actualCount > 0 };
  });
}

function formatNode(node, identity = {}) {
  return {
    id: node.buyer_id,
    buyer_id: node.buyer_id,
    parent_id: node.parent_id,
    name: pickValidName(identity.name, node.name) || `Associate #${node.buyer_id}`,
    photo_url: pickPhoto(identity),
    curr_pin: identity.curr_pin || identity.pin || 'ASSOCIATE BUYER',
    max_pin: identity.max_pin || identity.highest_pin || 'ASSOCIATE BUYER',
    highest_pin: identity.highest_pin || 'ASSOCIATE BUYER',
    kyc_status: node.kyc_status || identity.kyc_status || (isNodeTerminatedStrict(node, identity) ? 'Terminated' : null),
    join_date: identity.join_date || node.join_date || null,
    mobile_no: pickMobile(identity) || null,
    district: identity.district || null,
    state: identity.state || null,
    leg_type: node.leg_type || null,
    sponsor_id: firstDefined(identity.sponsor_id, node.sponsor_id, node.parent_id) || null,
    sponsor_name: firstDefined(identity.sponsor_name, node.sponsor_name) || null,
    proposer_id: firstDefined(identity.proposer_id, node.proposer_id) || null,
    proposer_name: firstDefined(identity.proposer_name, node.proposer_name) || null,
    status: Number(node.status),
    statusLabel: isNodeTerminatedStrict(node, identity) ? 'TERMINATED' : 'ACTIVE',
    self_pv: round2(node.self_pv),
    current_pv: round2(node.self_pv),
    repurchase_amt: round2(node.repurchase_amt),
    total_group_pv: round2(node.total_group_pv),
    children_count: node.children_count,
    direct_referrals: node.children_count,
    has_children: Boolean(node.has_children) || node.children_count > 0,
    level: node.level
  };
}

// ---------------------------------------------------------------------------
// Turnover history helpers
// ---------------------------------------------------------------------------
const rowMonthKey = (row) => String(row.month_key || row.year_month || '').replace('-', '');

async function fetchTurnoverRows(buyerId, limit = 12) {
  const attrs = RcmMonthlyTurnoverHistory.rawAttributes || {};
  const orderCol = attrs.year_month ? 'year_month' : attrs.month_key ? 'month_key' : null;
  const order = [];
  if (orderCol) order.push([orderCol, 'DESC']);
  if (attrs.updated_at) order.push(['updated_at', 'DESC']);
  if (attrs.id) order.push(['id', 'DESC']);

  const rawRows = await RcmMonthlyTurnoverHistory.findAll({
    where: { buyer_id: buyerId },
    ...(order.length ? { order } : {}),
    limit: Math.max(limit * 4, 48),
    raw: true
  });

  const seen = new Set();
  const deduped = [];
  for (const row of rawRows) {
    const key = rowMonthKey(row);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    deduped.push(row);
    if (deduped.length >= limit) break;
  }
  return deduped;
}

// ---------------------------------------------------------------------------
// POST /sync (Live Credential Verify + Ready Tree Fast Sync OR 24h Queue)
// ---------------------------------------------------------------------------
exports.syncLifelines = async (req, res) => {
  try {
    setNoStore(res);
    const rawId = req.body?.buyerId || req.body?.buyer_id || req.body?.dist_no || req.body?.distNo || req.body?.rcmId || req.body?.id;
    const password = req.body?.password || req.body?.rcmPassword || req.body?.pass;
    const userEmail = String(req.body?.email || req.body?.userEmail || req.user?.email || '').trim();
    const buyerId = safeNumber(rawId, 0);

    if (!/^\d{6,10}$/.test(String(buyerId)) || !password) {
      return sendSafe(res, 400, { success: false, message: 'Valid buyerId and password are required.' });
    }

    const idKey = `sync:id:${buyerId}`;
    if (!allowAttempt(idKey, 8, 60 * 1000)) {
      return sendSafe(res, 429, { success: false, message: 'Too many login attempts for this ID. Please wait a minute and retry.' });
    }

    const session = createRcmSession({
      buyerId,
      password,
      options: { timeout: 20000, requestDelayMin: 250, requestDelayMax: 400, maxRetries: 2, retryBackoffMs: 500 }
    });

    emitProgress('LIFELINES_SYNC_PROGRESS', {
      buyerId, status: 'starting', percent: 15, isComplete: false,
      message: 'Connecting and fetching live metrics...'
    });

    try {
      await session.login();
    } catch (loginErr) {
      const msg = String(loginErr?.message || '');
      const isCredentialError = /password|credential|invalid|incorrect|login failed|unauthori/i.test(msg);
      emitProgress('LIFELINES_SYNC_PROGRESS', { buyerId, status: 'error', isComplete: true, message: 'Login failed.' });
      return sendSafe(res, isCredentialError ? 401 : 502, {
        success: false,
        message: isCredentialError ? 'Invalid Buyer ID or password.' : 'Portal is not reachable right now. Please retry.'
      });
    }

    clearAttempts(idKey);
    await persistSessionSafely(buyerId, session);
    const token = issueToken(buyerId);

    let macroInfo = {};
    try {
      macroInfo = (await fetchMacroSafe(session, buyerId)) || {};
    } catch (macroErr) {
      console.warn('[MACRO FETCH FALLBACK]:', macroErr.message);
    }

    const existingNodeRows = await select(
      'SELECT buyer_id FROM rcm_downline_nodes WHERE buyer_id = :buyerId OR parent_id = :buyerId LIMIT 1',
      { buyerId }
    ).catch(() => []);
    const hasExistingTree = existingNodeRows.length > 0;
    const autoBuildOnLive = process.env.AUTO_BUILD_ON_LIVE === 'true';

    if (!hasExistingTree && !autoBuildOnLive && LifelineBuildRequest) {
      const existingReq = await LifelineBuildRequest.findOne({ where: { buyer_id: buyerId } }).catch(() => null);
      if (!existingReq || existingReq.status !== 'READY') {
        const encryptedPassword = encryptSecret(password);
        const assocName = macroInfo.associateName || macroInfo.identity?.name || `Associate #${buyerId}`;
        const targetEmail = userEmail || existingReq?.user_email || SENDER_EMAIL;

        await LifelineBuildRequest.upsert({
          buyer_id: buyerId,
          associate_name: assocName,
          user_id: req.user?.id || null,
          user_email: targetEmail,
          encrypted_password: encryptedPassword,
          status: existingReq?.status === 'BUILDING' ? 'BUILDING' : 'PENDING_BUILD',
          requested_at: existingReq?.requested_at || new Date()
        }).catch((err) => console.warn('[BUILD QUEUE UPSERT WARN]:', err.message));

        return sendSafe(res, 200, {
          success: true,
          pendingBuild: true,
          status: 'PENDING_BUILD',
          setupEtaHours: 24,
          message: 'Your Lifeline setup is in progress and will be ready within 24 hours. We will notify you via email once completed.',
          token,
          lifelinesToken: token,
          buyerId,
          identity: macroInfo?.identity || { buyer_id: buyerId }
        });
      }
    }

    sendSafe(res, 200, {
      success: true,
      pendingBuild: false,
      status: 'READY',
      message: 'Instant macro overview unlocked.',
      token,
      lifelinesToken: token,
      buyerId,
      identity: macroInfo?.identity || { buyer_id: buyerId },
      macroData: {
        buyer_id: buyerId,
        name: macroInfo.associateName || macroInfo.identity?.name || '',
        curr_pin: macroInfo.currPin || macroInfo.identity?.curr_pin || '',
        max_pin: macroInfo.maxPin || macroInfo.identity?.highest_pin || '',
        photo_url: macroInfo.photoUrl || macroInfo.identity?.photo_url || '',
        kyc_status: macroInfo.kycStatus || macroInfo.identity?.kyc_status || '',
        join_date: macroInfo.joinDate || macroInfo.identity?.join_date || '',
        total_pv: firstDefined(macroInfo.totalPv, macroInfo.total_pv, 0),
        self_pv: firstDefined(macroInfo.selfPv, macroInfo.self_pv, 0),
        closed_month_pv: macroInfo.closedMonthPv ?? null,
        closed_self_pv: macroInfo.closedSelfPv ?? null,
        directLegs: macroInfo.directLegs || macroInfo.legs || []
      }
    });

    triggerBackgroundDeltaCrawl(session, buyerId, macroInfo);
    return undefined;
  } catch (error) {
    console.error('Error in syncLifelines:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Lifelines sync failed.' });
  }
};

// ---------------------------------------------------------------------------
// Build Queue & Admin Endpoints
// ---------------------------------------------------------------------------
exports.requestLifelineBuild = async (req, res) => {
  try {
    setNoStore(res);
    const buyerId = safeNumber(req.body?.buyerId || req.body?.buyer_id, 0);
    const email = String(req.body?.email || req.user?.email || '').trim();
    const associateName = String(req.body?.associateName || req.body?.name || '').trim() || `Associate #${buyerId}`;
    const password = req.body?.password || '';

    if (!/^\d{6,10}$/.test(String(buyerId))) {
      return sendSafe(res, 400, { success: false, message: 'Valid buyerId is required.' });
    }
    if (!email) {
      return sendSafe(res, 400, { success: false, message: 'Email address is required for notification.' });
    }
    if (!LifelineBuildRequest) {
      return sendSafe(res, 500, { success: false, message: 'Build queue model unavailable.' });
    }

    const payload = {
      buyer_id: buyerId,
      associate_name: associateName,
      user_id: req.user?.id || null,
      user_email: email,
      status: 'PENDING_BUILD',
      requested_at: new Date()
    };
    if (password) {
      payload.encrypted_password = encryptSecret(password);
    }

    await LifelineBuildRequest.upsert(payload);
    return sendSafe(res, 200, {
      success: true,
      status: 'PENDING_BUILD',
      setupEtaHours: 24,
      message: 'Your Lifeline setup is in progress and will be ready within 24 hours. We will notify you via email once completed.'
    });
  } catch (err) {
    console.error('Error in requestLifelineBuild:', err.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to submit Lifeline setup request.' });
  }
};

exports.getBuildRequestStatus = async (req, res) => {
  try {
    setNoStore(res);
    const buyerId = safeNumber(req.params.buyerId || req.query.buyerId, 0);
    if (!buyerId || !LifelineBuildRequest) {
      return sendSafe(res, 200, { success: true, status: 'UNKNOWN' });
    }
    const row = await LifelineBuildRequest.findOne({
      where: { buyer_id: buyerId },
      attributes: ['id', 'buyer_id', 'associate_name', 'user_email', 'status', 'requested_at', 'completed_at', 'notified_at'],
      raw: true
    });
    return sendSafe(res, 200, { success: true, data: row || null, status: row?.status || 'NOT_REQUESTED' });
  } catch (err) {
    return sendSafe(res, 500, { success: false, message: 'Failed to check build request status.' });
  }
};

exports.getAdminBuildRequests = async (req, res) => {
  try {
    setNoStore(res);
    if (!LifelineBuildRequest) return sendSafe(res, 200, { success: true, data: [] });
    const statusFilter = String(req.query.status || '').trim();
    const where = statusFilter ? { status: statusFilter } : {};
    const rows = await LifelineBuildRequest.findAll({
      where,
      order: [['requested_at', 'DESC']],
      limit: 200,
      raw: true
    });
    return sendSafe(res, 200, { success: true, data: rows });
  } catch (err) {
    return sendSafe(res, 500, { success: false, message: 'Failed to load build requests.' });
  }
};

exports.markBuildReadyAndNotify = async (req, res) => {
  try {
    setNoStore(res);
    const id = req.params.id;
    const buyerIdParam = safeNumber(req.body?.buyerId || req.body?.buyer_id, 0);
    if (!LifelineBuildRequest) {
      return sendSafe(res, 500, { success: false, message: 'Build queue model unavailable.' });
    }

    const record = id
      ? await LifelineBuildRequest.findByPk(id)
      : await LifelineBuildRequest.findOne({ where: { buyer_id: buyerIdParam } });

    if (!record) {
      return sendSafe(res, 404, { success: false, message: 'Build request not found.' });
    }

    const now = new Date();
    const mailRes = await sendLifelineReadyEmail(record.user_email, {
      buyerId: record.buyer_id,
      associateName: record.associate_name
    });

    await record.update({
      status: 'READY',
      encrypted_password: null,
      completed_at: now,
      notified_at: mailRes.sent ? now : record.notified_at
    });

    invalidateTree(record.buyer_id);

    return sendSafe(res, 200, {
      success: true,
      message: mailRes.sent
        ? 'Lifeline marked READY, password wiped, and email sent.'
        : 'Lifeline marked READY and password wiped (email queued/check SMTP config).',
      mail: mailRes,
      data: {
        id: record.id,
        buyer_id: record.buyer_id,
        status: record.status,
        completed_at: record.completed_at,
        notified_at: record.notified_at
      }
    });
  } catch (err) {
    console.error('Error in markBuildReadyAndNotify:', err.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to mark build ready.' });
  }
};

exports.triggerClosingSnapshotAdmin = async (req, res) => {
  try {
    setNoStore(res);
    const monthKey = req.body?.monthKey || req.query?.monthKey || null;
    const result = await runMonthEndClosingJob({
      monthKeyOverride: monthKey,
      skipLiveRefresh: true,
      reason: 'admin-manual-trigger'
    });
    invalidateTree();
    return sendSafe(res, 200, { success: true, data: result });
  } catch (err) {
    return sendSafe(res, 500, { success: false, message: 'Closing snapshot failed.' });
  }
};

// ---------------------------------------------------------------------------
// GET /live-check/:buyerId
// ---------------------------------------------------------------------------
exports.liveCheckLifelines = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const now = new Date();
    const month = now.getMonth() + 1;
    const year = now.getFullYear();
    const monthKey = `${year}${String(month).padStart(2, '0')}`;
    const yearMonth = `${year}-${String(month).padStart(2, '0')}`;

    const session = await retrieveSessionSafely(rootId);
    if (!session) {
      return sendSafe(res, 200, {
        success: true, hasSession: false, sessionExpired: true, pvChanged: false, deltaTriggered: false
      });
    }

    if (typeof session.isAuthenticated === 'function') {
      const authed = await Promise.race([
        Promise.resolve(session.isAuthenticated()).catch(() => true),
        new Promise((resolve) => setTimeout(() => resolve(true), 2500))
      ]);
      if (!authed) {
        removeSessionSafely(rootId);
        return sendSafe(res, 200, {
          success: true, hasSession: false, sessionExpired: true, pvChanged: false, deltaTriggered: false
        });
      }
    }

    let pvSnap = { ok: false };
    if (typeof rcmGroupScraper.fetchPvOnlyFull === 'function') {
      pvSnap = await Promise.race([
        Promise.resolve(rcmGroupScraper.fetchPvOnlyFull(session, rootId, month, year)).catch(() => ({ ok: false })),
        new Promise((resolve) => setTimeout(() => resolve({ ok: false, timeout: true }), 4500))
      ]);
    }

    if (!pvSnap.ok) {
      return sendSafe(res, 200, {
        success: true, hasSession: true, sessionExpired: false, liveCheckSkipped: true, pvChanged: false, deltaTriggered: false
      });
    }

    const livePv = round2(pvSnap.groupPv || 0);
    const liveSelfPv = round2(pvSnap.selfPv || 0);

    let prevMacroPv = 0;
    let prevProcessedPv = 0;
    let prevState = '';
    if (sequelize) {
      const stRows = await select(
        'SELECT state, macro_pv, processed_pv FROM rcm_sync_state WHERE owner_id = :owner AND month_key = :monthKey LIMIT 1',
        { owner: Number(rootId), monthKey }
      ).catch(() => []);
      if (stRows[0]) {
        prevState = String(stRows[0].state || '');
        prevMacroPv = round2(stRows[0].macro_pv || 0);
        prevProcessedPv = round2(stRows[0].processed_pv || 0);
      }
    }

    const pvChanged = livePv > 0 && Math.abs(livePv - prevMacroPv) > 0.05;
    const hasGap = livePv > 0 && (prevState !== 'VERIFIED' || Math.abs(livePv - prevProcessedPv) > 0.05);

    if (livePv > 0 && sequelize) {
      await sequelize.query(
        `UPDATE rcm_sync_state
            SET macro_pv = :macroPv,
                residual_pv = GREATEST(0, ROUND(:macroPv - processed_pv, 2)),
                state = IF(ABS(:macroPv - processed_pv) > 0.05, 'BOUNDED', state),
                updated_at = :now
          WHERE owner_id = :owner AND month_key = :monthKey`,
        { replacements: { macroPv: livePv, now: new Date(), owner: Number(rootId), monthKey } }
      ).catch(() => {});

      if (RcmMonthlyTurnoverHistory) {
        const attrs = RcmMonthlyTurnoverHistory.rawAttributes || {};
        const monthCol = attrs.year_month ? 'year_month' : attrs.month_key ? 'month_key' : null;
        if (monthCol) {
          const monthVal = monthCol === 'year_month' ? yearMonth : monthKey;
          const hist = await RcmMonthlyTurnoverHistory.findOne({
            where: { buyer_id: Number(rootId), [monthCol]: monthVal }
          }).catch(() => null);
          if (hist) {
            await hist.update({
              total_pv: livePv,
              ...(liveSelfPv > 0 ? { self_pv: liveSelfPv } : {}),
              updated_at: new Date()
            }).catch(() => {});
          }
        }
      }
    }

    let deltaTriggered = false;
    if (pvChanged || hasGap) {
      deltaTriggered = triggerBackgroundDeltaCrawl(session, rootId, { totalPv: livePv, selfPv: liveSelfPv });
    }

    return sendSafe(res, 200, {
      success: true,
      hasSession: true,
      sessionExpired: false,
      totalPv: livePv,
      selfPv: liveSelfPv,
      pvChanged,
      hasGap,
      deltaTriggered,
      checkedAt: new Date().toISOString()
    });
  } catch (error) {
    console.warn('Error in liveCheckLifelines:', error.message);
    return sendSafe(res, 200, {
      success: true, hasSession: true, sessionExpired: false, pvChanged: false, deltaTriggered: false
    });
  }
};

exports.logoutLifelines = async (req, res) => {
  try {
    setNoStore(res);
    if (req.lifelinesRoot) {
      removeSessionSafely(req.lifelinesRoot);
      treeCache.delete(String(req.lifelinesRoot));
      invalidateResponseCache(req.lifelinesRoot);
    }
    revokeToken(req.lifelinesToken);
  } catch (err) {
    console.warn('Error in logoutLifelines:', err.message);
  }
  return sendSafe(res, 200, { success: true });
};

exports.getSyncStatus = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;
    return sendSafe(res, 200, {
      success: true,
      data: {
        crawl: getCrawlStatusSafe(rootId),
        hasSession: Boolean(await retrieveSessionSafely(rootId))
      }
    });
  } catch (err) {
    return sendSafe(res, 200, { success: true, data: { crawl: { running: false, count: 0 }, hasSession: false } });
  }
};

// ---------------------------------------------------------------------------
// GET /overview/:buyerId
// ---------------------------------------------------------------------------
exports.getLifelinesOverview = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const historyMonths = Math.min(Math.max(Math.floor(safeNumber(req.query.months, 3)), 1), 12);
    const requestedMonthKey = String(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key || '').trim();
    const targetMemberId = safeNumber(req.query.memberId || req.query.targetBuyerId, rootId) || rootId;

    const { currentKey } = getCurrentAndClosedMonthKeys();
    const cleanReq = cleanMonthKey(requestedMonthKey);
    const isPastReq = Boolean(cleanReq && cleanReq !== currentKey);

    const forceRefresh = isForceRefreshReq(req);
    const [tree, liveSummary] = await Promise.all([
      loadTree(rootId, { fresh: forceRefresh }),
      (async () => {
        if (isPastReq) return { exists: false };
        try {
          if (activeView && typeof activeView.getSummary === 'function') {
            return await withTimeout(activeView.getSummary(rootId, currentKey), 4000, { exists: false });
          }
        } catch (err) {
          console.warn('[ACTIVE VIEW LOAD NOTICE]:', err.message);
        }
        return { exists: false };
      })()
    ]);

    if (res.headersSent || res.writableEnded) return undefined;

    if (targetMemberId !== rootId && !(await isInSubtree(rootId, targetMemberId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }

    const overviewData = await buildSubtreeOverview({
      tree,
      focusId: targetMemberId,
      rootId,
      historyMonths,
      requestedMonthKey,
      liveSummary
    });

    return sendSafe(res, 200, { success: true, data: overviewData });
  } catch (error) {
    console.error('Error in getLifelinesOverview:', error.message);
    return sendSafe(res, 500, { success: false, code: 'OVERVIEW_FAILED', message: 'Could not build the overview. Please retry.' });
  }
};

// ---------------------------------------------------------------------------
// GET /member-overview/:buyerId
// ---------------------------------------------------------------------------
exports.getMemberOverview = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.query.rootBuyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const memberId = safeNumber(req.params.buyerId || req.query.memberId, rootId) || rootId;
    const historyMonths = Math.min(Math.max(Math.floor(safeNumber(req.query.months, 6)), 1), 12);
    const requestedMonthKey = String(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key || '').trim();
    const forceRefresh = isForceRefreshReq(req);

    if (!(await isInSubtree(rootId, memberId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }

    const { tree } = await loadMonthAdjustedTree(rootId, requestedMonthKey, { fresh: forceRefresh });
    const data = await buildSubtreeOverview({
      tree,
      focusId: memberId,
      rootId,
      historyMonths,
      requestedMonthKey
    });

    return sendSafe(res, 200, { success: true, data });
  } catch (error) {
    console.error('Error in getMemberOverview:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to load member overview.' });
  }
};

// ---------------------------------------------------------------------------
// GET /tree-children  |  GET /children/:buyerId  (Supports ?monthKey=YYYYMM)
// ---------------------------------------------------------------------------
exports.getLifelinesChildren = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId || req.query.rootBuyerId);
    if (!rootId) return undefined;
    const parentId = safeNumber(req.query.parentId || req.query.parent_id, rootId) || rootId;
    const requestedMonthKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    const { currentKey } = getCurrentAndClosedMonthKeys();
    const isViewingPastMonth = Boolean(requestedMonthKey && requestedMonthKey !== currentKey);

    if (!(await isInSubtree(rootId, parentId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }

    let rows = await fetchChildrenRows(parentId, requestedMonthKey);
    let hasSession = null;
    const _liveChildCache = global.__liveChildFetchedAt || (global.__liveChildFetchedAt = new Map());
    const _childCacheKey = `${rootId}:${parentId}`;
    const _lastLiveChildAt = _liveChildCache.get(_childCacheKey) || 0;
    const _shouldLiveRefreshKids = !isViewingPastMonth && (rows.length === 0 || isForceRefreshReq(req) || (Date.now() - _lastLiveChildAt > 45 * 1000));
    if (_shouldLiveRefreshKids) {
      hasSession = Boolean(await retrieveSessionSafely(rootId));
      if (hasSession) {
        try {
          const result = await Promise.race([
            fetchChildrenOnDemandSafe(rootId, parentId),
            new Promise((resolve) => setTimeout(() => resolve({ fetched: false, count: 0 }), 5500))
          ]);
          if (result?.fetched && result.count > 0) {
            rows = await fetchChildrenRows(parentId, requestedMonthKey);
            invalidateTree(rootId);
          }
        } catch { /* ignore slow portal */ }
      }
    }

    const identities = await loadIdentities(rows.map((n) => n.buyer_id));
    const data = rows.map((node) => formatNode(node, identities.get(node.buyer_id)));

    if (hasSession === null) hasSession = Boolean(await retrieveSessionSafely(rootId));

    return sendSafe(res, 200, {
      success: true,
      data,
      meta: {
        parentId,
        selectedMonthKey: isViewingPastMonth ? requestedMonthKey : currentKey,
        isViewingPastMonth,
        crawlRunning: Boolean(getCrawlStatusSafe(rootId)?.running),
        hasSession
      }
    });
  } catch (error) {
    console.warn('Error in getLifelinesChildren:', error.message);
    return sendSafe(res, 200, { success: true, data: [], warning: 'Could not load children.' });
  }
};

// ---------------------------------------------------------------------------
// GET /new-joinings/:buyerId
// ---------------------------------------------------------------------------
const getNewJoinings = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId || req.query.rootBuyerId);
    if (!rootId) return undefined;

    const focusId = safeNumber(req.query.memberId || req.query.focusBuyerId, rootId) || rootId;
    if (focusId !== rootId && !(await isInSubtree(rootId, focusId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }

    const historyMonths = Math.min(Math.max(Math.floor(safeNumber(req.query.months, 6)), 1), 12);
    const requestedMonthKey = String(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key || '').trim();
    const limit = Math.min(Math.max(safeNumber(req.query.limit, 5000), 1), 25000);

    const tree = await loadTree(rootId);
    const overview = await buildSubtreeOverview({
      tree,
      focusId,
      rootId,
      historyMonths,
      requestedMonthKey
    });

    const history = overview.joiningHistoryByMonth || [];
    const activeBucket = /^\d{6}$/.test(requestedMonthKey)
      ? (history.find((h) => h.monthKey === requestedMonthKey) || history[0])
      : history[0];

    const data = (activeBucket?.joinings || []).slice(0, limit);

    return sendSafe(res, 200, {
      success: true,
      rootBuyerId: rootId,
      buyerId: focusId,
      selectedMonthKey: activeBucket?.monthKey || monthKeyOf(new Date()),
      selectedMonthLabel: activeBucket?.monthLabel || monthLabelOf(new Date()),
      totalNewJoinings: activeBucket?.totalJoinings || 0,
      byLeg: activeBucket?.byLeg || {},
      months: history.map((h) => h.monthLabel),
      monthKeys: history.map((h) => h.monthKey),
      historySummary: history.map(({ joinings, ...summary }) => summary),
      history,
      data
    });
  } catch (error) {
    console.error('Error in getNewJoinings:', error.message);
    return sendSafe(res, 200, {
      success: true, totalNewJoinings: 0, months: [], history: [], data: [], warning: 'Could not load new joinings.'
    });
  }
};

// ---------------------------------------------------------------------------
// GET /active-builders/:buyerId
// ---------------------------------------------------------------------------
async function computeActiveBuilders({ rootId, requestedMonthKey, legFilter, limitPerLeg, fresh = false }) {
  const { tree, isPastMonth, monthKey, hasSnapshotData } = await loadMonthAdjustedTree(rootId, requestedMonthKey, { fresh });
  const { legs: rootDirectLegs, members } = analyzeTreeCached(tree, rootId, { useStoredLegForHeads: true });
  const subtreeStats = computeSubtreeStatsCached(tree, rootId);

  const rawBuilders = [];
  for (let i = 0; i < members.length; i += 1) {
    const node = members[i];
    if (isNodeTerminatedStrict(node)) continue;
    if (legFilter && node.leg_letter !== legFilter) continue;

    const directKids = tree.childrenMap.get(String(node.buyer_id)) || [];
    if (directKids.length < 2) continue;

    const orderedLegs = assignLegLetters(directKids, { useStoredLeg: false });
    const legStats = orderedLegs.map(({ head, letter }) => {
      const st = subtreeStats.get(String(head.buyer_id)) || { members: 1, active: 0, pv: 0, repurchase: 0 };
      const effectivePv = round2(Math.max(safeNumber(head.total_group_pv), st.pv));
      const effectiveRep = round2(st.repurchase);
      return {
        leg: letter,
        leg_type: `Leg ${letter}`,
        head_id: head.buyer_id,
        head_name: head.name || `Associate #${head.buyer_id}`,
        members: st.members,
        total_members: st.members,
        active_members: st.active,
        pv: effectivePv,
        total_pv: effectivePv,
        repurchase_amt: effectiveRep,
        has_business: effectivePv > 0 || effectiveRep > 0
      };
    });

    const legsWithBusiness = legStats.filter((l) => l.members > 0 && l.has_business);
    if (legsWithBusiness.length < 2) continue;

    const legA = legStats.find((l) => l.leg === 'A') || legStats[0];
    const legB = legStats.find((l) => l.leg === 'B') || legStats[1];
    const combinedLegPv = round2(legStats.reduce((sum, l) => sum + l.pv, 0));
    const selfPv = round2(node.self_pv);
    const totalPv = round2(Math.max(safeNumber(node.total_group_pv), round2(combinedLegPv + selfPv)));

    rawBuilders.push({
      node,
      directCount: directKids.length,
      selfPv,
      totalPv,
      activeLegsCount: legsWithBusiness.length,
      legA,
      legB,
      legStats
    });
  }

  rawBuilders.sort((a, b) =>
    b.totalPv - a.totalPv ||
    b.activeLegsCount - a.activeLegsCount ||
    a.node.buyer_id - b.node.buyer_id
  );

  const rawByLeg = {};
  rootDirectLegs.forEach((rl) => { rawByLeg[rl.letter] = []; });
  for (const rb of rawBuilders) {
    if (!rawByLeg[rb.node.leg_letter]) rawByLeg[rb.node.leg_letter] = [];
    rawByLeg[rb.node.leg_letter].push(rb);
  }

  const perLegSlices = {};
  Object.keys(rawByLeg).forEach((k) => { perLegSlices[k] = rawByLeg[k].slice(0, limitPerLeg); });

  const dataRaw = legFilter
    ? (perLegSlices[legFilter] || [])
    : rawBuilders.slice(0, limitPerLeg * Math.max(1, rootDirectLegs.length));

  const neededIdentityIds = new Set();
  rootDirectLegs.forEach((rl) => neededIdentityIds.add(rl.head.buyer_id));
  const includeNeeded = (rb) => {
    neededIdentityIds.add(rb.node.buyer_id);
    if (rb.legA) neededIdentityIds.add(rb.legA.head_id);
    if (rb.legB) neededIdentityIds.add(rb.legB.head_id);
  };
  Object.values(perLegSlices).forEach((list) => list.forEach(includeNeeded));
  dataRaw.forEach(includeNeeded);

  const identityMap = await loadIdentities([...neededIdentityIds]);

  const formatted = new Map();
  const toBuilder = (rb) => {
    const cached = formatted.get(rb.node.buyer_id);
    if (cached) return cached;

    const { node, directCount, selfPv, totalPv, activeLegsCount, legA, legB, legStats } = rb;
    const idRow = identityMap.get(node.buyer_id) || {};
    const enrichedLegs = legStats.map((ls) => ({
      ...ls,
      head_name: pickValidName(identityMap.get(ls.head_id)?.name, ls.head_name) || `Associate #${ls.head_id}`
    }));
    const enrichedA = enrichedLegs.find((l) => l.leg === (legA?.leg || 'A')) || enrichedLegs[0];
    const enrichedB = enrichedLegs.find((l) => l.leg === (legB?.leg || 'B')) || enrichedLegs[1];

    const builder = {
      buyer_id: node.buyer_id,
      parent_id: node.parent_id,
      name: pickValidName(idRow.name, node.name) || `Associate #${node.buyer_id}`,
      mobile_no: pickMobile(idRow) || null,
      district: idRow.district || null,
      state: idRow.state || null,
      highest_pin: pickPin(idRow) || 'ASSOCIATE BUYER',
      photo_url: pickPhoto(idRow),
      root_leg: node.leg_letter,
      root_leg_type: node.leg_type,
      self_pv: selfPv,
      total_pv: totalPv,
      total_group_pv: totalPv,
      leg_a_pv: enrichedA ? enrichedA.pv : 0,
      leg_b_pv: enrichedB ? enrichedB.pv : 0,
      leg_a_members: enrichedA ? enrichedA.members : 0,
      leg_b_members: enrichedB ? enrichedB.members : 0,
      active_legs_count: activeLegsCount,
      total_legs_count: enrichedLegs.length,
      children_count: directCount,
      legA: enrichedA,
      legB: enrichedB,
      legs: enrichedLegs
    };
    formatted.set(node.buyer_id, builder);
    return builder;
  };

  const buildersByLeg = {};
  const rootLegsMeta = rootDirectLegs.map((rl) => {
    const headIdentity = identityMap.get(rl.head.buyer_id) || {};
    const legPv = round2(Math.max(safeNumber(rl.head.total_group_pv), round2(rl.pv)));
    buildersByLeg[rl.letter] = (perLegSlices[rl.letter] || []).map(toBuilder);
    return {
      leg: rl.letter,
      leg_type: `Leg ${rl.letter}`,
      head_id: rl.head.buyer_id,
      head_name: pickValidName(headIdentity.name, rl.head.name) || `Associate #${rl.head.buyer_id}`,
      total_pv: legPv,
      total_members: rl.members,
      builders_count: (rawByLeg[rl.letter] || []).length
    };
  });

  return {
    success: true,
    selectedMonthKey: monthKey,
    isViewingPastMonth: isPastMonth,
    hasSnapshotData,
    rootLegs: rootLegsMeta,
    byLeg: buildersByLeg,
    count: rawBuilders.length,
    data: dataRaw.map(toBuilder)
  };
}

exports.getActiveBuilders = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const requestedMonthKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    const legFilter = String(req.query.leg || '').toUpperCase().replace(/^LEG\s*/, '').trim();
    const limitPerLeg = Math.min(Math.max(safeNumber(req.query.limit, 250), 1), 500);

    const forceRefresh = isForceRefreshReq(req);
    const cacheKey = `${rootId}|builders|${requestedMonthKey || 'live'}|${legFilter || 'all'}|${limitPerLeg}`;
    const payload = await cachedCompute(
      cacheKey,
      LIST_CACHE_TTL_MS,
      () => computeActiveBuilders({ rootId, requestedMonthKey, legFilter, limitPerLeg, fresh: forceRefresh }),
      { force: forceRefresh }
    );

    return sendSafe(res, 200, payload);
  } catch (error) {
    console.error('Error in getActiveBuilders:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to load active network builders.' });
  }
};

// ---------------------------------------------------------------------------
// GET /active-purchasers/:buyerId
// ---------------------------------------------------------------------------
function computePurchaserMetrics(node, snapRow = null) {
  const baseSelfPv = round2(safeNumber(node.self_pv, 0));
  const currentPv = round2(safeNumber(node.pv, baseSelfPv));
  const repurchaseAmt = round2(safeNumber(node.repurchase_amt, 0));

  const snapPv = snapRow ? round2(safeNumber(snapRow.self_pv ?? snapRow.pv, 0)) : 0;
  const snapAmt = snapRow ? round2(safeNumber(snapRow.repurchase_amt, 0)) : 0;

  let previousPv = 0;
  let addedPv = 0;
  let isRepeatPurchase = false;

  if (snapRow && (snapPv > 0 || snapAmt > 0)) {
    previousPv = snapPv > 0 ? snapPv : Math.max(baseSelfPv, currentPv);
    const latestPv = Math.max(currentPv, baseSelfPv);
    if (latestPv > previousPv + 0.01) {
      addedPv = round2(latestPv - previousPv);
      isRepeatPurchase = true;
    } else if (repurchaseAmt > snapAmt + 0.01 && snapAmt > 0) {
      addedPv = round2(repurchaseAmt - snapAmt);
      isRepeatPurchase = true;
    }
  } else if (currentPv > 0 && baseSelfPv > 0 && Math.abs(currentPv - baseSelfPv) > 0.01) {
    previousPv = Math.min(currentPv, baseSelfPv);
    addedPv = round2(Math.abs(currentPv - baseSelfPv));
    isRepeatPurchase = true;
  }

  const effectiveSelfPv = round2(Math.max(currentPv, baseSelfPv, previousPv + addedPv));
  const totalPv = round2(effectiveSelfPv);
  const purchaseCountInMonth = isRepeatPurchase ? 2 : 1;
  const isNewPurchaser = !isRepeatPurchase;

  return {
    self_pv: effectiveSelfPv,
    current_pv: effectiveSelfPv,
    previous_pv: round2(previousPv),
    added_pv: round2(addedPv),
    total_pv: totalPv,
    combined_pv: totalPv,
    repurchase_amt: repurchaseAmt,
    isNewPurchaser,
    is_new_purchaser: isNewPurchaser,
    isRepeatPurchase,
    is_repeat_purchase: isRepeatPurchase,
    purchaseCountInMonth,
    purchase_count_in_month: purchaseCountInMonth,
    purchaseLabel: isRepeatPurchase
      ? 'Second Time Purchase in Month'
      : 'New Purchaser (First Purchase in Month)'
  };
}

async function computeActivePurchasers({ rootId, requestedMonthKey, legFilter, limitPerLeg, fresh = false }) {
  const { tree, isPastMonth, monthKey, hasSnapshotData } = await loadMonthAdjustedTree(rootId, requestedMonthKey, { fresh });
  const { rootNode, legs: rootDirectLegs, members } = analyzeTreeCached(tree, rootId, { useStoredLegForHeads: true });

  const rootSelfActive = Boolean(rootNode && classifyNode(rootNode) === 'active');
  const allActiveNodes = members.filter((m) => m.kind === 'active');
  const allInactiveNodes = members.filter((m) => m.kind === 'inactive');
  const allTerminatedNodes = members.filter((m) => m.kind === 'terminated');

  const candidateIdsForSnap = allActiveNodes.map((m) => m.buyer_id);
  if (rootSelfActive && rootNode) candidateIdsForSnap.push(rootNode.buyer_id);

  const { currentKey } = getCurrentAndClosedMonthKeys();
  const activeKey = monthKey || currentKey;
  const prevMonthDate = new Date(
    parseInt(activeKey.slice(0, 4), 10),
    parseInt(activeKey.slice(4, 6), 10) - 2,
    1
  );
  const prevMonthKey = monthKeyOf(prevMonthDate);
  const snapMap = await withTimeout(loadSnapshotMapForIds(candidateIdsForSnap, prevMonthKey), 2500, new Map());

  const metricsMap = new Map();
  const attachMetrics = (n) => {
    const m = computePurchaserMetrics(n, snapMap.get(n.buyer_id) || null);
    metricsMap.set(n.buyer_id, m);
    return m;
  };

  allActiveNodes.forEach(attachMetrics);
  if (rootSelfActive && rootNode) attachMetrics(rootNode);

  const sortPurchasers = (a, b) => {
    const ma = metricsMap.get(a.buyer_id) || {};
    const mb = metricsMap.get(b.buyer_id) || {};
    const newDiff = Number(Boolean(mb.isNewPurchaser)) - Number(Boolean(ma.isNewPurchaser));
    if (newDiff !== 0) return newDiff;
    return (
      safeNumber(mb.total_pv, b.self_pv) - safeNumber(ma.total_pv, a.self_pv) ||
      b.repurchase_amt - a.repurchase_amt ||
      a.buyer_id - b.buyer_id
    );
  };

  const allSorted = allActiveNodes.slice().sort(sortPurchasers);

  const nodesByLeg = {};
  rootDirectLegs.forEach((rl) => { nodesByLeg[rl.letter] = []; });
  for (const node of allSorted) {
    if (!nodesByLeg[node.leg_letter]) nodesByLeg[node.leg_letter] = [];
    nodesByLeg[node.leg_letter].push(node);
  }

  const legSlices = {};
  Object.keys(nodesByLeg).forEach((k) => { legSlices[k] = nodesByLeg[k].slice(0, limitPerLeg); });

  let responseNodes;
  let responseIsSelfOnly = false;
  if (legFilter === 'SELF') {
    responseNodes = [];
    responseIsSelfOnly = true;
  } else if (legFilter && legFilter !== 'ALL') {
    responseNodes = legSlices[legFilter] || [];
  } else {
    responseNodes = allSorted.slice(0, rootSelfActive ? Math.max(limitPerLeg - 1, 0) : limitPerLeg);
  }

  const neededIds = new Set();
  if (rootSelfActive) neededIds.add(rootNode.buyer_id);
  rootDirectLegs.forEach((rl) => neededIds.add(rl.head.buyer_id));
  Object.values(legSlices).forEach((list) => list.forEach((n) => neededIds.add(n.buyer_id)));
  responseNodes.forEach((n) => neededIds.add(n.buyer_id));

  const identityMap = await loadIdentities([...neededIds]);

  const formatPurchaser = (node, legLetter, legLabelText) => {
    const idRow = identityMap.get(node.buyer_id) || {};
    const kidsCount = Math.max((tree.childrenMap.get(String(node.buyer_id)) || []).length, node.children_count || 0);
    const pm = metricsMap.get(node.buyer_id) || computePurchaserMetrics(node, snapMap.get(node.buyer_id) || null);
    return {
      buyer_id: node.buyer_id,
      parent_id: node.parent_id,
      name: pickValidName(idRow.name, node.name) || `Associate #${node.buyer_id}`,
      mobile_no: pickMobile(idRow) || null,
      district: idRow.district || null,
      state: idRow.state || null,
      highest_pin: pickPin(idRow) || 'ASSOCIATE BUYER',
      photo_url: pickPhoto(idRow),
      root_leg: legLetter,
      leg_type: legLabelText,
      self_pv: pm.self_pv,
      current_pv: pm.current_pv,
      previous_pv: pm.previous_pv,
      added_pv: pm.added_pv,
      total_pv: pm.total_pv,
      combined_pv: pm.combined_pv,
      repurchase_amt: pm.repurchase_amt,
      isNewPurchaser: pm.isNewPurchaser,
      is_new_purchaser: pm.is_new_purchaser,
      highlightNew: pm.isNewPurchaser,
      isRepeatPurchase: pm.isRepeatPurchase,
      is_repeat_purchase: pm.is_repeat_purchase,
      purchaseCountInMonth: pm.purchaseCountInMonth,
      purchase_count_in_month: pm.purchase_count_in_month,
      purchaseLabel: pm.purchaseLabel,
      children_count: kidsCount,
      status: node.status
    };
  };

  const formatted = new Map();
  const formatMember = (node) => {
    let item = formatted.get(node.buyer_id);
    if (!item) {
      item = formatPurchaser(node, node.leg_letter, node.leg_type);
      formatted.set(node.buyer_id, item);
    }
    return item;
  };

  const byLeg = {};
  const rootLegsMeta = rootDirectLegs.map((rl) => {
    const headIdentity = identityMap.get(rl.head.buyer_id) || {};
    const legPv = round2(Math.max(safeNumber(rl.head.total_group_pv), round2(rl.pv)));
    byLeg[rl.letter] = (legSlices[rl.letter] || []).map(formatMember);
    return {
      leg: rl.letter,
      leg_type: `Leg ${rl.letter}`,
      head_id: rl.head.buyer_id,
      head_name: pickValidName(headIdentity.name, rl.head.name) || `Associate #${rl.head.buyer_id}`,
      total_pv: legPv,
      total_members: rl.members,
      active_purchasers: (nodesByLeg[rl.letter] || []).length,
      inactive_members: rl.inactive,
      terminated_members: rl.terminated
    };
  });

  const selfPurchaser = rootSelfActive ? formatPurchaser(rootNode, 'SELF', 'Self') : null;

  let responseData;
  if (responseIsSelfOnly) {
    responseData = selfPurchaser ? [selfPurchaser] : [];
  } else if (legFilter && legFilter !== 'ALL') {
    responseData = responseNodes.map(formatMember);
  } else {
    const downline = responseNodes.map(formatMember);
    responseData = selfPurchaser ? [selfPurchaser, ...downline] : downline;
  }

  let newPurchasersCount = 0;
  let repeatPurchasersCount = 0;
  for (const n of allActiveNodes) {
    const m = metricsMap.get(n.buyer_id);
    if (m?.isRepeatPurchase) repeatPurchasersCount += 1;
    else newPurchasersCount += 1;
  }
  if (selfPurchaser) {
    if (selfPurchaser.isRepeatPurchase) repeatPurchasersCount += 1;
    else newPurchasersCount += 1;
  }

  const historyRows = await fetchTurnoverRows(rootId, 12).catch(() => []);
  const availKeys = await getAvailableMonthKeys(rootId, historyRows);

  return {
    success: true,
    selectedMonthKey: activeKey,
    isViewingPastMonth: isPastMonth,
    hasSnapshotData,
    availableMonthKeys: availKeys,
    totalActivePurchasers: allSorted.length + (rootSelfActive ? 1 : 0),
    downlineActivePurchasers: allSorted.length,
    totalInactiveMembers: allInactiveNodes.length,
    totalTerminatedMembers: allTerminatedNodes.length,
    newPurchasersCount,
    repeatPurchasersCount,
    selfPurchased: rootSelfActive,
    selfPurchaser,
    rootLegs: rootLegsMeta,
    byLeg,
    data: responseData.slice(0, limitPerLeg)
  };
}

exports.getActivePurchasers = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const requestedMonthKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    const legFilter = String(req.query.leg || '').toUpperCase().replace(/^LEG\s*/, '').trim();
    const limitPerLeg = Math.min(Math.max(safeNumber(req.query.limit, 1000), 1), 3000);

    const { currentKey } = getCurrentAndClosedMonthKeys();
    const isLiveMonthReq = !requestedMonthKey || requestedMonthKey === currentKey;
    const forceRefresh = isForceRefreshReq(req) || isLiveMonthReq;
    if (isLiveMonthReq && typeof retrieveSessionSafely === 'function') {
      retrieveSessionSafely(rootId).then((sess) => {
        if (sess && typeof rcmGroupScraper.startBackgroundTreeCrawler === 'function') {
          const st = typeof getCrawlStatusSafe === 'function' ? getCrawlStatusSafe(rootId) : null;
          if (!st || !st.running) {
            const nowD = new Date();
            rcmGroupScraper.startBackgroundTreeCrawler({
              session: sess,
              buyerId: String(rootId),
              month: nowD.getMonth() + 1,
              year: nowD.getFullYear(),
              forceFullCrawl: false
            });
          }
        }
      }).catch(() => {});
    }
    const cacheKey = `${rootId}|purchasers|${requestedMonthKey || 'live'}|${legFilter || 'all'}|${limitPerLeg}`;
    const payload = await cachedCompute(
      cacheKey,
      LIST_CACHE_TTL_MS,
      () => computeActivePurchasers({ rootId, requestedMonthKey, legFilter, limitPerLeg, fresh: isForceRefreshReq(req) }),
      { force: forceRefresh }
    );

    return sendSafe(res, 200, payload);
  } catch (error) {
    console.error('Error in getActivePurchasers:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to load active purchasers.' });
  }
};

// ---------------------------------------------------------------------------
// GET /assistant-query  (Paginated + Accurate Active, Inactive & Terminated)
// ---------------------------------------------------------------------------
exports.getAssistantQuery = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.query.buyerId || req.query.rootBuyerId);
    if (!rootId) return undefined;

    const queryString = String(req.query.query || req.query.q || 'all').trim();
    const requestedMonthKey = String(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key || '').trim();
    const page = Math.max(1, Math.floor(safeNumber(req.query.page, 1)));
    const limit = Math.min(Math.max(safeNumber(req.query.limit, 50), 1), 5000);
    const offset = (page - 1) * limit;
    const monthCount = Math.min(Math.max(Math.floor(safeNumber(req.query.months, 3)), 1), 12);
    const parsed = parseQuery(queryString) || {};

    const legRaw = req.query.leg || parsed.leg || '';
    const legFilter = String(legRaw).toUpperCase().replace(/^LEG\s*/, '').trim();

    const now = new Date();
    const actualCurrentKey = monthKeyOf(now);
    let baseDate = now;
    if (/^\d{6}$/.test(requestedMonthKey)) {
      baseDate = new Date(
        parseInt(requestedMonthKey.slice(0, 4), 10),
        parseInt(requestedMonthKey.slice(4, 6), 10) - 1,
        1
      );
    }

    const dynamicMonths = [];
    for (let i = 0; i < monthCount; i += 1) {
      const d = new Date(baseDate.getFullYear(), baseDate.getMonth() - i, 1);
      const key = monthKeyOf(d);
      const isLive = key === actualCurrentKey;
      dynamicMonths.push({
        key,
        isLive,
        label: `${monthLabelOf(d)} (${isLive ? 'Current / Live' : 'Closed'})`
      });
    }
    const monthKeys = dynamicMonths.map((m) => m.key);
    const monthLabels = dynamicMonths.map((m) => m.label);
    const isSelectedCurrentMonth = dynamicMonths[0]?.isLive === true;

    const { tree } = await loadMonthAdjustedTree(rootId, requestedMonthKey);
    if (res.headersSent || res.writableEnded) return undefined;

    const { members } = analyzeTreeCached(tree, rootId, { useStoredLegForHeads: true });
    if (members.length === 0) {
      return sendSafe(res, 200, {
        success: true,
        months: monthLabels,
        monthKeys,
        page,
        limit,
        hasMore: false,
        count: 0,
        data: []
      });
    }

    const wantsTerminated = /\bterminated\b/i.test(queryString);
    const wantsInactive = /\b(inactive|zero\s*pv|0\s*pv|pv\s*=\s*0)\b/i.test(queryString);

    const preFiltered = [];
    for (const node of members) {
      if (legFilter && node.leg_letter !== legFilter) continue;
      const isTerm = isNodeTerminatedStrict(node);

      if (wantsTerminated) {
        if (!isTerm) continue;
      } else if (isTerm) {
        continue;
      }

      const hasPurchase = safeNumber(node.pv) > 0 || safeNumber(node.repurchase_amt) > 0;
      if (wantsInactive) {
        if (hasPurchase) continue;
      } else if (!wantsTerminated && parsed.targetPv !== 0 && !hasPurchase) {
        continue;
      }

      if (parsed.minPv !== null && parsed.minPv !== undefined && node.pv < parsed.minPv) continue;
      if (parsed.maxPv !== null && parsed.maxPv !== undefined && node.pv > parsed.maxPv) continue;
      if (parsed.targetPv !== null && parsed.targetPv !== undefined && node.pv !== parsed.targetPv) continue;
      preFiltered.push(node);
    }

    if (wantsInactive || wantsTerminated) {
      preFiltered.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')) || a.buyer_id - b.buyer_id);
    } else {
      preFiltered.sort((a, b) => b.pv - a.pv || b.repurchase_amt - a.repurchase_amt || a.buyer_id - b.buyer_id);
    }

    const canFastSlice = isSelectedCurrentMonth && !parsed.pureConsumers;
    const totalMatchedCount = preFiltered.length;
    const candidates = canFastSlice
      ? preFiltered.slice(offset, offset + limit)
      : preFiltered.slice(0, Math.min(preFiltered.length, Math.max(offset + limit, 1500)));

    const candidateIds = candidates.map((n) => n.buyer_id);
    const snapshotMap = new Map();

    const queryMonthKeys = [...new Set(monthKeys.flatMap((k) => [k, dashedMonthKey(k)]))];
    const loadSnapshots = async () => {
      if (!MemberMonthlySnapshot || candidateIds.length === 0) return;
      const parts = chunk(candidateIds, 1000);
      for (let i = 0; i < parts.length; i += 4) {
        const results = await Promise.all(
          parts.slice(i, i + 4).map((part) =>
            MemberMonthlySnapshot.findAll({
              where: { buyer_id: part, month_key: queryMonthKeys },
              raw: true
            }).catch(() => [])
          )
        );
        for (const snaps of results) {
          snaps.forEach((s) => {
            const id = Number(s.buyer_id);
            const cleanSnapKey = cleanMonthKey(s.month_key) || String(s.month_key);
            if (!snapshotMap.has(id)) snapshotMap.set(id, {});
            snapshotMap.get(id)[cleanSnapKey] = {
              pv: round2(safeNumber(firstDefined(s.pv, s.self_pv, s.current_pv))),
              purchase_amt: round2(safeNumber(firstDefined(s.purchase_amt, s.repurchase_amt)))
            };
          });
        }
      }
    };

    const [identityMap] = await Promise.all([
      loadIdentities(candidateIds),
      loadSnapshots()
    ]);

    if (res.headersSent || res.writableEnded) return undefined;

    const rows = [];
    for (const node of candidates) {
      const identity = identityMap.get(node.buyer_id) || {};
      const isTerm = isNodeTerminatedStrict(node, identity);
      if (wantsTerminated && !isTerm) continue;
      if (!wantsTerminated && isTerm) continue;
      if (parsed.pureConsumers && identity.highest_pin) continue;

      const snaps = snapshotMap.get(node.buyer_id) || {};
      const monthlyPv = {};
      const monthlyPurchaseAmt = {};
      let totalPv = 0;

      dynamicMonths.forEach((m, idx) => {
        const snap = snaps[m.key];
        const pv = round2(
          m.isLive
            ? firstPositive(node.pv, snap?.pv)
            : (idx === 0 ? firstPositive(snap?.pv, node.pv) : safeNumber(snap?.pv))
        );
        const amt = round2(
          m.isLive
            ? firstPositive(node.repurchase_amt, snap?.purchase_amt)
            : (idx === 0 ? firstPositive(snap?.purchase_amt, node.repurchase_amt) : safeNumber(snap?.purchase_amt))
        );
        monthlyPv[m.label] = pv;
        monthlyPurchaseAmt[m.label] = amt;
        totalPv = round2(totalPv + pv);
      });

      const selectedMonthPv = monthlyPv[dynamicMonths[0].label] || 0;
      const selectedMonthAmt = monthlyPurchaseAmt[dynamicMonths[0].label] || 0;

      if (wantsInactive && (selectedMonthPv > 0 || selectedMonthAmt > 0)) continue;

      if (!isSelectedCurrentMonth) {
        if (parsed.minPv !== null && parsed.minPv !== undefined && selectedMonthPv < parsed.minPv) continue;
        if (parsed.maxPv !== null && parsed.maxPv !== undefined && selectedMonthPv > parsed.maxPv) continue;
        if (parsed.targetPv !== null && parsed.targetPv !== undefined && selectedMonthPv !== parsed.targetPv) continue;
      }

      rows.push({
        buyer_id: node.buyer_id,
        parent_id: node.parent_id,
        depth: node.depth,
        name: pickValidName(identity.name, node.name) || `Associate #${node.buyer_id}`,
        mobile_no: pickMobile(identity) || null,
        district: identity.district || null,
        state: identity.state || null,
        display_wall: identity.highest_pin || (isTerm ? 'TERMINATED' : 'ASSOCIATE BUYER'),
        leg_letter: node.leg_letter,
        leg_type: node.leg_type,
        current_month_pv: selectedMonthPv, self_pv: round2(Number(isSelectedCurrentMonth ? (node.self_pv || selectedMonthPv || 0) : (selectedMonthPv || node.self_pv || 0))),
        repurchase_amt: selectedMonthAmt,
        monthly_pv: monthlyPv,
        monthly_purchase_amt: monthlyPurchaseAmt,
        total_pv: totalPv,
        status: isTerm ? 0 : node.status,
        statusLabel: isTerm ? 'TERMINATED' : 'ACTIVE',
        kyc_status: node.kyc_status || identity.kyc_status || (isTerm ? 'Terminated' : null),
        custom_photo_url: identity.custom_photo_url || null,
        profile_photo_url: identity.profile_photo_url || null,
        photo_url: pickPhoto(identity)
      });
    }

    if (!canFastSlice) {
      if (wantsInactive || wantsTerminated) {
        rows.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')) || a.buyer_id - b.buyer_id);
      } else {
        rows.sort((a, b) => b.current_month_pv - a.current_month_pv || b.repurchase_amt - a.repurchase_amt);
      }
    }

    const finalData = canFastSlice ? rows : rows.slice(offset, offset + limit);
    const finalCount = canFastSlice ? totalMatchedCount : rows.length;

    return sendSafe(res, 200, {
      success: true,
      rootBuyerId: rootId,
      months: monthLabels,
      monthKeys,
      page,
      limit,
      hasMore: offset + finalData.length < finalCount && finalData.length === limit,
      count: finalCount,
      data: finalData
    });
  } catch (error) {
    console.error('Error in getAssistantQuery:', error.message);
    return sendSafe(res, 200, {
      success: true,
      months: [],
      page: 1,
      limit: 50,
      hasMore: false,
      count: 0,
      data: [],
      warning: 'Could not build matrix.'
    });
  }
};

// ---------------------------------------------------------------------------
// GET /member/:buyerId
// ---------------------------------------------------------------------------
exports.getMemberFullProfile = async (req, res) => {
  try {
    setNoStore(res);
    const memberId = safeNumber(req.params.buyerId || req.query.buyerId, 0);
    if (!memberId) return sendSafe(res, 400, { success: false, message: 'buyerId is required.' });

    const rootId = resolveRoot(req, res, req.query.rootBuyerId);
    if (!rootId) return undefined;

    if (!(await isInSubtree(rootId, memberId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }

    const { currentKey } = getCurrentAndClosedMonthKeys();
    const cleanKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    const isPastMonth = Boolean(cleanKey && cleanKey !== currentKey);
    const activeMonthKey = isPastMonth ? cleanKey : currentKey;

    const tree = await loadTree(rootId);
    const _rawTargetNode = tree.nodeMap.get(String(memberId)) || null;
    const targetNodeBase = _rawTargetNode ? { ..._rawTargetNode } : null;
    if (!isPastMonth && targetNodeBase && typeof retrieveSessionSafely === 'function') {
      try {
        const _sess = await retrieveSessionSafely(rootId);
        if (_sess && typeof rcmGroupScraper.fetchDistributorInfo === 'function') {
          const _now = new Date();
          const [_dInfo, _pvInfo] = await Promise.race([
            Promise.all([
              rcmGroupScraper.fetchDistributorInfo(_sess, memberId).catch(() => ({ ok: false })),
              typeof rcmGroupScraper.fetchPvOnlyFull === 'function'
                ? rcmGroupScraper.fetchPvOnlyFull(_sess, memberId, _now.getMonth() + 1, _now.getFullYear()).catch(() => ({ ok: false }))
                : Promise.resolve({ ok: false })
            ]),
            new Promise((r) => setTimeout(() => r([{ ok: false }, { ok: false }]), 6500))
          ]);
          if (_dInfo?.ok || _pvInfo?.ok) {
            const _liveSelf = round2(Math.max(safeNumber(_pvInfo?.selfPv, 0), safeNumber(_dInfo?.selfPv, 0)));
            const _liveGroup = round2(Math.max(safeNumber(_pvInfo?.groupPv, 0), safeNumber(targetNodeBase.total_group_pv, 0), _liveSelf));
            const _liveAmt = _dInfo?.ok ? round2(safeNumber(_dInfo.amt, 0)) : round2(safeNumber(targetNodeBase.repurchase_amt, 0));
            const _liveStatus = _dInfo?.ok ? (_dInfo.terminated ? 0 : 1) : targetNodeBase.status;
            if (_liveSelf > 0 || _dInfo?.ok) {
              targetNodeBase.self_pv = _liveSelf;
              targetNodeBase.pv = _liveSelf;
              targetNodeBase.repurchase_amt = _liveAmt;
              targetNodeBase.total_group_pv = _liveGroup;
              targetNodeBase.status = _liveStatus;
              sequelize.query(
                `UPDATE rcm_downline_nodes
                    SET self_pv = :selfPv, current_pv = :selfPv, repurchase_amt = :amt,
                        total_group_pv = :groupPv, status = :status, month_key = :mk, last_synced_at = NOW()
                  WHERE buyer_id = :bid`,
                { replacements: { selfPv: _liveSelf, amt: _liveAmt, groupPv: _liveGroup, status: _liveStatus, mk: currentKey, bid: String(memberId) } }
              ).catch(() => {});
              if (_rawTargetNode) {
                _rawTargetNode.self_pv = _liveSelf;
                _rawTargetNode.pv = _liveSelf;
                _rawTargetNode.repurchase_amt = _liveAmt;
                _rawTargetNode.total_group_pv = _liveGroup;
                _rawTargetNode.status = _liveStatus;
                _rawTargetNode.month_key = currentKey;
              }
              if (globalGraph?.value?.nodeMap) {
                const _gNode = globalGraph.value.nodeMap.get(String(memberId));
                if (_gNode) {
                  _gNode.self_pv = _liveSelf;
                  _gNode.pv = _liveSelf;
                  _gNode.repurchase_amt = _liveAmt;
                  _gNode.total_group_pv = _liveGroup;
                  _gNode.status = _liveStatus;
                  _gNode.month_key = currentKey;
                }
              }
              if (MemberMonthlySnapshot) {
                MemberMonthlySnapshot.upsert({
                  buyer_id: String(memberId),
                  month_key: currentKey,
                  month: _now.getMonth() + 1,
                  year: _now.getFullYear(),
                  associate_name: _dInfo?.name || targetNodeBase.name || `Associate #${memberId}`,
                  pv: _liveSelf,
                  self_pv: _liveSelf,
                  total_pv: _liveGroup,
                  total_group_pv: _liveGroup,
                  repurchase_amt: _liveAmt,
                  status: _liveStatus,
                  last_synced_at: new Date()
                }).catch(() => {});
              }
              invalidateTree(rootId);
            }
          }
        }
      } catch {}
    }
    const isRootMember = Number(memberId) === Number(rootId);
    const legLetter = findRootLegLetter(tree, rootId, memberId);

    const baseYear = isPastMonth ? parseInt(activeMonthKey.slice(0, 4), 10) : new Date().getFullYear();
    const baseMonthIdx = isPastMonth ? parseInt(activeMonthKey.slice(4, 6), 10) - 1 : new Date().getMonth();
    const monthStart = new Date(baseYear, baseMonthIdx, 1);
    const nextMonthStart = new Date(baseYear, baseMonthIdx + 1, 1);

    const directKidsOfTarget = tree.childrenMap.get(String(memberId)) || [];
    const orderedLocalLegs = assignLegLetters(directKidsOfTarget, { useStoredLeg: isRootMember });

    const legBuckets = new Map();
    orderedLocalLegs.forEach(({ head: kid, letter: code }) => {
      legBuckets.set(kid.buyer_id, {
        legCode: code,
        legLabel: `Leg ${code}`,
        headId: kid.buyer_id,
        headName: kid.name || `Associate #${kid.buyer_id}`,
        count: 0,
        joinings: []
      });
    });

    const coreIds = new Set([memberId]);
    if (targetNodeBase?.parent_id) coreIds.add(targetNodeBase.parent_id);
    directKidsOfTarget.forEach((k) => coreIds.add(k.buyer_id));

    const [coreMap, recentJoinMap] = await Promise.all([
      withTimeout(loadIdentities([...coreIds]), 2500, new Map()),
      loadRecentJoiningIdentities(monthStart, nextMonthStart)
    ]);

    const identityMap = new Map(coreMap);
    recentJoinMap.forEach((v, k) => {
      if (!identityMap.has(k)) identityMap.set(k, v);
    });

    const identity = identityMap.get(memberId) || {};

    const candidateIds = new Set(tree.joinIndex?.get(monthKeyOf(monthStart)) || []);
    recentJoinMap.forEach((_, id) => candidateIds.add(id));

    const resolveOwnerHead = (descId) => {
      let cur = tree.nodeMap.get(String(descId));
      for (let hop = 0; hop < 150 && cur; hop += 1) {
        if (cur.parent_id === null || cur.parent_id === undefined) return null;
        if (Number(cur.parent_id) === memberId) return cur.buyer_id;
        cur = tree.nodeMap.get(String(cur.parent_id));
      }
      return null;
    };

    const ownedDescendants = [];
    if (legBuckets.size > 0) {
      for (const descId of candidateIds) {
        const descIdNum = Number(descId);
        if (descIdNum === memberId) continue;
        const ownerHead = resolveOwnerHead(descIdNum);
        if (ownerHead === null || !legBuckets.has(ownerHead)) continue;
        const descNode = tree.nodeMap.get(String(descIdNum));
        if (!descNode) continue;
        ownedDescendants.push({ descIdNum, ownerHead, descNode });
      }
    }

    let raw = null;
    if (!targetNodeBase) {
      const nodeRows = await select('SELECT * FROM rcm_downline_nodes WHERE buyer_id = :memberId LIMIT 1', { memberId }).catch(() => []);
      raw = nodeRows[0] || null;
    }
    const nodeBase = targetNodeBase || (raw ? normalizeNode(raw, 0) : null);

    if (!identity.buyer_id && !identity.name && !nodeBase) {
      return sendSafe(res, 404, { success: false, message: 'Member profile not found.' });
    }

    const sponsorId = firstDefined(identity.sponsor_id, nodeBase?.sponsor_id, nodeBase?.parent_id) || null;
    const proposerId = firstDefined(identity.proposer_id, nodeBase?.proposer_id) || null;

    const discoveredDescIds = [];
    for (const { descIdNum, descNode } of ownedDescendants) {
      if (Number(descNode.is_baseline ?? 1) === 0 && descNode.discovered_at && !identityMap.has(descIdNum)) {
        discoveredDescIds.push(descIdNum);
      }
    }

    const extraLookupIds = [];
    for (const refId of [sponsorId, proposerId]) {
      if (!refId) continue;
      const numId = Number(refId);
      if (!identityMap.has(numId) && !tree.nodeMap.get(String(refId))?.name) extraLookupIds.push(numId);
    }

    const snapshotIds = isPastMonth ? [memberId, ...ownedDescendants.map((d) => d.descIdNum)] : [];

    const [discMap, extraMap, snapMap] = await Promise.all([
      discoveredDescIds.length > 0 ? withTimeout(loadIdentities(discoveredDescIds), 2500, new Map()) : Promise.resolve(new Map()),
      extraLookupIds.length > 0 ? withTimeout(loadIdentities(extraLookupIds), 2000, new Map()) : Promise.resolve(new Map()),
      isPastMonth ? withTimeout(loadSnapshotMapForIds(snapshotIds, activeMonthKey), 2500, new Map()) : Promise.resolve(new Map())
    ]);
    discMap.forEach((v, k) => identityMap.set(k, v));
    extraMap.forEach((v, k) => identityMap.set(k, v));

    const effective = (n) => (n && isPastMonth ? overlaySnapshot(n, snapMap.get(n.buyer_id) || null) : n);
    const node = effective(nodeBase);

    const resolvePersonName = (id, explicitName) => {
      if (isValidDisplayName(explicitName)) return String(explicitName).trim();
      if (!id) return null;
      const numId = Number(id);
      return pickValidName(identityMap.get(numId)?.name, tree.nodeMap.get(String(id))?.name) || null;
    };

    const sponsorName = resolvePersonName(sponsorId, firstDefined(identity.sponsor_name, nodeBase?.sponsor_name));
    const proposerName = resolvePersonName(proposerId, firstDefined(identity.proposer_name, nodeBase?.proposer_name));

    for (const { descIdNum, ownerHead, descNode: descNodeBase } of ownedDescendants) {
      const descIdentity = identityMap.get(descIdNum) || {};
      const joinInfo = resolveEffectiveJoinDate(descIdentity, descNodeBase);
      if (!joinInfo) continue;

      const joined = joinInfo.date;
      if (joined < monthStart || joined >= nextMonthStart) continue;

      const bucket = legBuckets.get(ownerHead);
      if (!bucket) continue;

      const descNode = effective(descNodeBase);
      const descSponsorId = firstDefined(descIdentity.sponsor_id, descNode?.sponsor_id, descNode?.parent_id) || null;
      const descProposerId = firstDefined(descIdentity.proposer_id, descNode?.proposer_id) || null;

      bucket.count += 1;
      bucket.joinings.push({
        buyer_id: descIdNum,
        name: pickValidName(descIdentity.name, descNode?.name) || `Associate #${descIdNum}`,
        mobile_no: pickMobile(descIdentity) || null,
        join_date: formatDateOnly(joined),
        join_date_source: joinInfo.source,
        leg_code: bucket.legCode,
        leg_type: bucket.legLabel,
        sponsor_id: descSponsorId ? String(descSponsorId) : null,
        sponsor_name: resolvePersonName(descSponsorId, firstDefined(descIdentity.sponsor_name, descNode?.sponsor_name)),
        proposer_id: descProposerId ? String(descProposerId) : null,
        proposer_name: resolvePersonName(descProposerId, firstDefined(descIdentity.proposer_name, descNode?.proposer_name)),
        self_pv: descNode ? descNode.self_pv : 0,
        repurchase_amt: descNode ? descNode.repurchase_amt : 0
      });
    }

    const legsSummary = {};
    const legJoiningsList = [];
    for (const bucket of legBuckets.values()) {
      bucket.joinings.sort((a, b) => String(b.join_date).localeCompare(String(a.join_date)) || b.buyer_id - a.buyer_id);
      legsSummary[bucket.legCode] = {
        leg_code: bucket.legCode,
        leg_type: bucket.legLabel,
        head_id: bucket.headId,
        head_name: pickValidName(identityMap.get(bucket.headId)?.name, bucket.headName) || `Associate #${bucket.headId}`,
        new_joinings_count: bucket.count,
        joinings: bucket.joinings
      };
      legJoiningsList.push(...bucket.joinings);
    }

    const legAJoinings = legsSummary.A?.joinings || [];
    const legBJoinings = legsSummary.B?.joinings || [];
    const legACount = legsSummary.A?.new_joinings_count || 0;
    const legBCount = legsSummary.B?.new_joinings_count || 0;

    if (!isValidDisplayName(identity.name) && isValidDisplayName(node?.name)) {
      scheduleIdentityNameHeal(memberId, node.name);
    }
    const name = pickValidName(identity.name, node?.name) || `Associate #${memberId}`;
    const terminated = node && isNodeTerminatedStrict(node, identity);
    const actualDirectCount = Math.max(directKidsOfTarget.length, node ? node.children_count : 0);

    const sent = sendSafe(res, 200, {
      success: true,
      data: {
        buyer_id: memberId,
        name,
        applicant_name: name,
        join_date: identity.join_date || node?.join_date || null,
        kyc_status: node?.kyc_status || identity.kyc_status || (terminated ? 'Terminated' : null),
        curr_pin: identity.curr_pin || null,
        max_pin: identity.max_pin || null,
        highest_pin: identity.highest_pin || identity.max_pin || 'ASSOCIATE BUYER',
        pin: identity.highest_pin || identity.max_pin || 'ASSOCIATE BUYER',
        leg_letter: legLetter,
        leg_type: legLetter && legLetter !== 'ROOT' ? `Leg ${legLetter}` : null,
        sponsor_id: sponsorId ? String(sponsorId) : null,
        sponsor_name: sponsorName,
        proposer_id: proposerId ? String(proposerId) : null,
        proposer_name: proposerName,
        address_line: identity.address || null,
        post_village: identity.post_village || null,
        tehsil: identity.tehsil || null,
        city: identity.city || null,
        district: identity.district || null,
        state: identity.state || null,
        pincode: identity.pincode || null,
        mobile: pickMobile(identity),
        mobile_no: pickMobile(identity),
        self_pv: node ? round2(node.self_pv) : 0,
        current_pv: node ? round2(node.self_pv) : 0,
        repurchase_amt: node ? round2(node.repurchase_amt) : 0,
        total_group_pv: node ? round2(node.total_group_pv) : 0,
        children_count: actualDirectCount,
        direct_referrals: actualDirectCount,
        status: node ? node.status : 1,
        photo_url: pickPhoto(identity),
        selected_month_key: activeMonthKey,
        is_viewing_past_month: isPastMonth,
        this_month_key: activeMonthKey,
        this_month_joinings: {
          total: legJoiningsList.length,
          legA: { count: legACount, joinings: legAJoinings },
          legB: { count: legBCount, joinings: legBJoinings },
          byLeg: legsSummary,
          allJoinings: legJoiningsList
        }
      }
    });

    if (!isPastMonth) scheduleMemberEnrichment(rootId, memberId, identity);

    return sent;
  } catch (error) {
    console.error('Error in getMemberFullProfile:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to load member profile.' });
  }
};

// ---------------------------------------------------------------------------
// GET /search
// ---------------------------------------------------------------------------
async function runLifelineSearch({ rootId, rawQ, limit, requestedMonthKey }) {
  const tree = await loadTree(rootId);
  const index = getSearchIndex(tree);

  const qLower = rawQ.toLowerCase();
  const compactQ = qLower.replace(/[^a-z0-9]/g, '');
  const qTokens = qLower.split(/\s+/).filter(Boolean);
  const digitsOnly = rawQ.replace(/\D/g, '');
  const isNumericQuery = /^\d+$/.test(rawQ);

  const scored = [];
  for (let i = 0; i < index.length; i += 1) {
    const e = index[i];
    let rank = -1;

    if (e.id === qLower) {
      rank = 0;
    } else if (isNumericQuery && e.id.startsWith(qLower)) {
      rank = 1;
    } else if (e.nameLower && e.nameLower === qLower) {
      rank = 2;
    } else if (e.nameLower && (e.nameLower.startsWith(qLower) || (compactQ && e.compactName.startsWith(compactQ)))) {
      rank = 3;
    } else {
      let allTokens = qTokens.length > 0;
      for (let t = 0; t < qTokens.length; t += 1) {
        const tok = qTokens[t];
        if (!(e.nameLower.includes(tok) || e.id.includes(tok))) {
          allTokens = false;
          break;
        }
      }
      if (allTokens) rank = 4;
      else if (compactQ && e.compactName.includes(compactQ)) rank = 5;
    }

    if (rank !== -1) scored.push({ node: e.node, rank });
  }

  if (scored.length === 0 && digitsOnly.length >= 6 && RcmIdentity && RcmIdentity.rawAttributes) {
    const mobileAttr = RcmIdentity.rawAttributes.mobile_no
      ? 'mobile_no'
      : (RcmIdentity.rawAttributes.mobile ? 'mobile' : null);
    if (mobileAttr) {
      const mobileKey = digitsOnly.length > 10 ? digitsOnly.slice(-10) : digitsOnly;
      const extraRows = await withTimeout(
        RcmIdentity.findAll({
          where: { [mobileAttr]: { [Op.like]: `${mobileKey}%` } },
          attributes: ['buyer_id'],
          limit: 20,
          raw: true
        }),
        1500,
        []
      );
      const seenIds = new Set();
      for (const r of extraRows) {
        const id = Number(r.buyer_id);
        if (seenIds.has(id)) continue;
        const node = tree.nodeMap.get(String(id));
        if (node) {
          seenIds.add(id);
          scored.push({ node, rank: 4 });
        }
      }
    }
  }

  scored.sort((a, b) =>
    a.rank - b.rank ||
    b.node.self_pv - a.node.self_pv ||
    b.node.total_group_pv - a.node.total_group_pv ||
    a.node.buyer_id - b.node.buyer_id
  );

  const baseMatched = scored.slice(0, limit).map((s) => s.node);
  const matchedIds = baseMatched.map((n) => n.buyer_id);

  const { currentKey } = getCurrentAndClosedMonthKeys();
  const isPastMonth = Boolean(requestedMonthKey && requestedMonthKey !== currentKey);

  const [matchedIdentities, snapMap] = await Promise.all([
    withTimeout(loadIdentities(matchedIds), 2500, new Map()),
    isPastMonth ? withTimeout(loadSnapshotMapForIds(matchedIds, requestedMonthKey), 2500, new Map()) : Promise.resolve(new Map())
  ]);

  const rootHeads = tree.childrenMap.get(String(rootId)) || [];
  const rootLegMap = new Map(
    assignLegLetters(rootHeads, { useStoredLeg: true }).map((h) => [Number(h.head.buyer_id), h.letter])
  );

  const filtered = baseMatched.map((baseNode) => {
    const node = isPastMonth ? overlaySnapshot(baseNode, snapMap.get(baseNode.buyer_id) || null) : baseNode;
    const idRow = matchedIdentities.get(node.buyer_id) || {};
    const pin = pickPin(idRow) || 'ASSOCIATE BUYER';
    const actualKids = Math.max((tree.childrenMap.get(String(node.buyer_id)) || []).length, node.children_count || 0);
    const legLetter = findRootLegLetter(tree, rootId, node.buyer_id, rootLegMap);
    const isTerm = isNodeTerminatedStrict(node, idRow);

    return {
      id: node.buyer_id,
      buyer_id: node.buyer_id,
      parent_id: node.parent_id,
      depth: node.depth,
      name: pickValidName(idRow.name, node.name) || `Associate #${node.buyer_id}`,
      highest_pin: pin,
      curr_pin: idRow.curr_pin || pin,
      max_pin: idRow.max_pin || pin,
      mobile_no: pickMobile(idRow) || null,
      district: idRow.district || null,
      state: idRow.state || null,
      leg_letter: legLetter,
      leg_type: legLetter && legLetter !== 'ROOT' ? `Leg ${legLetter}` : (node.leg_type || null),
      level: node.level ?? node.depth,
      status: isTerm ? 0 : node.status,
      statusLabel: isTerm ? 'TERMINATED' : 'ACTIVE',
      kyc_status: node.kyc_status || idRow.kyc_status || (isTerm ? 'Terminated' : null),
      self_pv: round2(node.self_pv),
      current_pv: round2(node.self_pv),
      repurchase_amt: round2(node.repurchase_amt),
      total_group_pv: round2(node.total_group_pv),
      children_count: actualKids,
      direct_referrals: actualKids,
      has_children: actualKids > 0,
      photo_url: pickPhoto(idRow)
    };
  });

  let selectedPath = null;
  if (filtered.length === 1 && digitsOnly && String(filtered[0].buyer_id) === digitsOnly) {
    try {
      selectedPath = await buildAncestorPath(rootId, filtered[0].buyer_id, requestedMonthKey);
    } catch {
      selectedPath = null;
    }
  }

  return { success: true, data: filtered, selectedPath };
}

exports.searchLifelines = async (req, res) => {
  setNoStore(res);
  let rootId = null;
  let rawQ = '';
  let limit = 20;
  try {
    rootId = resolveRoot(req, res, req.query.rootBuyerId || req.query.rootBuyerID || req.query.buyerId);
    if (!rootId) return undefined;

    rawQ = String(req.query.q || req.query.search || req.query.query || '').trim().slice(0, 64);
    if (!rawQ) return sendSafe(res, 400, { success: false, message: 'Search query is required.' });

    const requestedMonthKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    limit = Math.min(Math.max(Math.floor(safeNumber(req.query.limit, 20)), 1), 30);

    const cacheKey = `${rootId}|search|${requestedMonthKey || 'live'}|${limit}|${rawQ.toLowerCase()}`;
    const payload = await cachedCompute(cacheKey, SEARCH_CACHE_TTL_MS, () =>
      runLifelineSearch({ rootId, rawQ, limit, requestedMonthKey })
    );

    return sendSafe(res, 200, payload);
  } catch (error) {
    if (res.headersSent || res.writableEnded) return undefined;
    console.warn('Search fallback triggered:', error.message);
    try {
      const helperRes = await withTimeout(
        searchLifelineMembers({ rootBuyerId: rootId, searchQuery: rawQ, limit }),
        3000,
        []
      );
      return sendSafe(res, 200, { success: true, data: Array.isArray(helperRes) ? helperRes : [], selectedPath: null });
    } catch {
      return sendSafe(res, 200, { success: true, data: [], selectedPath: null });
    }
  }
};

exports.getMemberPath = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.query.rootBuyerId || req.query.buyerId);
    if (!rootId) return undefined;
    const memberId = safeNumber(req.params.memberId || req.query.memberId, 0);
    if (!memberId) return sendSafe(res, 400, { success: false, message: 'memberId is required.' });
    if (!(await isInSubtree(rootId, memberId))) {
      return sendSafe(res, 404, { success: false, message: 'Member not found in your tree.' });
    }
    const requestedMonthKey = cleanMonthKey(sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key);
    const path = await buildAncestorPath(rootId, memberId, requestedMonthKey);
    return sendSafe(res, 200, { success: true, data: path });
  } catch {
    return sendSafe(res, 200, { success: true, data: [] });
  }
};

// ---------------------------------------------------------------------------
// GET /territory/:buyerId
// ---------------------------------------------------------------------------
async function computeTerritorySummary(rootId) {
  const tree = await loadTree(rootId);
  const { members } = analyzeTreeCached(tree, rootId, { useStoredLegForHeads: true });
  const ids = [rootId, ...members.map((m) => m.buyer_id)];
  const identityMap = await loadIdentities(ids);
  const pvMap = new Map(members.map((m) => [m.buyer_id, m.pv]));
  const identity = identityMap.get(rootId) || {};

  const territoriesMap = {};
  let defaultLocalFocus = null;

  identityMap.forEach((row) => {
    const state = normalizeValue(row.state) || 'Unknown';
    const district = normalizeValue(row.district) || 'Unknown';
    const tehsil = normalizeValue(row.tehsil) || 'Unknown';
    const postVillage = normalizeValue(row.post_village) || 'Unknown';
    const key = `${state}|${district}|${tehsil}|${postVillage}`;

    if (!territoriesMap[key]) {
      territoriesMap[key] = { state, district, tehsil, post_village: postVillage, count: 0, total_pv: 0, members: [] };
    }
    const memberPv = pvMap.get(Number(row.buyer_id)) || 0;
    territoriesMap[key].count += 1;
    territoriesMap[key].total_pv += memberPv;
    territoriesMap[key].members.push({
      buyer_id: row.buyer_id, name: pickValidName(row.name, tree.nodeMap.get(String(row.buyer_id))?.name) || `Associate #${row.buyer_id}`, mobile_no: pickMobile(row) || null, pv: memberPv
    });

    if (identity.district && String(identity.district).toLowerCase() === district.toLowerCase()) {
      if (!defaultLocalFocus || (identity.post_village && String(identity.post_village).toLowerCase() === postVillage.toLowerCase())) {
        defaultLocalFocus = { state, district, tehsil, post_village: postVillage };
      }
    }
  });

  const territoryList = Object.values(territoriesMap)
    .map((entry) => ({
      ...entry,
      priority: entry.post_village === identity.post_village ? 1 : entry.district === identity.district ? 2 : 3
    }))
    .sort((a, b) => a.priority - b.priority || b.total_pv - a.total_pv || b.count - a.count);

  if (!defaultLocalFocus && territoryList.length > 0) defaultLocalFocus = territoryList[0];

  const rows = [...identityMap.values()];
  return {
    success: true,
    data: {
      buyerId: rootId,
      scopedRoot: rootId,
      default_local_focus: defaultLocalFocus,
      territories: territoryList,
      uniqueStates: [...new Set(rows.map((r) => normalizeValue(r.state)).filter(Boolean))],
      uniqueDistricts: [...new Set(rows.map((r) => normalizeValue(r.district)).filter(Boolean))]
    }
  };
}

exports.getTerritorySummary = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const payload = await cachedCompute(`${rootId}|territory`, HEAVY_CACHE_TTL_MS, () => computeTerritorySummary(rootId));
    return sendSafe(res, 200, payload);
  } catch (error) {
    console.error('Error in getTerritorySummary:', error.message);
    return sendSafe(res, 500, { success: false, message: 'Failed to fetch territory summary.' });
  }
};

// ---------------------------------------------------------------------------
// GET /followup/:buyerId
// ---------------------------------------------------------------------------
async function computeFollowupList(rootId) {
  const tree = await loadTree(rootId);
  const { members } = analyzeTreeCached(tree, rootId, { useStoredLegForHeads: true });
  const inactive = members
    .filter((m) => m.kind === 'inactive')
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));

  const identityMap = await loadIdentities(inactive.map((m) => m.buyer_id));

  const data = inactive.map((node) => {
    const identity = identityMap.get(node.buyer_id) || {};
    return {
      buyer_id: node.buyer_id,
      parent_id: node.parent_id,
      depth: node.depth,
      leg_type: node.leg_type,
      status: node.status,
      name: pickValidName(identity.name, node.name) || `Associate #${node.buyer_id}`,
      self_pv: node.self_pv,
      current_pv: node.self_pv,
      repurchase_amt: node.repurchase_amt,
      mobile_no: pickMobile(identity) || null,
      district: identity.district || null,
      state: identity.state || null,
      post_village: identity.post_village || null,
      curr_pin: identity.curr_pin || null,
      max_pin: identity.max_pin || null,
      highest_pin: identity.highest_pin || 'ASSOCIATE BUYER',
      photo_url: pickPhoto(identity)
    };
  });
  return { success: true, data };
}

exports.getFollowupList = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const payload = await cachedCompute(`${rootId}|followup`, LIST_CACHE_TTL_MS * 2, () => computeFollowupList(rootId));
    return sendSafe(res, 200, payload);
  } catch (error) {
    console.error('Error in getFollowupList:', error.message);
    return sendSafe(res, 200, { success: true, data: [] });
  }
};

// ---------------------------------------------------------------------------
// GET /turnover-history
// ---------------------------------------------------------------------------
exports.getTurnoverHistory = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;
    const rows = await fetchTurnoverRows(rootId, 12);
    return sendSafe(res, 200, { success: true, data: rows });
  } catch {
    return sendSafe(res, 500, { success: false, message: 'Failed to fetch turnover history.' });
  }
};

// ---------------------------------------------------------------------------
// POST /photo
// ---------------------------------------------------------------------------
exports.updateCustomPhoto = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, null);
    if (!rootId) return undefined;

    const targetId = safeNumber(req.body?.buyerId || req.body?.buyer_id, rootId) || rootId;
    const photoUrl = String(req.body?.custom_photo_url || req.body?.photoUrl || req.body?.photo_url || '').trim();

    if (!photoUrl) return sendSafe(res, 400, { success: false, message: 'custom_photo_url is required.' });
    if (!photoUrl.startsWith('http://') && !photoUrl.startsWith('https://') && !photoUrl.startsWith('/uploads/')) {
      return sendSafe(res, 400, { success: false, message: 'Invalid photo URL.' });
    }
    if (!(await isInSubtree(rootId, targetId))) {
      return sendSafe(res, 403, { success: false, message: 'You can only update photos in your own tree.' });
    }

    const member = await RcmIdentity.findByPk(targetId);
    if (!member) return sendSafe(res, 404, { success: false, message: 'Member not found.' });

    member.custom_photo_url = photoUrl;
    member.updated_at = new Date();
    await member.save();

    dropIdentityCache(targetId);
    invalidateResponseCache(rootId);

    return sendSafe(res, 200, {
      success: true,
      message: 'Custom photo updated.',
      data: { buyer_id: targetId, custom_photo_url: photoUrl }
    });
  } catch {
    return sendSafe(res, 400, { success: false, message: 'Failed to update custom photo.' });
  }
};

// ---------------------------------------------------------------------------
// Canonical Aliases & Exports
// ---------------------------------------------------------------------------
exports.getOverview = exports.getLifelinesOverview;
exports.getTreeChildren = exports.getLifelinesChildren;
exports.getMemberDetail = exports.getMemberFullProfile;
exports.assistantQuery = exports.getAssistantQuery;
exports.activePurchasers = exports.getActivePurchasers;
exports.getNewJoinings = getNewJoinings;
exports.newJoinings = getNewJoinings;
exports.getNewJoiningsList = getNewJoinings;


const hardRefreshAllCaches = (rootId) => {
  try { if (typeof invalidateResponseCache === 'function') invalidateResponseCache(rootId); } catch {}
  try { if (typeof exports.invalidateTree === 'function') exports.invalidateTree(rootId); } catch {}
  try {
    if (typeof globalGraph !== 'undefined') globalGraph = null;
    if (typeof refreshGlobalGraph === 'function') refreshGlobalGraph(true).catch(() => {});
  } catch {}
};

setImmediate(() => {
  try {
    const _sc = require('../services/rcmGroupScraper');
    if (typeof _sc.setCacheInvalidator === 'function') {
      _sc.setCacheInvalidator(hardRefreshAllCaches);
    }
  } catch {}
});
