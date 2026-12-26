'use strict';

/**
 * services/portalGovernor.js
 *
 * Central RCM-Portal Safety Governor:
 *  - Hard IST Night Shield (23:00 - 06:30 IST): 0 automated background hits / relogins
 *  - Global Max In-Flight Concurrency Cap (default 2)
 *  - Adaptive Token-Bucket RPM Budget (Peak / Surge / Shoulder) + Human Jitter
 *  - Shared Global Circuit Breaker (3m -> 10m -> 30m -> 60m) + Slow-Portal Auto-Throttle
 *  - Cross-Engine Node Lock (prevents duplicate hits on same buyer_id)
 */

const NIGHT_START_MIN = Number(process.env.PORTAL_NIGHT_START_MIN ?? 23 * 60);      // 23:00 IST
const NIGHT_END_MIN = Number(process.env.PORTAL_NIGHT_END_MIN ?? 6 * 60 + 30);      // 06:30 IST
const PEAK_START_MIN = 9 * 60;                                                       // 09:00 IST
const PEAK_END_MIN = 21 * 60 + 30;                                                   // 21:30 IST

const BUDGET_PEAK_RPM = Math.max(10, Number(process.env.PORTAL_RPM_PEAK) || 30);
const BUDGET_SURGE_RPM = Math.max(15, Number(process.env.PORTAL_RPM_SURGE) || 45);
const BUDGET_SHOULDER_RPM = Math.max(6, Number(process.env.PORTAL_RPM_SHOULDER) || 15);
const MAX_INFLIGHT = Math.max(1, Math.min(4, Number(process.env.PORTAL_MAX_INFLIGHT) || 2));

const SLOW_LATENCY_MS = Math.max(2000, Number(process.env.PORTAL_SLOW_MS) || 4500);
const ERROR_TRIP_THRESHOLD = 3;
const BACKOFF_STEPS_MS = [3 * 60 * 1000, 10 * 60 * 1000, 30 * 60 * 1000, 60 * 60 * 1000];

const state = {
  inFlight: 0,
  waitQueue: [],
  consecutiveErrors: 0,
  backoffLevel: 0,
  circuitOpenUntil: 0,
  lastCircuitReason: '',
  slowModeUntil: 0,
  reqTimestamps: [],
  nightSkips: 0,
  circuitSkips: 0,
  budgetWaits: 0,
  nodeLocks: new Map()
};

function getIstParts(now = new Date()) {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  });
  const parts = fmt.formatToParts(now);
  const pick = (t, d) => {
    const p = parts.find((x) => x.type === t);
    const n = p ? Number(p.value) : NaN;
    return Number.isFinite(n) ? n : d;
  };
  const year = pick('year', now.getFullYear());
  const month = pick('month', now.getMonth() + 1);
  const day = pick('day', now.getDate());
  const hour = pick('hour', 12) % 24;
  const minute = pick('minute', 0);
  const lastDay = new Date(year, month, 0).getDate();
  return {
    year,
    month,
    day,
    hour,
    minute,
    minsOfDay: hour * 60 + minute,
    isLastDayOfMonth: day === lastDay,
    isSurgeDay: day <= 3 || day >= 28,
    monthKey: `${year}${String(month).padStart(2, '0')}`
  };
}

function isNightShieldWindow(ist = getIstParts()) {
  const m = ist.minsOfDay;
  return NIGHT_START_MIN > NIGHT_END_MIN
    ? (m >= NIGHT_START_MIN || m < NIGHT_END_MIN)
    : (m >= NIGHT_START_MIN && m < NIGHT_END_MIN);
}

function getWindowMode(ist = getIstParts()) {
  if (isNightShieldWindow(ist)) return 'NIGHT_SHIELD';
  if (ist.minsOfDay >= PEAK_START_MIN && ist.minsOfDay < PEAK_END_MIN) {
    return ist.isSurgeDay ? 'SURGE_PEAK' : 'DAY_PEAK';
  }
  return 'SHOULDER';
}

