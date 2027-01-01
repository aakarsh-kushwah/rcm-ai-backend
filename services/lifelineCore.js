const { pickBestPhoto } = require('./rcmAvatarService');
'use strict';
/* rcm-patch-v2 */
const sanitizeMonthKeyParam = (v) => {
  if (!v || typeof v === 'object') return '';
  const s = String(v).trim();
  if (!s || s === '[object Object]' || s === 'undefined' || s === 'null') return '';
  const m = s.replace(/\D/g, '').slice(0, 6);
  return /^\d{6}$/.test(m) ? m : '';
};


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
const portalGovernor = require('../services/portalGovernor');
const postSyncSnapshotCooldown = new Map();

function triggerPostCrawlSweepSafe() {
  try {
    const pvWatcher = require('./pvWatcherService');
    if (pvWatcher && typeof pvWatcher.runDbReconcileSweep === 'function') {
      pvWatcher.runDbReconcileSweep().catch(() => {});
    }
  } catch {}
}

function evictMapFifo(map, maxSize = 3000) {
  while (map.size > maxSize) {
    const firstKey = map.keys().next().value;
    if (firstKey === undefined) break;
    map.delete(firstKey);
  }
}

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

async function fetchInstantLoginMacro(session, buyerId, timeoutMs = 3500) {
  const { month, year } = getIstYearMonth();
  let cachedName = '';
  let cachedTotalPv = 0;
  let cachedSelfPv = 0;
  let cachedPin = '';
  try {
    const idRows = await select(
      'SELECT name, curr_pin, highest_pin, photo_url, kyc_status, join_date, proposer_id, proposer_name, sponsor_id, sponsor_name FROM rcm_identities WHERE buyer_id = :id LIMIT 1',
      { id: Number(buyerId) }
    ).catch(() => []);
    const stRows = await select(
      'SELECT macro_pv FROM rcm_sync_state WHERE owner_id = :id ORDER BY updated_at DESC LIMIT 1',
      { id: Number(buyerId) }
    ).catch(() => []);
    if (idRows[0]) {
      cachedName = idRows[0].name || '';
      cachedPin = idRows[0].curr_pin || idRows[0].highest_pin || '';
    }
    if (stRows[0]) {
      cachedTotalPv = safeNumber(stRows[0].macro_pv, 0);
    }
  } catch {}

  const liveSnap = await withTimeout(
    typeof rcmGroupScraper.fetchPvOnlyFull === 'function'
      ? rcmGroupScraper.fetchPvOnlyFull(session, buyerId, month, year)
      : Promise.resolve({ ok: false }),
    timeoutMs,
    { ok: false }
  );

  const totalPv = liveSnap?.ok ? round2(liveSnap.groupPv || 0) : cachedTotalPv;
  const selfPv = liveSnap?.ok ? round2(liveSnap.selfPv || 0) : cachedSelfPv;
  const name = cachedName || `Associate #${buyerId}`;
  const pin = cachedPin || 'ASSOCIATE BUYER';

  return {
    buyerId,
    associateName: name,
    currPin: pin,
    maxPin: pin,
    pinLevel: pin,
    totalPv,
    selfPv,
    directLegs: [],
    identity: {
      name,
      curr_pin: pin,
      highest_pin: pin,
      buyer_id: buyerId
    }
  };
}
async function fetchMacroSafe(session, buyerId) {
  if (typeof rcmGroupScraper.fetchMacroPvAndProfile === 'function') {
    return await rcmGroupScraper.fetchMacroPvAndProfile(session, buyerId);
  }
  if (typeof rcmGroupScraper.syncOverviewFast === 'function') {
    // Instant login path: return quickly with live PV + DB cache, run full overview in background
    if (session && session._instantLogin) {
      setImmediate(() => {
        rcmGroupScraper.syncOverviewFast({
          session,
          buyerId,
          month: getIstYearMonth().month,
          year: getIstYearMonth().year
        }).then(() => invalidateTree(buyerId)).catch(() => {});
      });
      return await fetchInstantLoginMacro(session, buyerId, 3200);
    }
    const overview = await rcmGroupScraper.syncOverviewFast({
      session,
      buyerId,
      month: getIstYearMonth().month,
      year: getIstYearMonth().year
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

const deltaCrawlGateMap = new Map();
const DELTA_GATE_COOLDOWN_MS = Number(process.env.DELTA_GATE_COOLDOWN_MS || 15 * 60 * 1000);

function triggerBackgroundDeltaCrawl(session, buyerId, macroInfo = {}) {
  if (String(process.env.OFFLOAD_CRAWLS_TO_WORKER || '').toLowerCase() === 'true') {
    try {
      const sessSvc = require('./rcmSessionService');
      if (sessSvc && typeof sessSvc.bumpSessionCheckNow === 'function') {
        sessSvc.bumpSessionCheckNow(buyerId).catch(() => {});
      }
    } catch {}
    return true;
  }
  const forceSync = Boolean(macroInfo?.force || macroInfo?.forceFullCrawl);
  const crawlCtx = forceSync
    ? { engine: 'manual-crawl', priority: 'user' }
    : { engine: 'bg-crawl', priority: 'background' };
  const govGate = portalGovernor.canRunBackground(crawlCtx);
  if (!govGate.allowed) {
    emitProgress('LIFELINES_SYNC_PROGRESS', {
      buyerId,
      status: 'completed',
      paused: true,
      percent: 100,
      isComplete: true,
      message: 'Showing latest synced data.'
    });
    return false;
  }
  const crawlKey = String(buyerId);
  if (activeBackgroundCrawls.has(crawlKey)) return false;
  if (activeBackgroundCrawls.size >= MAX_CONCURRENT_CRAWLS) return false;
  activeBackgroundCrawls.add(crawlKey);
  setImmediate(async () => {
    let didMutate = false;
    try {
      const liveTotalPv = Number(firstDefined(macroInfo?.totalPv, macroInfo?.total_pv, 0)) || 0;
      const liveSelfPv = Number(firstDefined(macroInfo?.selfPv, macroInfo?.self_pv, 0)) || 0;

      if (!forceSync) {
        const gateHit = deltaCrawlGateMap.get(crawlKey);
        if (gateHit && Date.now() - gateHit.at < DELTA_GATE_COOLDOWN_MS) {
          if (liveTotalPv <= 0 || (Math.abs(liveTotalPv - gateHit.totalPv) <= 0.05 && Math.abs(liveSelfPv - gateHit.selfPv) <= 0.05)) {
            emitProgress('LIFELINES_SYNC_PROGRESS', { buyerId, status: 'completed', percent: 100, isComplete: true, message: 'Data is already up to date.' });
            return;
          }
        }

        const ym = getIstYearMonth();
        const mKey = `${ym.year}${String(ym.month).padStart(2, '0')}`;
        const [[stRow]] = await sequelize.query(
          'SELECT macro_pv, processed_pv, buyers, updated_at FROM rcm_sync_state WHERE owner_id = :id AND month_key = :mk LIMIT 1',
          { replacements: { id: Number(buyerId), mk: mKey } }
        ).catch(() => [[]]);
        const [[rootRow]] = await sequelize.query(
          'SELECT self_pv FROM rcm_downline_nodes WHERE buyer_id = :id LIMIT 1',
          { replacements: { id: Number(buyerId) } }
        ).catch(() => [[]]);

        const dbMacroPv = Number(stRow?.macro_pv || 0);
        const dbProcessedPv = Number(stRow?.processed_pv || 0);
        const dbSelfPv = Number(rootRow?.self_pv || 0);

        if (stRow && Number(stRow.buyers || 0) > 0 && liveTotalPv > 0) {
          const pvSame = Math.abs(liveTotalPv - dbMacroPv) <= 0.05 && Math.abs(liveTotalPv - dbProcessedPv) <= 0.05;
          const selfSame = Math.abs(liveSelfPv - dbSelfPv) <= 0.05;
          if (pvSame && selfSame) {
            deltaCrawlGateMap.set(crawlKey, { at: Date.now(), totalPv: liveTotalPv, selfPv: liveSelfPv });
            evictMapFifo(deltaCrawlGateMap, 3000);
            emitProgress('LIFELINES_SYNC_PROGRESS', { buyerId, status: 'completed', percent: 100, isComplete: true, message: 'Data is already up to date.' });
            return;
          }
        }

        if (liveTotalPv > 0 && Math.abs(liveTotalPv - dbMacroPv) > 0.05) {
          await sequelize.query(
            `UPDATE rcm_sync_state
                SET macro_pv = :macroPv,
                    residual_pv = GREATEST(0, ROUND(:macroPv - processed_pv, 2)),
                    state = IF(ABS(:macroPv - processed_pv) > 0.05, 'BOUNDED', state),
                    updated_at = NOW()
              WHERE owner_id = :id AND month_key = :mk`,
            { replacements: { macroPv: liveTotalPv, id: Number(buyerId), mk: mKey } }
          ).catch(() => {});
        }
      }

      didMutate = true;
      await portalGovernor.runWithContext(crawlCtx, () => scrapeGroupSafe(session, buyerId, macroInfo));
      triggerPostCrawlSweepSafe();
      if (liveTotalPv > 0) {
        deltaCrawlGateMap.set(crawlKey, { at: Date.now(), totalPv: liveTotalPv, selfPv: liveSelfPv });
        evictMapFifo(deltaCrawlGateMap, 3000);
      }
      if (typeof syncSingleRootSnapshot === 'function' && String(process.env.ENABLE_POST_SYNC_SNAPSHOT || 'false').toLowerCase() === 'true' && String(process.env.SERVER_ROLE || 'all').toLowerCase() !== 'api') {
        const snapKey = String(buyerId);
        const lastSnapAt = postSyncSnapshotCooldown.get(snapKey) || 0;
        if (Date.now() - lastSnapAt > 6 * 60 * 60 * 1000) {
          postSyncSnapshotCooldown.set(snapKey, Date.now());
          evictMapFifo(postSyncSnapshotCooldown, 3000);
          const snapTimer = setTimeout(() => {
            syncSingleRootSnapshot(buyerId).catch(() => {});
          }, 25000);
          if (typeof snapTimer.unref === 'function') snapTimer.unref();
        }
      }
    } catch (err) {
      const isPortalStop = err && (err.message === 'PORTAL_PAUSED' || err.message === 'PORTAL_BLOCKED');
      if (isPortalStop) {
        console.warn(`[BACKGROUND CRAWL PAUSED] buyer=${buyerId}: ${err.code || err.message}`);
        try {
          emitProgress('LIFELINES_SYNC_PROGRESS', {
            buyerId,
            status: 'completed',
            paused: true,
            percent: 100,
            isComplete: true,
            message: 'Showing latest synced data.'
          });
        } catch { /* ignore socket errors */ }
      } else {
        console.error('[BACKGROUND CRAWL ERROR]:', err.message);
        try {
          emitProgress('LIFELINES_SYNC_PROGRESS', {
            buyerId,
            status: 'error',
            isComplete: true,
            message: 'Tree sync failed.'
          });
        } catch { /* ignore socket errors */ }
      }
    } finally {
      activeBackgroundCrawls.delete(crawlKey);
      if (didMutate) invalidateTree(buyerId);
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
      month: getIstYearMonth().month,
      year: getIstYearMonth().year,
      forceFullCrawl: null,
      onComplete: ({ phase, count, isComplete, error }) => {
        invalidateTree(buyerId);
        if (!error && isComplete) triggerPostCrawlSweepSafe();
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

function getIstYearMonth(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit'
    }).formatToParts(d);
    const year = Number(parts.find((p) => p.type === 'year')?.value);
    const month = Number(parts.find((p) => p.type === 'month')?.value);
    if (year && month) return { year, month };
  } catch {}
  const ist = new Date(d.getTime() + 19800000);
  return { year: ist.getUTCFullYear(), month: ist.getUTCMonth() + 1 };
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
  const { year, month } = getIstYearMonth(new Date());
  const currentKey = `${year}${String(month).padStart(2, '0')}`;
  const prev = new Date(Date.UTC(year, month - 2, 1));
  const closedKey = `${prev.getUTCFullYear()}${String(prev.getUTCMonth() + 1).padStart(2, '0')}`;
  return { currentKey, closedKey };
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
const GRAPH_TTL_MS = 6 * 60 * 60 * 1000;
const GRAPH_MIN_RELOAD_MS = Math.max(60 * 1000, Number(process.env.GRAPH_MIN_RELOAD_MS) || 15 * 60 * 1000);
const GRAPH_FAIL_BACKOFF_MS = 60 * 1000;
const TREE_TTL_MS = 6 * 60 * 60 * 1000;
const PAST_TREE_TTL_MS = 12 * 60 * 60 * 1000;
const EMPTY_TREE_RECHECK_MS = 10 * 1000;
const FRESH_MISS_COOLDOWN_MS = 15 * 1000;
const MAX_CACHED_TREES = Math.min(Math.max(Math.floor(safeNumber(process.env.LIFELINES_MAX_CACHED_TREES, 5)), 2), 20);
const MAX_CACHED_PAST_TREES = 4;

const RESPONSE_CACHE_MAX = 300;
const SEARCH_CACHE_TTL_MS = 60 * 1000;
const LIST_CACHE_TTL_MS = 3 * 60 * 1000;
const HEAVY_CACHE_TTL_MS = 15 * 60 * 1000;
const RECENT_JOIN_TTL_MS = 5 * 60 * 1000;

const IDENTITY_CACHE_TTL_MS = 30 * 60 * 1000;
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
  const ovCache = global.__ovFastCache;
  if (rootId === undefined || rootId === null) {
    responseCache.clear();
    if (ovCache && typeof ovCache.clear === 'function') ovCache.clear();
    return;
  }
  const prefix = `${rootId}|`;
  for (const k of responseCache.keys()) {
    if (k.startsWith(prefix)) responseCache.delete(k);
  }
  if (ovCache && typeof ovCache.keys === 'function') {
    const ovPrefix = `${rootId}:`;
    for (const k of ovCache.keys()) {
      if (String(k).startsWith(ovPrefix)) ovCache.delete(k);
    }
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

const pickPhoto = (identity = {}) => pickBestPhoto(identity);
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
  const startedAt = Date.now();
  const dbNowRows = await select("SELECT DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s') AS dbNow").catch(() => []);
  const dbSyncedAt = dbNowRows?.[0]?.dbNow || null;
  const cols = columnSql(await getNodeColumns());
  const nodeMap = new Map();
  const childrenMap = new Map();
  const joinIndex = new Map();

  const BATCH_SIZE = 4000;
  let lastId = null;
  let totalRows = 0;

  while (true) {
    const sql = lastId === null
      ? `SELECT ${cols} FROM rcm_downline_nodes ORDER BY buyer_id ASC LIMIT ${BATCH_SIZE}`
      : `SELECT ${cols} FROM rcm_downline_nodes WHERE buyer_id > :lastId ORDER BY buyer_id ASC LIMIT ${BATCH_SIZE}`;
    const rows = await select(sql, lastId === null ? {} : { lastId });
    if (!Array.isArray(rows) || rows.length === 0) break;

    for (let i = 0; i < rows.length; i += 1) {
      if (i > 0 && i % 1000 === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const row = rows[i];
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

    totalRows += rows.length;
    const nextLastId = rows[rows.length - 1].buyer_id;
    if (rows.length < BATCH_SIZE || nextLastId === lastId) break;
    lastId = nextLastId;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  console.log(`[GRAPH BUILD] rows=${totalRows} ms=${Date.now() - startedAt}`);
  return { nodeMap, childrenMap, joinIndex, builtAt: Date.now(), dbSyncedAt };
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

let globalGraphDeltaInflight = null;
async function patchGlobalGraphDelta() {
  if (!globalGraph || !globalGraph.value) return refreshGlobalGraph();
  if (globalGraphInflight) return globalGraphInflight;
  if (globalGraphDeltaInflight) return globalGraphDeltaInflight;

  const p = (async () => {
    const startedAt = Date.now();
    const graph = globalGraph.value;
    const desc = await getNodeDesc();
    const tsCol = desc.updated_at ? 'updated_at' : (desc.last_synced_at ? 'last_synced_at' : null);

    if (!tsCol || !graph.dbSyncedAt) {
      triggerBackgroundRefresh();
      return graph;
    }

    const dbNowRows = await select("SELECT DATE_FORMAT(NOW(), '%Y-%m-%d %H:%i:%s') AS dbNow").catch(() => []);
    const nextDbNow = dbNowRows?.[0]?.dbNow || graph.dbSyncedAt;
    const cols = columnSql(await getNodeColumns());
    const rows = await select(
      `SELECT ${cols} FROM rcm_downline_nodes WHERE \`${tsCol}\` >= DATE_SUB(:since, INTERVAL 15 SECOND) ORDER BY buyer_id ASC LIMIT 5001`,
      { since: graph.dbSyncedAt }
    );

    if (!Array.isArray(rows) || rows.length === 0) {
      graph.dbSyncedAt = nextDbNow;
      globalGraph.seq = graphInvalidationSeq;
      return graph;
    }

    if (rows.length > 5000) {
      console.log(`[GRAPH DELTA] rows>5000, scheduling stale-while-revalidate full refresh`);
      triggerBackgroundRefresh();
      return graph;
    }

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const key = String(row.buyer_id);
      const prevNode = graph.nodeMap.get(key);
      const nextNode = normalizeNode(row, 0);
      graph.nodeMap.set(key, nextNode);

      if (prevNode && prevNode.parent_id !== null && prevNode.parent_id !== prevNode.buyer_id) {
        const oldPKey = String(prevNode.parent_id);
        const oldList = graph.childrenMap.get(oldPKey);
        if (oldList) {
          const idx = oldList.findIndex((c) => c.buyer_id === nextNode.buyer_id);
          if (idx !== -1) oldList.splice(idx, 1);
        }
      }

      if (nextNode.parent_id !== null && nextNode.parent_id !== nextNode.buyer_id) {
        const newPKey = String(nextNode.parent_id);
        let newList = graph.childrenMap.get(newPKey);
        if (!newList) {
          newList = [];
          graph.childrenMap.set(newPKey, newList);
        }
        const existingIdx = newList.findIndex((c) => c.buyer_id === nextNode.buyer_id);
        if (existingIdx !== -1) newList[existingIdx] = nextNode;
        else newList.push(nextNode);
      }

      if (!prevNode) {
        let joined = nextNode.join_date ? parseDateLoose(nextNode.join_date) : null;
        if (!joined && nextNode.is_baseline === 0 && nextNode.discovered_at) joined = parseDateLoose(nextNode.discovered_at);
        if (joined) {
          const mk = monthKeyOf(joined);
          let bucket = graph.joinIndex.get(mk);
          if (!bucket) {
            bucket = [];
            graph.joinIndex.set(mk, bucket);
          }
          bucket.push(nextNode.buyer_id);
        }
      }
    }

    graph.dbSyncedAt = nextDbNow;
    graph.builtAt = Date.now();
    globalGraph.at = Date.now();
    globalGraph.seq = graphInvalidationSeq;
    treeCache.clear();
    console.log(`[GRAPH DELTA] patched=${rows.length} ms=${Date.now() - startedAt}`);
    return graph;
  })().finally(() => {
    if (globalGraphDeltaInflight === p) globalGraphDeltaInflight = null;
  });

  globalGraphDeltaInflight = p;
  return p;
}

function isGraphStale(entry) {
  return entry.seq !== graphInvalidationSeq || Date.now() - entry.at >= GRAPH_TTL_MS;
}

// PREWARM_GLOBAL_GRAPH_ON_BOOT: opt-in only (LIFELINES_WARM_GRAPH=true) to prevent 500MB+ boot RAM spikes
if (String(process.env.LIFELINES_WARM_GRAPH || 'false').toLowerCase() === 'true' && String(process.env.SERVER_ROLE || 'all').toLowerCase() !== 'api') {
  const prewarmTimer = setTimeout(() => {
    if (!globalGraph && !globalGraphInflight) {
      refreshGlobalGraph().catch(() => {});
    }
  }, 15000);
  if (typeof prewarmTimer.unref === 'function') prewarmTimer.unref();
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

async function sliceSubtreeFromGraphAsync(graph, rootId) {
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
    if (qi > 0 && qi % 1500 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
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

async function buildOwnerTreeFromDb(rootId) {
  const rootNum = Number(rootId);
  const rootKey = String(rootNum);
  const startedAt = Date.now();
  const cols = columnSql(await getNodeColumns());
  const nodeMap = new Map();
  const childrenMap = new Map();
  const joinIndex = new Map();

  const addNodeToMaps = (row, depthOverride = null) => {
    if (!row || row.buyer_id === undefined || row.buyer_id === null) return;
    const k = String(row.buyer_id);
    if (nodeMap.has(k)) return;
    const node = normalizeNode(row, depthOverride ?? 0);
    if (depthOverride !== null) node.depth = depthOverride;
    nodeMap.set(k, node);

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
  };

  const rootRows = await select(
    `SELECT ${cols} FROM rcm_downline_nodes WHERE buyer_id = :id LIMIT 1`,
    { id: rootNum }
  ).catch(() => []);
  if (!Array.isArray(rootRows) || rootRows.length === 0) {
    return { nodeMap, childrenMap, joinIndex, builtAt: Date.now(), truncated: false };
  }
  addNodeToMaps(rootRows[0], 0);

  const memberRows = await select(
    'SELECT buyer_id, depth FROM rcm_tree_members WHERE owner_id = :owner',
    { owner: rootNum }
  ).catch(() => []);

  const depthById = new Map();
  const ids = [];
  for (const r of memberRows || []) {
    const bid = Number(r.buyer_id);
    if (!(bid > 0) || bid === rootNum) continue;
    depthById.set(String(bid), Number(r.depth || 1));
    ids.push(bid);
  }

  const CHUNK = 4000;
  if (ids.length > 0) {
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      const rows = await select(
        `SELECT ${cols} FROM rcm_downline_nodes WHERE buyer_id IN (:ids)`,
        { ids: part }
      ).catch(() => []);
      for (const row of rows || []) {
        addNodeToMaps(row, depthById.get(String(row.buyer_id)) ?? 1);
      }
      if (i > 0 && i % (CHUNK * 3) === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  } else {
    const directRows = await select(
      `SELECT ${cols} FROM rcm_downline_nodes WHERE parent_id = :pStr`,
      { pStr: rootKey }
    ).catch(() => []);
    for (const row of directRows || []) addNodeToMaps(row, 1);
  }

  const builtAt = Date.now();
  if (ids.length >= 5000) {
    console.log(`[TREE BUILD SCOPED] owner=${rootNum} nodes=${nodeMap.size} ms=${builtAt - startedAt}`);
  }
  return { nodeMap, childrenMap, joinIndex, builtAt, truncated: false };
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

  const building = (async () => {
    if (!fresh && ref.value && (Date.now() - ref.at) < GRAPH_MIN_RELOAD_MS) {
      return ref.value;
    }
    const value = await buildOwnerTreeFromDb(rootId);
    ref.value = value;
    ref.at = Date.now();
    if (value.nodeMap.size > 0) prewarmTree(value, rootId);
    return value;
  })().finally(() => {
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

const LIVE_MACRO_TTL_MS = 15 * 1000;
const liveMacroCache = new Map();
const liveMacroInflight = new Map();

function patchGlobalGraphNodes(rootId, patch = {}) {
  const applyToNodeMap = (nodeMap) => {
    if (!nodeMap || typeof nodeMap.get !== 'function') return;
    const rootNode = nodeMap.get(String(rootId));
    if (rootNode) {
      if (patch.monthKey) rootNode.month_key = patch.monthKey;
      if (patch.totalPv !== undefined && patch.totalPv !== null && safeNumber(patch.totalPv, 0) > 0) {
        rootNode.total_group_pv = round2(patch.totalPv);
      }
      if (patch.selfPv !== undefined && patch.selfPv !== null) {
        const spv = round2(patch.selfPv);
        rootNode.self_pv = spv;
        rootNode.pv = spv;
      }
      if (patch.selfAmt !== undefined && patch.selfAmt !== null && safeNumber(patch.selfAmt, 0) > 0) {
        rootNode.repurchase_amt = round2(patch.selfAmt);
      }
    }
    if (Array.isArray(patch.directKids)) {
      for (const kid of patch.directKids) {
        if (!kid || !kid.id) continue;
        const kidNode = nodeMap.get(String(kid.id));
        if (kidNode) {
          if (patch.monthKey) kidNode.month_key = patch.monthKey;
          kidNode.total_group_pv = round2(safeNumber(kid.groupPv, 0));
        }
      }
    }
  };

  if (globalGraph && globalGraph.value && globalGraph.value.nodeMap) {
    applyToNodeMap(globalGraph.value.nodeMap);
  }
  const cachedTree = treeCache.get(String(rootId));
  if (cachedTree && cachedTree.value && cachedTree.value.nodeMap) {
    applyToNodeMap(cachedTree.value.nodeMap);
  }
}

async function syncLivePortalMacro({ rootId, session = null, force = false, month = null, year = null } = {}) {
  const rootNum = Number(rootId);
  if (!rootNum) return { ok: false, hasSession: false };

  const istParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit'
  }).formatToParts(new Date());
  const y = Number(year || istParts.find((p) => p.type === 'year')?.value) || new Date().getFullYear();
  const m = Number(month || istParts.find((p) => p.type === 'month')?.value) || (new Date().getMonth() + 1);
  const monthKey = `${y}${String(m).padStart(2, '0')}`;
  const yearMonth = `${y}-${String(m).padStart(2, '0')}`;
  const cacheKey = `${rootNum}:${monthKey}`;

  if (!force) {
    const hit = liveMacroCache.get(cacheKey);
    if (hit && Date.now() - hit.at < LIVE_MACRO_TTL_MS) {
      return { ...hit.data, fromCache: true };
    }
  }

  if (liveMacroInflight.has(cacheKey)) {
    return liveMacroInflight.get(cacheKey);
  }

  const run = (async () => {
    const activeSession = session || (await withTimeout(retrieveSessionSafely(rootNum), 2500, null));
    if (!activeSession) {
      return { ok: false, hasSession: false, sessionExpired: true };
    }

    const [pvSnap, selfInfoSnap, directKidsRes] = await Promise.all([
      typeof rcmGroupScraper.fetchPvOnlyFull === 'function'
        ? withTimeout(rcmGroupScraper.fetchPvOnlyFull(activeSession, rootNum, m, y), 4000, { ok: false })
        : Promise.resolve({ ok: false }),
      typeof rcmGroupScraper.fetchDistributorInfo === 'function'
        ? withTimeout(rcmGroupScraper.fetchDistributorInfo(activeSession, rootNum).catch(() => ({ ok: false })), 3500, { ok: false })
        : Promise.resolve({ ok: false }),
      typeof rcmGroupScraper.fetchPvChildren === 'function'
        ? withTimeout(
            rcmGroupScraper.fetchPvChildren(activeSession, rootNum, m, y)
              .then((rows) => ({ ok: Array.isArray(rows), rows: Array.isArray(rows) ? rows : [] }))
              .catch(() => ({ ok: false, rows: [] })),
            4500,
            { ok: false, rows: [] }
          )
        : Promise.resolve({ ok: false, rows: [] })
    ]);

    if (!pvSnap || !pvSnap.ok) {
      return { ok: false, hasSession: true, sessionExpired: false, liveCheckSkipped: true };
    }

    const livePv = round2(safeNumber(pvSnap.groupPv, 0));
    const liveSelfPv = round2(safeNumber(pvSnap.selfPv, 0));
    const infoSelfPv = selfInfoSnap && selfInfoSnap.ok ? round2(safeNumber(selfInfoSnap.selfPv, 0)) : 0;
    const exactSelfAmt = round2(selfInfoSnap && selfInfoSnap.ok ? safeNumber(selfInfoSnap.amt, 0) : 0);

    const directKids = directKidsRes && directKidsRes.ok
      ? directKidsRes.rows
          .map((kid) => {
            const id = Number(kid && (kid.id || kid.buyer_id));
            if (!id) return null;
            return {
              id,
              groupPv: round2(safeNumber(firstDefined(kid.groupPv, kid.total_group_pv, kid.pv), 0)),
              name: kid.name || null
            };
          })
          .filter(Boolean)
      : [];

    let exactSelfPv = null;
    let selfPvVerified = false;
    if (infoSelfPv > 0) {
      exactSelfPv = infoSelfPv;
      selfPvVerified = true;
    } else if (liveSelfPv > 0) {
      exactSelfPv = liveSelfPv;
      selfPvVerified = true;
    } else if (directKidsRes && directKidsRes.ok && directKids.length > 0 && livePv > 0) {
      const kidsSum = round2(directKids.reduce((sum, k) => sum + safeNumber(k.groupPv, 0), 0));
      const derived = round2(livePv - kidsSum);
      if (derived >= 0) {
        exactSelfPv = derived;
        selfPvVerified = true;
      }
    }

    const legsById = {};
    for (const k of directKids) legsById[String(k.id)] = k.groupPv;

    // Resolve Leg A / Leg B PVs for monthly turnover history
    let legAPv = null;
    let legBPv = null;
    if (directKids.length > 0) {
      const nodeMap = globalGraph && globalGraph.value ? globalGraph.value.nodeMap : null;
      for (const k of directKids) {
        const lt = String(nodeMap?.get(String(k.id))?.leg_type || '').trim().toUpperCase();
        if ((lt === 'A' || lt === '1' || lt === 'LEG A' || lt === 'MAIN') && legAPv === null) legAPv = k.groupPv;
        else if ((lt === 'B' || lt === '2' || lt === 'LEG B' || lt === 'OTHER') && legBPv === null) legBPv = k.groupPv;
      }
      if (legAPv === null && directKids[0]) legAPv = directKids[0].groupPv;
      if (legBPv === null && directKids[1]) legBPv = directKids[1].groupPv;
    }

    const now = new Date();
    const writes = [];

    if (sequelize) {
      if (livePv > 0) {
        writes.push(
          sequelize.query(
            `UPDATE rcm_sync_state
                SET macro_pv = :macroPv,
                    residual_pv = GREATEST(0, ROUND(:macroPv - processed_pv, 2)),
                    state = IF(ABS(:macroPv - processed_pv) > 0.05, 'BOUNDED', state),
                    updated_at = :now
              WHERE owner_id = :owner AND month_key = :monthKey`,
            { replacements: { macroPv: livePv, now, owner: rootNum, monthKey } }
          ).catch(() => {})
        );
      }

      writes.push((async () => {
        const colSet = new Set(await getNodeColumns().catch(() => []));
        const rootSets = [];
        const rootParams = { id: rootNum, now, monthKey };
        if (livePv > 0 && colSet.has('total_group_pv')) {
          rootSets.push('total_group_pv = :livePv');
          rootParams.livePv = livePv;
        }
        if (selfPvVerified && colSet.has('self_pv')) {
          rootSets.push('self_pv = :exactSelfPv');
          rootParams.exactSelfPv = exactSelfPv;
        }
        if (selfPvVerified && colSet.has('current_pv')) {
          rootSets.push('current_pv = :exactSelfPv');
          rootParams.exactSelfPv = exactSelfPv;
        }
        if (exactSelfAmt > 0 && colSet.has('repurchase_amt')) {
          rootSets.push('repurchase_amt = :exactSelfAmt');
          rootParams.exactSelfAmt = exactSelfAmt;
        }
        if (exactSelfAmt > 0 && colSet.has('self_repurchase_amt')) {
          rootSets.push('self_repurchase_amt = :exactSelfAmt');
          rootParams.exactSelfAmt = exactSelfAmt;
        }
        const cleanInfoName =
          selfInfoSnap && selfInfoSnap.ok && selfInfoSnap.name && !/^Associate\s*#/i.test(String(selfInfoSnap.name).trim())
            ? String(selfInfoSnap.name).trim().slice(0, 100)
            : null;
        if (cleanInfoName && colSet.has('name')) {
          rootSets.push(`name = IF(name IS NULL OR TRIM(name) = '' OR name LIKE 'Associate #%', :cleanInfoName, name)`);
          rootParams.cleanInfoName = cleanInfoName;
        }
        if (colSet.has('month_key')) rootSets.push('month_key = :monthKey');
        if (colSet.has('last_synced_at')) rootSets.push('last_synced_at = :now');

        if (rootSets.length > 0) {
          const [updRes] = await sequelize.query(
            `UPDATE rcm_downline_nodes SET ${rootSets.join(', ')} WHERE buyer_id = :id`,
            { replacements: rootParams }
          ).catch(() => [{ affectedRows: 1 }]);
          if (Number(updRes && updRes.affectedRows) === 0) {
            const insSelf = selfPvVerified ? round2(exactSelfPv) : 0;
            const insGpv = livePv > 0 ? round2(livePv) : insSelf;
            const insAmt = exactSelfAmt > 0 ? round2(exactSelfAmt) : 0;
            await sequelize.query(
              `INSERT INTO rcm_downline_nodes
                 (buyer_id, parent_id, root_buyer_id, leg_type, level, name,
                  total_group_pv, self_pv, current_pv, pv, repurchase_amt, self_repurchase_amt,
                  status, month_key, is_baseline, discovered_at, last_synced_at)
               VALUES
                 (:id, NULL, :id, NULL, 0, :nm,
                  :gpv, :spv, :spv, :ipv, :amt, :amt,
                  1, :monthKey, 0, :now, :now)
               ON DUPLICATE KEY UPDATE
                 total_group_pv = VALUES(total_group_pv),
                 self_pv = IF(VALUES(self_pv) > 0, VALUES(self_pv), self_pv),
                 current_pv = IF(VALUES(current_pv) > 0, VALUES(current_pv), current_pv),
                 repurchase_amt = IF(VALUES(repurchase_amt) > 0, VALUES(repurchase_amt), repurchase_amt),
                 self_repurchase_amt = IF(VALUES(self_repurchase_amt) > 0, VALUES(self_repurchase_amt), self_repurchase_amt),
                 name = IF(name IS NULL OR TRIM(name) = '' OR name LIKE 'Associate #%', VALUES(name), name),
                 month_key = VALUES(month_key),
                 last_synced_at = VALUES(last_synced_at)`,
              {
                replacements: {
                  id: rootNum,
                  nm: cleanInfoName || `Associate #${rootNum}`,
                  gpv: insGpv,
                  spv: insSelf,
                  ipv: Math.min(16777215, Math.max(0, Math.round(insSelf))),
                  amt: insAmt,
                  monthKey,
                  now
                }
              }
            ).catch(() => {});
          }
        }
        if (cleanInfoName) {
          await sequelize.query(
            `UPDATE rcm_identities
                SET name = :nm
              WHERE buyer_id = :id
                AND (name IS NULL OR TRIM(name) = '' OR name LIKE 'Associate #%')`,
            { replacements: { nm: cleanInfoName, id: rootNum } }
          ).catch(() => {});
        }

        if (directKids.length > 0) {
          await Promise.all(
            directKids.map((kid) => {
              const kidSets = [];
              const kidParams = { id: kid.id, kidPv: kid.groupPv, now, monthKey };
              if (colSet.has('total_group_pv')) kidSets.push('total_group_pv = :kidPv');
              if (colSet.has('group_pv')) kidSets.push('group_pv = :kidPv');
              if (colSet.has('month_key')) kidSets.push('month_key = :monthKey');
              if (colSet.has('last_synced_at')) kidSets.push('last_synced_at = :now');
              if (kidSets.length === 0) return Promise.resolve();
              return sequelize.query(
                `UPDATE rcm_downline_nodes SET ${kidSets.join(', ')} WHERE buyer_id = :id`,
                { replacements: kidParams }
              ).catch(() => {});
            })
          );
        }
      })());
    }

    if (RcmMonthlyTurnoverHistory && (livePv > 0 || exactSelfPv > 0)) {
      writes.push((async () => {
        const attrs = RcmMonthlyTurnoverHistory.rawAttributes || {};
        const monthCol = attrs.year_month ? 'year_month' : attrs.month_key ? 'month_key' : null;
        if (!monthCol) return;
        const monthVal = monthCol === 'year_month' ? yearMonth : monthKey;
        const payload = {};
        if (livePv > 0 && attrs.total_group_pv) payload.total_group_pv = livePv;
        if (livePv > 0 && attrs.total_pv) payload.total_pv = livePv;
        if (selfPvVerified && attrs.self_pv) payload.self_pv = exactSelfPv;
        if (exactSelfAmt > 0 && attrs.self_repurchase_amt) payload.self_repurchase_amt = exactSelfAmt;
        if (legAPv !== null && attrs.leg_a_pv) payload.leg_a_pv = legAPv;
        if (legBPv !== null && attrs.leg_b_pv) payload.leg_b_pv = legBPv;
        if (attrs.updated_at) payload.updated_at = now;

        const hist = await RcmMonthlyTurnoverHistory.findOne({
          where: { buyer_id: rootNum, [monthCol]: monthVal }
        }).catch(() => null);
        if (hist) {
          await hist.update(payload).catch(() => {});
        } else {
          await RcmMonthlyTurnoverHistory.create({
            buyer_id: rootNum,
            [monthCol]: monthVal,
            ...payload
          }).catch(() => {});
        }
      })());
    }

    await Promise.all(writes);

    // 0ms in-place RAM update (keeps treeCache intact to prevent RAM spikes/rebuilds)
    patchGlobalGraphNodes(rootNum, {
      totalPv: livePv,
      ...(selfPvVerified ? { selfPv: exactSelfPv } : {}),
      selfAmt: exactSelfAmt,
      monthKey,
      directKids
    });
    invalidateResponseCache(rootNum);

    const result = {
      ok: true,
      hasSession: true,
      sessionExpired: false,
      totalPv: livePv,
      selfPv: selfPvVerified ? exactSelfPv : null,
      selfPvVerified,
      selfAmt: exactSelfAmt,
      directKids,
      legsById,
      monthKey,
      checkedAt: now.toISOString()
    };
    liveMacroCache.set(cacheKey, { at: Date.now(), data: result });
    if (liveMacroCache.size > 2000) liveMacroCache.clear();
    return result;
  })();

  liveMacroInflight.set(cacheKey, run);
  try {
    return await run;
  } finally {
    if (liveMacroInflight.get(cacheKey) === run) {
      liveMacroInflight.delete(cacheKey);
    }
  }
}

let lastBgGraphRefreshAt = 0;
function invalidateTree(rootId, opts = {}) {
  graphInvalidationSeq += 1;
  if (rootId !== undefined && rootId !== null) {
    treeCache.delete(String(rootId));
    if (!opts.keepResponseCache) invalidateResponseCache(rootId);
  } else {
    treeCache.clear();
    pastTreeCache.clear();
    if (!opts.keepResponseCache) invalidateResponseCache();
  }
  const now = Date.now();
  if (globalGraph && now - lastBgGraphRefreshAt > 30 * 60 * 1000) {
    lastBgGraphRefreshAt = now;
    triggerBackgroundRefresh();
  }
}

if (String(process.env.LIFELINES_WARM_GRAPH || 'false').toLowerCase() === 'true' && process.env.NODE_ENV !== 'test' && String(process.env.SERVER_ROLE || 'all').toLowerCase() !== 'api') {
  const warmTimer = setTimeout(() => {
    refreshGlobalGraph().catch((err) => console.warn('[GRAPH WARM NOTICE]:', err.message));
  }, 15000);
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
    /* DEC_STRICT_CURRENT_MONTH_FILTER */
    const filteredNodeMap = new Map();
    for (const [k, src] of baseTree.nodeMap.entries()) {
      const nodeMonth = cleanMonthKey(src.month_key);
      const isCurrentRow = !nodeMonth || nodeMonth === currentKey;
      if (isCurrentRow) {
        filteredNodeMap.set(k, src);
      } else {
        filteredNodeMap.set(k, {
          ...src,
          self_pv: 0,
          current_pv: 0,
          pv: 0,
          repurchase_amt: 0,
          self_repurchase_amt: 0,
          purchase_amt: 0
        });
      }
    }
    const filteredChildrenMap = new Map();
    for (const [pk, kids] of baseTree.childrenMap.entries()) {
      filteredChildrenMap.set(
        pk,
        kids.map((kid) => filteredNodeMap.get(String(kid.buyer_id)) || kid)
      );
    }
    return {
      tree: {
        ...baseTree,
        nodeMap: filteredNodeMap,
        childrenMap: filteredChildrenMap
      },
      isPastMonth: false,
      monthKey: currentKey,
      hasSnapshotData: true
    };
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
  let fallbackCols = null;

  for (let hop = 0; hop < 150 && curr; hop += 1) {
    if (visited.has(curr)) break;
    visited.add(curr);
    let node = tree.nodeMap.get(curr);
    if (!node && /^\d+$/.test(curr)) {
      if (!fallbackCols) fallbackCols = columnSql(await getNodeColumns());
      const dbRows = await select(
        `SELECT ${fallbackCols} FROM rcm_downline_nodes WHERE buyer_id = :id LIMIT 1`,
        { id: Number(curr) }
      ).catch(() => []);
      if (Array.isArray(dbRows) && dbRows[0]) {
        node = normalizeNode(dbRows[0], 0);
      }
    }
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

  const cached = treeCache.get(String(r));
  if (cached && cached.value && cached.value.nodeMap.has(String(m))) return true;

  try {
    const rows = await select(
      `WITH RECURSIVE anc AS (
         SELECT buyer_id, parent_id, 0 AS hop
           FROM rcm_downline_nodes
          WHERE buyer_id = :m
         UNION ALL
         SELECT n.buyer_id, n.parent_id, a.hop + 1
           FROM anc a
           JOIN rcm_downline_nodes n ON n.buyer_id = CAST(a.parent_id AS UNSIGNED)
          WHERE a.hop < 120
            AND a.buyer_id <> :r
            AND a.parent_id IS NOT NULL
            AND a.parent_id <> ''
            AND a.parent_id REGEXP '^[0-9]+$'
            AND CAST(a.parent_id AS UNSIGNED) <> a.buyer_id
            AND CAST(a.parent_id AS UNSIGNED) <> :r
       )
       SELECT 1 AS ok
         FROM anc
        WHERE buyer_id = :r
           OR (parent_id IS NOT NULL AND parent_id REGEXP '^[0-9]+$' AND CAST(parent_id AS UNSIGNED) = :r)
        LIMIT 1`,
      { r, m }
    );
    if (Array.isArray(rows) && rows.length > 0) return true;
  } catch (err) {
    console.warn('[isInSubtree CTE fallback]:', err.message);
  }

  return false;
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

const metaLegHeadsCache = new Map();
async function loadMetaLegHeadMap(ownerId) {
  const id = Number(ownerId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const now = Date.now();
  const hit = metaLegHeadsCache.get(id);
  if (hit && hit.exp > now) return hit.map;
  try {
    const rows = await withTimeout(
      sequelize.query(
        'SELECT leg_heads FROM rcm_tree_meta WHERE owner_id = :id LIMIT 1',
        { replacements: { id } }
      ).then(([r]) => (Array.isArray(r) ? r : [])).catch(() => []),
      1500,
      []
    );
    const raw = rows[0]?.leg_heads;
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const map = new Map();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [rawLetter, rawVal] of Object.entries(parsed)) {
        const letter = parseLegLetter(rawLetter);
        const headId = Number(rawVal && typeof rawVal === 'object' ? (rawVal.buyer_id || rawVal.headId || rawVal.id) : rawVal);
        if (letter && Number.isFinite(headId) && headId > 0) {
          map.set(headId, letter);
        }
      }
    }
    const result = map.size > 0 ? map : null;
    if (metaLegHeadsCache.size > 500) metaLegHeadsCache.clear();
    metaLegHeadsCache.set(id, { map: result, exp: now + 60000 });
    return result;
  } catch (_) {
    return null;
  }
}

function assignLegLetters(heads, { useStoredLeg = true, rootId = null, headLegMap = null } = {}) {
  const pvOf = (h) => Number(h?.total_group_pv ?? h?.group_pv ?? h?.total_pv ?? h?.pv ?? 0) || 0;
  const sortedByPv = heads.slice().sort((a, b) => (pvOf(b) - pvOf(a)) || (a.buyer_id - b.buyer_id));
  const used = new Set();
  const letterOf = new Map();

  // 1) Canonical owner-relative leg map from rcm_tree_meta.leg_heads
  if (headLegMap && typeof headLegMap.get === 'function' && headLegMap.size > 0) {
    for (const head of sortedByPv) {
      const letter = parseLegLetter(headLegMap.get(Number(head.buyer_id)));
      if (letter) {
        used.add(letter);
        letterOf.set(head.buyer_id, letter);
      }
    }
  }

  // 2) Trust stored leg_type ONLY if owned by this root OR every direct child has a distinct valid letter
  if (useStoredLeg && letterOf.size < sortedByPv.length) {
    const rootNum = Number(rootId);
    const stored = sortedByPv.map((h) => ({ h, letter: parseLegLetter(h.leg_type) }));
    const allDistinctValid =
      stored.length > 0 &&
      stored.every((s) => Boolean(s.letter)) &&
      new Set(stored.map((s) => s.letter)).size === stored.length;

    for (const { h, letter } of stored) {
      if (letterOf.has(h.buyer_id) || !letter) continue;
      const ownedByRoot = Number.isFinite(rootNum) && rootNum > 0 && Number(h.root_buyer_id) === rootNum;
      if ((ownedByRoot || allDistinctValid) && !used.has(letter)) {
        used.add(letter);
        letterOf.set(h.buyer_id, letter);
      }
    }
  }

  // 3) Deterministic fallback ordered by group PV desc, buyer_id asc
  let cursor = 0;
  for (const head of sortedByPv) {
    if (letterOf.has(head.buyer_id)) continue;
    while (used.has(legLabel(cursor))) cursor += 1;
    const letter = legLabel(cursor);
    used.add(letter);
    letterOf.set(head.buyer_id, letter);
  }

  return sortedByPv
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

function analyzeTree(tree, rootId, { useStoredLegForHeads = true, headLegMap = null } = {}) {
  const rootKey = String(rootId);
  const rootNode = tree.nodeMap.get(rootKey) || null;
  const heads = tree.childrenMap.get(rootKey) || [];
  const orderedHeads = assignLegLetters(heads, { useStoredLeg: useStoredLegForHeads, rootId, headLegMap });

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
  const headLegMap = opts.headLegMap || null;
  const metaSig = headLegMap && headLegMap.size > 0
    ? [...headLegMap.entries()].sort((a, b) => a[0] - b[0]).map(([id, l]) => `${id}=${l}`).join(',')
    : '';
  const key = `${rootId}:${useStored ? 1 : 0}:${metaSig}`;
  let bucket = analysisCache.get(tree);
  if (!bucket) {
    bucket = new Map();
    analysisCache.set(tree, bucket);
  }
  const hit = bucket.get(key);
  if (hit) return hit;
  const result = analyzeTree(tree, rootId, { useStoredLegForHeads: useStored, headLegMap });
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
    const t = setTimeout(() => {
      try {
        steps[i]();
      } catch (err) {
        console.warn('[TREE PREWARM NOTICE]:', err.message);
      }
      run(i + 1);
    }, 400);
    if (typeof t.unref === 'function') t.unref();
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
      const rows = await select(
        `SELECT DISTINCT month_key FROM (
           SELECT s.month_key
             FROM rcm_member_monthly_snapshots s
            WHERE s.buyer_id = :rootId
           UNION ALL
           SELECT DISTINCT s.month_key
             FROM rcm_tree_members tm
             INNER JOIN rcm_member_monthly_snapshots s ON s.buyer_id = tm.buyer_id
            WHERE tm.owner_id = :rootId
         ) snap_months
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
    `SELECT s.* FROM rcm_member_monthly_snapshots s
     WHERE s.month_key IN (:cleanKey, :dashedKey)
       AND (
         s.buyer_id = :rootId
         OR EXISTS (
           SELECT 1 FROM rcm_tree_members tm
            WHERE tm.owner_id = :rootId AND tm.buyer_id = s.buyer_id
         )
       )
     ORDER BY s.\`${orderCol}\` DESC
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
  liveSummary = null,
  liveMacro = null
}) {
  const focusNum = Number(focusId);
  const isRoot = focusNum === Number(rootId);
  const { currentKey, closedKey } = getCurrentAndClosedMonthKeys();
  const cleanRequestedMonth = cleanMonthKey(requestedMonthKey);
  const isViewingPastMonth = Boolean(cleanRequestedMonth && cleanRequestedMonth !== currentKey);

  const effectiveTree = isViewingPastMonth
    ? (await loadMonthAdjustedTree(rootId, cleanRequestedMonth)).tree
    : tree;

  const metaHeadLegMap = await loadMetaLegHeadMap(focusNum);
  const { rootNode, legs, members, memberById, totals } = analyzeTreeCached(effectiveTree, focusNum, { useStoredLegForHeads: isRoot, headLegMap: metaHeadLegMap });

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

  const [historyRows, historicalSnapshot, identityMap, recentJoinMap, selfActiveRow] = await Promise.all([
    isRoot
      ? withTimeout(fetchTurnoverRows(focusNum, Math.max(historyMonths, 12)).catch(() => []), 3000, [])
      : Promise.resolve([]),
    isViewingPastMonth && isRoot
      ? loadHistoricalMonthData(rootId, cleanRequestedMonth).catch(() => null)
      : Promise.resolve(null),
    loadIdentities([focusNum, ...headIds]),
    loadRecentJoiningIdentities(joinCutoff, joinEnd),
    isRoot
      ? withTimeout(
          sequelize.query(
            'SELECT self_pv, amt FROM rcm_active_view WHERE owner_id = :id AND buyer_id = :id AND month_key = :mk LIMIT 1',
            { replacements: { id: focusNum, mk: isViewingPastMonth ? cleanRequestedMonth : currentKey } }
          ).then(([rows]) => (Array.isArray(rows) ? rows[0] || null : null)).catch(() => null),
          2000,
          null
        )
      : Promise.resolve(null)
  ]);

  const turnoverCurrent = isRoot ? (historyRows.find((h) => rowMonthKey(h) === currentKey) || null) : null;
  const turnoverClosed = isRoot ? (historyRows.find((h) => rowMonthKey(h) === closedKey) || null) : null;
  const closedSummary = historicalSnapshot?.summaryRow || null;
  const selfActiveAmt = safeNumber(selfActiveRow?.amt, 0);
  const selfActivePv = safeNumber(selfActiveRow?.self_pv, 0);

  const selfRepurchaseAmt = isViewingPastMonth
    ? firstPositive(closedSummary?.self_repurchase_amt, selfActiveAmt, rootNode?.repurchase_amt)
    : round2(firstPositive(selfActiveAmt, rootNode?.repurchase_amt, turnoverCurrent?.self_repurchase_amt));

  const hasLiveMacro = Boolean(!isViewingPastMonth && isRoot && liveMacro && liveMacro.ok);
  const liveMacroSelfPv = hasLiveMacro && liveMacro.selfPvVerified && liveMacro.selfPv !== null ? safeNumber(liveMacro.selfPv, 0) : 0;

  const selfPv = isViewingPastMonth
    ? firstPositive(closedSummary?.self_pv, selfActivePv, rootNode?.self_pv)
    : (liveMacroSelfPv > 0
        ? round2(liveMacroSelfPv)
        : round2(firstPositive(selfActivePv, rootNode?.self_pv, turnoverCurrent?.self_pv)));

  const activeLive = (!isViewingPastMonth && isRoot && liveSummary?.exists) ? liveSummary : { exists: false };

  const totalPv = isViewingPastMonth
    ? firstPositive(closedSummary?.total_pv, closedSummary?.total_group_pv, rootNode?.total_group_pv, round2(totals.pv + selfPv))
    : firstPositive(
        hasLiveMacro ? liveMacro.totalPv : 0,
        rootNode?.total_group_pv,
        activeLive.exists ? activeLive.macroPv : 0,
        turnoverCurrent?.total_pv,
        turnoverCurrent?.total_group_pv,
        round2(totals.pv + selfPv)
      );

  const totalTeamRepurchaseAmt = isViewingPastMonth
    ? firstPositive(closedSummary?.total_repurchase_amt, round2(totals.repurchase + selfRepurchaseAmt))
    : (activeLive.exists && activeLive.totals && activeLive.totals.amt > 0
        ? round2(activeLive.totals.amt)
        : round2(totals.repurchase + selfRepurchaseAmt));

  const rootIsActivePurchaser = Boolean(
    rootNode && !isNodeTerminatedStrict(rootNode) && (rootNode.pv > 0 || rootNode.repurchase_amt > 0 || selfPv > 0)
  );
  /* option-a-downline-only */ const treeActivePurchasers = totals.active;

  const liveCounts = activeLive.exists && activeLive.counts ? activeLive.counts : null;
  const hasTreeData = totals.members > 0;

  // Keep Overview and Reports aligned with the traversed tree
  const effectiveTotalTeam = isViewingPastMonth
    ? firstPositive(closedSummary?.total_members, totals.members)
    : (hasTreeData ? totals.members : (liveCounts?.totalMembers || 0));

  const effectiveTerminated = isViewingPastMonth
    ? firstPositive(closedSummary?.terminated_members, totals.terminated)
    : (hasTreeData ? totals.terminated : (liveCounts?.terminatedMembers || 0));

  let effectiveActive = isViewingPastMonth
    ? firstPositive(closedSummary?.active_members, treeActivePurchasers)
    : treeActivePurchasers;

  let effectiveInactive = isViewingPastMonth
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
    const liveLegPv =
      hasLiveMacro && liveMacro.legsById && Object.prototype.hasOwnProperty.call(liveMacro.legsById, String(head.buyer_id))
        ? round2(safeNumber(liveMacro.legsById[String(head.buyer_id)], 0))
        : null;
    const liveLegForPv = activeLive.exists ? (activeLive.legs || []).find((l) => l.leg === leg.letter) : null;
    const liveActiveLegPv = liveLegForPv ? round2(safeNumber(liveLegForPv.pv ?? liveLegForPv.self_pv, 0)) : 0;
    const officialPv = isViewingPastMonth
      ? round2(firstPositive(turnoverLegPv, safeNumber(head.total_group_pv), round2(leg.pv)))
      : (liveLegPv !== null
          ? liveLegPv
          : round2(firstPositive(safeNumber(head.total_group_pv), liveActiveLegPv, round2(leg.pv))));
    const liveLeg = activeLive.exists ? (activeLive.legs || []).find((l) => l.leg === leg.letter) : null;
    const legRepurchase = isViewingPastMonth
      ? round2(leg.repurchase)
      : (liveLeg && liveLeg.amt > 0 ? round2(liveLeg.amt) : round2(leg.repurchase));
    const useLiveLegActive = Boolean(
      isRoot && !isViewingPastMonth && activeLive.exists && Array.isArray(activeLive.legs) && activeLive.legs.length > 0
    );
    const legActivePurchasers = useLiveLegActive
      ? (liveLeg ? Math.max(0, safeNumber(liveLeg.buyers, 0)) : 0)
      : leg.active;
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
      inactive_members: useLiveLegActive ? Math.max(0, leg.members - leg.terminated - legActivePurchasers) : leg.inactive,
      terminated_members: leg.terminated,
      status: head.status,
      has_children: (effectiveTree.childrenMap.get(String(head.buyer_id)) || []).length > 0
    };
  });

  if (!isViewingPastMonth && directLegs.length > 0) {
    effectiveActive = directLegs.reduce((s, l) => s + safeNumber(l.active_purchasers, 0), 0);
    if (effectiveTotalTeam > 0) {
      effectiveInactive = Math.max(0, effectiveTotalTeam - effectiveTerminated - effectiveActive);
    }
  }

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

const hardRefreshAllCaches = (rootId) => {
  try { if (typeof invalidateResponseCache === 'function') invalidateResponseCache(rootId); } catch {}
  try {
    if (rootId !== undefined && rootId !== null) treeCache.delete(String(rootId));
    else treeCache.clear();
  } catch {}
  // Owner-scoped loadTree reads directly from DB; never trigger a full-table global graph build here.
};

setImmediate(() => {
  try {
    const _sc = require('../services/rcmGroupScraper');
    if (typeof _sc.setCacheInvalidator === 'function') {
      _sc.setCacheInvalidator(hardRefreshAllCaches);
    }
  } catch {}
});



module.exports = {
  sanitizeMonthKeyParam,
  crypto,
  axios,
  rcmGroupScraper,
  activeView,
  ECOM_BASE,
  SENDER_EMAIL,
  INVALID_NAME_RE,
  isValidDisplayName,
  pickValidName,
  healedIdentityIds,
  scheduleIdentityNameHeal,
  getCryptoKey,
  encryptSecret,
  sendLifelineReadyEmail,
  persistSessionSafely,
  retrieveSessionSafely,
  removeSessionSafely,
  fetchMacroSafe,
  activeBackgroundCrawls,
  MAX_CONCURRENT_CRAWLS,
  triggerBackgroundDeltaCrawl,
  scrapeGroupSafe,
  getCrawlStatusSafe,
  fetchChildrenOnDemandSafe,
  sendSafe,
  setNoStore,
  isForceRefreshReq,
  safeNumber,
  round2,
  firstPositive,
  firstDefined,
  normalizeValue,
  chunk,
  withTimeout,
  legLabel,
  parseLegLetter,
  monthKeyOf,
  monthLabelOf,
  cleanMonthKey,
  dashedMonthKey,
  parseDateLoose,
  formatDateOnly,
  resolveEffectiveJoinDate,
  getCurrentAndClosedMonthKeys,
  resolveRoot,
  select,
  GRAPH_TTL_MS,
  GRAPH_MIN_RELOAD_MS,
  GRAPH_FAIL_BACKOFF_MS,
  TREE_TTL_MS,
  PAST_TREE_TTL_MS,
  EMPTY_TREE_RECHECK_MS,
  FRESH_MISS_COOLDOWN_MS,
  MAX_CACHED_TREES,
  MAX_CACHED_PAST_TREES,
  RESPONSE_CACHE_MAX,
  SEARCH_CACHE_TTL_MS,
  LIST_CACHE_TTL_MS,
  HEAVY_CACHE_TTL_MS,
  RECENT_JOIN_TTL_MS,
  IDENTITY_CACHE_TTL_MS,
  IDENTITY_CACHE_MAX,
  IDENTITY_BULK_THRESHOLD,
  responseCache,
  responseInflight,
  graphInvalidationSeq,
  cachedCompute,
  invalidateResponseCache,
  IDENTITY_WANTED,
  identityCache,
  cacheIdentityRow,
  dropIdentityCache,
  loadIdentities,
  loadRecentJoiningIdentities,
  pickPhoto,
  pickMobile,
  pickPin,
  pickFieldFromSources,
  memberEnrichCooldown,
  ENRICH_COOLDOWN_MS,
  fetchPortalJson,
  enrichMemberIdentityFromPortal,
  scheduleMemberEnrichment,
  NODE_COLUMN_CANDIDATES,
  SNAPSHOT_COLUMN_CANDIDATES,
  nodeDescPromise,
  getNodeDesc,
  snapDescPromise,
  getSnapshotDesc,
  getNodeColumns,
  columnSql,
  normalizeNode,
  globalGraph,
  globalGraphInflight,
  graphRefreshTimer,
  lastGraphRefreshFailure,
  buildGlobalGraph,
  refreshGlobalGraph,
  isGraphStale,
  triggerBackgroundRefresh,
  loadGlobalGraph,
  sliceSubtreeFromGraph,
  treeCache,
  pastTreeCache,
  freshMissAt,
  pruneTreeCache,
  startTreeBuild,
  rootExistsInDb,
  loadTree,
  invalidateTree,
  normalizeSnapshotRow,
  overlaySnapshot,
  loadSnapshotMapForIds,
  buildPastTree,
  startPastTreeBuild,
  loadMonthAdjustedTree,
  buildAncestorPath,
  isInSubtree,
  isNodeTerminatedStrict,
  classifyNode,
  assignLegLetters,
  findRootLegLetter,
  analyzeTree,
  analysisCache,
  analyzeTreeCached,
  computeSubtreeStats,
  statsCache,
  computeSubtreeStatsCached,
  searchIndexCache,
  getSearchIndex,
  prewarmTree,
  getAvailableMonthKeys,
  loadHistoricalMonthData,
  buildSubtreeOverview,
  fetchChildrenRows,
  formatNode,
  rowMonthKey,
  fetchTurnoverRows,
  hardRefreshAllCaches,
  Op,
  RcmIdentity,
  RcmMonthlyTurnoverHistory,
  MemberMonthlySnapshot,
  LifelineBuildRequest,
  sequelize,
  parseQuery,
  createRcmSession,
  saveSession,
  getSession,
  clearSession,
  searchLifelineMembers,
  emitProgress,
  issueToken,
  revokeToken,
  allowAttempt,
  clearAttempts,
  patchGlobalGraphNodes,
  syncLivePortalMacro,
  runMonthEndClosingJob,
  syncSingleRootSnapshot
};
