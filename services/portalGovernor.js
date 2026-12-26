/* rcm-step1-night-0100 */
'use strict';
/* rcm-patch-v1 */

/**
 * services/portalGovernor.js
 * Night shield, in-flight cap, RPM budget + jitter, shared circuit breaker,
 * AsyncLocalStorage engine context, cross-engine node locks.
 */

const { AsyncLocalStorage } = require('async_hooks');

const contextStore = new AsyncLocalStorage();
const slotStore = new AsyncLocalStorage(); // re-entrancy guard

const NIGHT_START_MIN = Number(process.env.PORTAL_NIGHT_START_MIN ?? 1 * 60);
const NIGHT_END_MIN = Number(process.env.PORTAL_NIGHT_END_MIN ?? 6 * 60 + 30);
const PEAK_START_MIN = 9 * 60;
const PEAK_END_MIN = 21 * 60 + 30;

const BUDGET_PEAK_RPM = Math.max(10, Number(process.env.PORTAL_RPM_PEAK) || 30);
const BUDGET_SURGE_RPM = Math.max(15, Number(process.env.PORTAL_RPM_SURGE) || 45);
const BUDGET_SHOULDER_RPM = Math.max(6, Number(process.env.PORTAL_RPM_SHOULDER) || 15);
const MAX_INFLIGHT = Math.max(1, Math.min(4, Number(process.env.PORTAL_MAX_INFLIGHT) || 2));
const SLOW_LATENCY_MS = Math.max(2000, Number(process.env.PORTAL_SLOW_MS) || 4500);
const ERROR_TRIP_THRESHOLD = 3;
const BACKOFF_STEPS_MS = [3, 10, 30, 60].map((m) => m * 60 * 1000);
const HARD_STATUS = new Set([403, 429, 502, 503, 504]);

const state = {
  inFlight: 0, waitQueue: [], consecutiveErrors: 0, backoffLevel: 0, circuitOpenUntil: 0,
  lastCircuitReason: '', slowModeUntil: 0, reqTimestamps: [], nightSkips: 0,
  circuitSkips: 0, budgetWaits: 0, nodeLocks: new Map()
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const istFormat = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
});

function getIstParts(now = new Date()) {
  const p = Object.fromEntries(istFormat.formatToParts(now).map((x) => [x.type, Number(x.value)]));
  const { year, month, day, minute } = p;
  const hour = p.hour % 24;
  return {
    year, month, day, hour, minute,
    minsOfDay: hour * 60 + minute,
    isLastDayOfMonth: day === new Date(Date.UTC(year, month, 0)).getUTCDate(),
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
  const rpm = mode === 'SURGE_PEAK' ? BUDGET_SURGE_RPM : mode === 'DAY_PEAK' ? BUDGET_PEAK_RPM : BUDGET_SHOULDER_RPM;
  return Date.now() < state.slowModeUntil ? Math.max(6, Math.floor(rpm * 0.5)) : rpm;
}

function runWithContext(ctx, fn) {
  return contextStore.run({ priority: 'background', allowClosing: false, ...ctx }, fn);
}

function getContext() {
  return contextStore.getStore() || { engine: 'user', priority: 'user', allowClosing: false };
}

function canRunBackground({ priority = 'background', allowClosing = false } = {}) {
  const now = Date.now();
  const ist = getIstParts();
  if (now < state.circuitOpenUntil) {
    state.circuitSkips += 1;
    return { allowed: false, reason: 'CIRCUIT_OPEN', retryAfterMs: state.circuitOpenUntil - now, ist };
  }
  if (priority === 'background' && isNightShieldWindow(ist)) {
    if (allowClosing && ((ist.isLastDayOfMonth && ist.minsOfDay >= 23 * 60 + 50) || (ist.day === 1 && ist.minsOfDay < 90))) {
      return { allowed: true, reason: 'MONTH_END_CLOSING', mode: 'CLOSING', ist };
    }
    state.nightSkips += 1;
    return { allowed: false, reason: 'NIGHT_SHIELD_IST', mode: 'NIGHT_SHIELD', ist };
  }
  return { allowed: true, reason: 'OK', mode: getWindowMode(ist), ist };
}

// Always throws message 'PORTAL_PAUSED' so every existing caller recognises it; err.code has the reason.
function assertAllowed(opts) {
  const gate = canRunBackground(opts);
  if (gate.allowed && !opts.signal?.aborted) return;
  const err = new Error('PORTAL_PAUSED');
  err.code = gate.allowed ? 'ABORTED' : gate.reason;
  err.retryAfterMs = gate.retryAfterMs || 0;
  throw err;
}

function acquireConcurrencySlot(priority) {
  if (state.inFlight < MAX_INFLIGHT) {
    state.inFlight += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    if (priority === 'user') state.waitQueue.unshift(resolve);
    else state.waitQueue.push(resolve);
  });
}

// The slot is handed to the next waiter without decrementing, so the cap cannot be exceeded.
function releaseConcurrencySlot() {
  const next = state.waitQueue.shift();
  if (next) next();
  else state.inFlight = Math.max(0, state.inFlight - 1);
}

async function paceBackground(opts) {
  for (;;) {
    assertAllowed(opts);
    const now = Date.now();
    while (state.reqTimestamps.length && now - state.reqTimestamps[0] >= 60000) state.reqTimestamps.shift();
    if (state.reqTimestamps.length < getCurrentRpmBudget()) break;
    state.budgetWaits += 1;
    await sleep(Math.max(500, Math.min(5000, state.reqTimestamps[0] + 60250 - now)));
  }
  state.reqTimestamps.push(Date.now()); // reserve before the jitter sleep
  const slow = Date.now() < state.slowModeUntil ? 2 : 1;
  await sleep((300 + Math.floor(Math.random() * 450)) * slow);
}