function getCurrentRpmBudget(ist = getIstParts()) {
  const mode = getWindowMode(ist);
  let rpm = mode === 'SURGE_PEAK' ? BUDGET_SURGE_RPM : mode === 'DAY_PEAK' ? BUDGET_PEAK_RPM : BUDGET_SHOULDER_RPM;
  if (Date.now() < state.slowModeUntil) rpm = Math.max(6, Math.floor(rpm * 0.5));
  return rpm;
}

function canRunBackground({ engine = 'unknown', priority = 'background', allowClosing = false } = {}) {
  const now = Date.now();
  const ist = getIstParts();

  if (now < state.circuitOpenUntil) {
    state.circuitSkips += 1;
    return { allowed: false, reason: 'CIRCUIT_OPEN', retryAfterMs: state.circuitOpenUntil - now, ist };
  }

  if (priority === 'background' && isNightShieldWindow(ist)) {
    if (allowClosing && ist.isLastDayOfMonth && ist.minsOfDay >= 23 * 60 + 50) {
      return { allowed: true, reason: 'MONTH_END_CLOSING', mode: 'CLOSING', ist };
    }
    state.nightSkips += 1;
    return { allowed: false, reason: 'NIGHT_SHIELD_IST', mode: 'NIGHT_SHIELD', ist };
  }

  return { allowed: true, reason: 'OK', mode: getWindowMode(ist), ist };
}

async function acquireConcurrencySlot() {
  if (state.inFlight < MAX_INFLIGHT) {
    state.inFlight += 1;
    return;
  }
  await new Promise((resolve) => state.waitQueue.push(resolve));
  state.inFlight += 1;
}

function releaseConcurrencySlot() {
  state.inFlight = Math.max(0, state.inFlight - 1);
  const next = state.waitQueue.shift();
  if (next) next();
}

/**
 * Run any RCM portal call through the central governor.
 * priority: 'user' (manual refresh / login) | 'background' (watcher/gap-hunter/crawl) | 'closing'
 */
async function executePortalCall(fn, { engine = 'portal', priority = 'background', allowClosing = false } = {}) {
  const gate = canRunBackground({ engine, priority, allowClosing });
  if (!gate.allowed) {
    const err = new Error(gate.reason === 'NIGHT_SHIELD_IST' ? 'PORTAL_NIGHT_SHIELD' : 'PORTAL_PAUSED');
    err.code = gate.reason;
    err.retryAfterMs = gate.retryAfterMs || 0;
    throw err;
  }

  // Pace background traffic under global RPM budget + human jitter
  if (priority === 'background') {
    const now = Date.now();
    const cutoff = now - 60 * 1000;
    while (state.reqTimestamps.length > 0 && state.reqTimestamps[0] < cutoff) {
      state.reqTimestamps.shift();
    }
    const budget = getCurrentRpmBudget(gate.ist);
    if (state.reqTimestamps.length >= budget) {
      state.budgetWaits += 1;
      const waitMs = Math.max(500, Math.min(8000, state.reqTimestamps[0] + 60 * 1000 - now + 250));
      await new Promise((r) => setTimeout(r, waitMs));
    }
    const slowFactor = Date.now() < state.slowModeUntil ? 2 : 1;
    const jitterMs = (300 + Math.floor(Math.random() * 450)) * slowFactor;
    await new Promise((r) => setTimeout(r, jitterMs));
    if (Date.now() < state.circuitOpenUntil) {
      const err = new Error('PORTAL_PAUSED');
      err.code = 'CIRCUIT_OPEN';
      throw err;
    }
  }

  await acquireConcurrencySlot();
  state.reqTimestamps.push(Date.now());
  const t0 = Date.now();
  try {
    const result = await fn();
    recordSuccess({ engine, latencyMs: Date.now() - t0 });
    return result;
  } catch (err) {
    const status = err?.response?.status || err?.status || 0;
    const msg = String(err?.message || '');
    // Do not trip global circuit on single user's wrong password / 401
    if (status !== 401 && !/password|credential|SESSION_EXPIRED/i.test(msg)) {
      recordError({ engine, status, reason: msg });
    }
    throw err;
  } finally {
    releaseConcurrencySlot();
  }
}