const isHtml = (res) => res?.status === 200 && typeof res.data === 'string' && /^\s*<(!doctype|html)/i.test(res.data);

/** Records success/failure itself (including HTTP status on resolved responses). */
async function executePortalCall(fn, opts = {}) {
  if (slotStore.getStore()?.active) return fn();

  const ctx = contextStore.getStore() || {};
  const o = {
    engine: opts.engine || ctx.engine || 'portal',
    priority: opts.priority || ctx.priority || 'background',
    allowClosing: opts.allowClosing ?? ctx.allowClosing ?? false,
    signal: opts.signal
  };

  assertAllowed(o);
  if (o.priority === 'background') await paceBackground(o); // waits without holding a slot
  await acquireConcurrencySlot(o.priority);

  const token = { active: true };
  try {
    assertAllowed(o);
    if (o.priority !== 'background') state.reqTimestamps.push(Date.now());
    const t0 = Date.now();
    try {
      const result = await slotStore.run(token, async () => fn());
      const status = Number(result?.status) || 0;
      if (isHtml(result)) recordError({ engine: o.engine, status: 503, reason: 'HTML_MAINTENANCE' });
      else if (HARD_STATUS.has(status)) recordError({ engine: o.engine, status, reason: `http_${status}` });
      else if (status < 400) recordSuccess({ engine: o.engine, latencyMs: Date.now() - t0 });
      return result;
    } catch (err) {
      const status = err?.response?.status || err?.status || 0;
      const msg = String(err?.message || '');
      // One user's 401 / wrong password never trips the shared circuit.
      if (status !== 401 && !/password|credential|SESSION_EXPIRED|PORTAL_PAUSED/i.test(msg)) {
        recordError({ engine: o.engine, status, reason: msg });
      }
      throw err;
    }
  } finally {
    token.active = false;
    releaseConcurrencySlot();
  }
}

function recordSuccess({ latencyMs = 0 } = {}) {
  if (latencyMs >= SLOW_LATENCY_MS) state.slowModeUntil = Date.now() + 5 * 60 * 1000;
  if (Date.now() < state.circuitOpenUntil) return;
  state.consecutiveErrors = 0;
  if (state.backoffLevel > 0) state.backoffLevel -= 1;
}

function recordError({ engine = 'unknown', status = 0, reason = '' } = {}) {
  if (Date.now() < state.circuitOpenUntil) return; // parallel failures must not escalate twice
  const s = Number(status) || 0;
  const msg = String(reason || '');
  const hard = HARD_STATUS.has(s)
    || /HTML_MAINTENANCE|PORTAL_BLOCKED|ETIMEDOUT|ECONNRESET|ECONNABORTED|timeout|cloudflare/i.test(msg);
  state.consecutiveErrors += hard ? 2 : 1;
  if (state.consecutiveErrors < ERROR_TRIP_THRESHOLD) return;

  const pauseMs = BACKOFF_STEPS_MS[Math.min(state.backoffLevel, BACKOFF_STEPS_MS.length - 1)];
  state.circuitOpenUntil = Date.now() + pauseMs;
  state.backoffLevel = Math.min(state.backoffLevel + 1, BACKOFF_STEPS_MS.length - 1);
  state.consecutiveErrors = 0;
  state.lastCircuitReason = `${engine}:${s || msg || 'portal_err'}`;
  console.warn(`[PORTAL-GOVERNOR] Circuit OPEN ${Math.round(pauseMs / 60000)}m (${state.lastCircuitReason})`);
}

function claimNode(buyerId, engine = 'unknown', ttlMs = 3 * 60 * 1000) {
  const k = String(buyerId || '').trim();
  if (!k) return true;
  const now = Date.now();
  if (state.nodeLocks.size > 10000) {
    for (const [id, v] of state.nodeLocks) if (v.until <= now) state.nodeLocks.delete(id);
  }
  const held = state.nodeLocks.get(k);
  if (held && held.until > now && held.engine !== engine) return false;
  state.nodeLocks.set(k, { engine, until: now + ttlMs });
  return true;
}

function releaseNode(buyerId, engine = 'unknown') {
  const k = String(buyerId || '').trim();
  if (state.nodeLocks.get(k)?.engine === engine) state.nodeLocks.delete(k);
}

function getStatus() {
  const now = Date.now();
  const ist = getIstParts();
  return {
    istTime: `${String(ist.hour).padStart(2, '0')}:${String(ist.minute).padStart(2, '0')}`,
    mode: getWindowMode(ist),
    nightShieldActive: isNightShieldWindow(ist),
    inFlight: state.inFlight,
    maxInFlight: MAX_INFLIGHT,
    circuitOpen: now < state.circuitOpenUntil,
    circuitRemainingSec: Math.max(0, Math.ceil((state.circuitOpenUntil - now) / 1000)),
    lastCircuitReason: state.lastCircuitReason,
    slowModeActive: now < state.slowModeUntil,
    rpmUsed: state.reqTimestamps.filter((t) => t >= now - 60000).length,
    rpmBudget: getCurrentRpmBudget(ist),
    nightSkips: state.nightSkips,
    circuitSkips: state.circuitSkips,
    budgetWaits: state.budgetWaits,
    activeNodeLocks: state.nodeLocks.size
  };
}

module.exports = {
  runWithContext, getContext, getIstParts, isNightShieldWindow, getWindowMode,
  getCurrentRpmBudget, canRunBackground, executePortalCall, recordSuccess,
  recordError, claimNode, releaseNode, getStatus
};