function recordSuccess({ latencyMs = 0 } = {}) {
  state.consecutiveErrors = 0;
  if (state.backoffLevel > 0) state.backoffLevel = Math.max(0, state.backoffLevel - 1);
  if (latencyMs >= SLOW_LATENCY_MS) {
    state.slowModeUntil = Date.now() + 5 * 60 * 1000;
  }
}

function recordError({ engine = 'unknown', status = 0, reason = '' } = {}) {
  const s = Number(status) || 0;
  const msg = String(reason || '');
  const isHardPortalBlock =
    s === 429 || s === 403 || s === 502 || s === 503 || s === 504 ||
    /PORTAL_PAUSED|429|503|504|ETIMEDOUT|ECONNRESET|blocked|rate|cloudflare/i.test(msg);

  state.consecutiveErrors += isHardPortalBlock ? 2 : 1;

  if (state.consecutiveErrors >= ERROR_TRIP_THRESHOLD) {
    const idx = Math.min(state.backoffLevel, BACKOFF_STEPS_MS.length - 1);
    const pauseMs = BACKOFF_STEPS_MS[idx];
    state.circuitOpenUntil = Date.now() + pauseMs;
    state.backoffLevel = Math.min(state.backoffLevel + 1, BACKOFF_STEPS_MS.length - 1);
    state.consecutiveErrors = 0;
    state.lastCircuitReason = `${engine}:${s || msg || 'portal_err'}`;
    console.warn(
      `[PORTAL-GOVERNOR] Global circuit OPEN for ${Math.round(pauseMs / 60000)}m (level=${state.backoffLevel}, trigger=${state.lastCircuitReason})`
    );
  }
}

function claimNode(buyerId, engine = 'unknown', ttlMs = 3 * 60 * 1000) {
  const k = String(buyerId || '').trim();
  if (!k) return true;
  const now = Date.now();
  if (state.nodeLocks.size > 10000) {
    for (const [id, v] of state.nodeLocks) {
      if (v.until <= now) state.nodeLocks.delete(id);
    }
  }
  const existing = state.nodeLocks.get(k);
  if (existing && existing.until > now && existing.engine !== engine) return false;
  state.nodeLocks.set(k, { engine, until: now + ttlMs });
  return true;
}

function releaseNode(buyerId, engine = 'unknown') {
  const k = String(buyerId || '').trim();
  const existing = state.nodeLocks.get(k);
  if (existing && existing.engine === engine) state.nodeLocks.delete(k);
}

function getStatus() {
  const now = Date.now();
  const ist = getIstParts();
  const cutoff = now - 60 * 1000;
  return {
    istTime: `${String(ist.hour).padStart(2, '0')}:${String(ist.minute).padStart(2, '0')}`,
    mode: getWindowMode(ist),
    nightShieldActive: isNightShieldWindow(ist),
    inFlight: state.inFlight,
    maxInFlight: MAX_INFLIGHT,
    circuitOpen: now < state.circuitOpenUntil,
    circuitRemainingSec: now < state.circuitOpenUntil ? Math.ceil((state.circuitOpenUntil - now) / 1000) : 0,
    lastCircuitReason: state.lastCircuitReason,
    slowModeActive: now < state.slowModeUntil,
    rpmUsed: state.reqTimestamps.filter((t) => t >= cutoff).length,
    rpmBudget: getCurrentRpmBudget(ist),
    nightSkips: state.nightSkips,
    circuitSkips: state.circuitSkips,
    budgetWaits: state.budgetWaits,
    activeNodeLocks: state.nodeLocks.size
  };
}

module.exports = {
  getIstParts,
  isNightShieldWindow,
  getWindowMode,
  getCurrentRpmBudget,
  canRunBackground,
  executePortalCall,
  recordSuccess,
  recordError,
  claimNode,
  releaseNode,
  getStatus
};
