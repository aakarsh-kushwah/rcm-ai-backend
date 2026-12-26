import axios from 'axios';

const TOKEN_KEY = 'rcm_lifelines_token';
const LEGACY_TOKEN_KEY = 'lifelines_token';
const rawBase = process.env.REACT_APP_API_URL || 'http://localhost:5000/api';
export const API_BASE = rawBase.endsWith('/api') ? rawBase : `${rawBase.replace(/\/+$/, '')}/api`;

const DEFAULT_TIMEOUT_MS = 30000;
const SYNC_TIMEOUT_MS = 60000;
const LIVE_CHECK_TIMEOUT_MS = 12000;
const ADMIN_TIMEOUT_MS = 60000;
const MAX_RETRIES = 2;
const RETRY_BASE_MS = 400;
const RETRY_MAX_MS = 4000;
const DEFAULT_CACHE_TTL_MS = 15000;
const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

const PATHS = {
  sync: '/sync',
  logout: '/logout',
  liveCheck: '/live-check',
  syncStatus: '/status',
  overview: '/overview',
  activePurchasers: '/active-purchasers',
  children: '/children',
  assistantQuery: '/assistant-query',
  newJoinings: '/new-joinings',
  member: '/member',
  search: '/search',
  territory: '/territory',
  followup: '/followup',
  turnoverHistory: '/turnover-history',
  photo: '/photo',
  buildRequest: '/build-request',
  buildStatus: '/build-status',
  adminBuildRequests: '/admin/build-requests',
  adminClosingSnapshot: '/admin/closing-snapshot'
};

export const UNAUTHORIZED_EVENT = 'lifelines:unauthorized';

export const getLifelinesToken = () => {
  try {
    return localStorage.getItem(TOKEN_KEY) || localStorage.getItem(LEGACY_TOKEN_KEY) || null;
  } catch {
    return null;
  }
};

export const setLifelinesToken = (token) => {
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
      localStorage.setItem(LEGACY_TOKEN_KEY, token);
    }
  } catch {}
};

export const clearLifelinesToken = () => {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(LEGACY_TOKEN_KEY);
  } catch {}
};

export const api = axios.create({
  baseURL: `${API_BASE}/lifelines`,
  timeout: DEFAULT_TIMEOUT_MS,
  headers: {
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store'
  }
});

api.interceptors.request.use((config) => {
  const token = getLifelinesToken();
  config.__tokenAtRequest = token || '';
  if (token) {
    config.headers['x-lifelines-token'] = token;
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function backoffDelay(attempt, error) {
  const retryAfter = Number(error?.response?.headers?.['retry-after']);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(retryAfter * 1000, 10000);
  }
  const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** attempt);
  return Math.floor(Math.random() * ceiling);
}

function isRetryable(error) {
  const cfg = error.config;
  if (!cfg || cfg.__noRetry) return false;
  if (axios.isCancel(error)) return false;
  if (String(cfg.method || 'get').toLowerCase() !== 'get') return false;
  if (!error.response) return true;
  return RETRYABLE_STATUS.has(error.response.status);
}

function normalizeError(error) {
  if (error?.isLifelinesError) return error;
  const status = error?.response?.status || 0;
  const data = error?.response?.data || null;
  const canceled = axios.isCancel(error);
  const isTimeout = error?.code === 'ECONNABORTED';
  const message = canceled
    ? 'Request cancelled'
    : isTimeout
      ? 'The server took too long to respond. Please try again.'
      : data?.message ||
        (!error?.response ? 'Network problem. Please check your connection.' : `Request failed (${status})`);

  const err = new Error(message);
  err.isLifelinesError = true;
  err.status = status;
  err.code = data?.code || null;
  err.data = data;
  err.isNetwork = !error?.response && !canceled;
  err.isCanceled = canceled;
  return err;
}

api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const status = error?.response?.status;
    const data = error?.response?.data;
    const cfg = error?.config || {};
    const currentToken = getLifelinesToken() || '';
    const tokenMatches = !cfg.__tokenAtRequest || cfg.__tokenAtRequest === currentToken;

    const authLost =
      status === 401 &&
      !cfg.__skipAuthRedirect &&
      tokenMatches &&
      (data?.code === 'LIFELINES_AUTH_REQUIRED' || /session expired/i.test(data?.message || ''));

    if (authLost) {
      clearLifelinesToken();
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
      }
      throw normalizeError(error);
    }

    if (isRetryable(error)) {
      cfg.__retryCount = (cfg.__retryCount || 0) + 1;
      if (cfg.__retryCount <= MAX_RETRIES) {
        await sleep(backoffDelay(cfg.__retryCount, error));
        return api.request(cfg);
      }
    }

    throw normalizeError(error);
  }
);

const inflight = new Map();
const readCache = new Map();

export function clearLifelinesCache() {
  readCache.clear();
  inflight.clear();
}

function get(
  path,
  { params, signal, noRetry, timeout, cacheTtlMs = DEFAULT_CACHE_TTL_MS, forceRefresh = false } = {}
) {
  const tokenPart = getLifelinesToken() || '';
  const key = `${path}|${JSON.stringify(params || {})}|${tokenPart}`;
  const baseTtl = Math.max(0, Number(cacheTtlMs) || 0);
  const ttl = forceRefresh ? 0 : baseTtl;

  if (!signal && ttl > 0) {
    const cached = readCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return Promise.resolve(cached.data);
    }
    if (cached) readCache.delete(key);
  }

  const run = () =>
    api
      .get(path, { params, signal, timeout, __noRetry: noRetry })
      .then((r) => {
        const storeTtl = baseTtl > 0 ? baseTtl : DEFAULT_CACHE_TTL_MS;
        if (!signal && storeTtl > 0) {
          readCache.set(key, { data: r.data, expiresAt: Date.now() + storeTtl });
        }
        return r.data;
      });

  if (signal) return run();

  const hit = inflight.get(key);
  if (hit && !forceRefresh) return hit;

  const promise = run().finally(() => {
    if (inflight.get(key) === promise) inflight.delete(key);
  });
  inflight.set(key, promise);
  return promise;
}

const enc = encodeURIComponent;

export async function syncLifelines(buyerId, password, opts = {}) {
  const res = await api.post(
    PATHS.sync,
    { buyerId, password, ...(opts.email ? { email: opts.email } : {}) },
    { timeout: SYNC_TIMEOUT_MS, __noRetry: true, __skipAuthRedirect: true, signal: opts.signal }
  );
  const json = res.data;
  const token = json?.lifelinesToken || json?.token;
  if (json?.success && token) {
    setLifelinesToken(token);
    clearLifelinesCache();
  }
  return json;
}

export async function logoutLifelines() {
  try {
    await api.post(PATHS.logout, {}, { __noRetry: true, __skipAuthRedirect: true });
  } finally {
    clearLifelinesToken();
    clearLifelinesCache();
  }
  return { success: true };
}

export async function requestLifelineBuild(payload, opts = {}) {
  const res = await api.post(PATHS.buildRequest, payload, {
    __noRetry: true,
    __skipAuthRedirect: true,
    signal: opts.signal
  });
  return res.data;
}

export const getBuildRequestStatus = (buyerId, opts) =>
  get(`${PATHS.buildStatus}/${enc(buyerId)}`, { ...opts, noRetry: true, cacheTtlMs: 3000 });

export const liveCheckLifelines = (buyerId, opts) =>
  get(`${PATHS.liveCheck}/${enc(buyerId)}`, {
    ...opts,
    noRetry: true,
    cacheTtlMs: 0,
    timeout: opts?.timeout || LIVE_CHECK_TIMEOUT_MS
  });

export const getLifelinesOverview = (buyerId, monthKeyOrOpts = {}, maybeOpts = {}) => {
  const isStringMonth = typeof monthKeyOrOpts === 'string';
  const monthKey = isStringMonth ? monthKeyOrOpts.trim() : '';
  const opts = isStringMonth ? (maybeOpts || {}) : (monthKeyOrOpts || {});
  const params = {
    ...(opts.params || {}),
    ...(monthKey ? { monthKey } : {})
  };
  return get(`${PATHS.overview}/${enc(buyerId)}`, {
    ...opts,
    params: Object.keys(params).length ? params : undefined
  });
};

export const getActivePurchasers = (
  buyerId,
  { monthKey = '', leg = '', limit = 5000 } = {},
  opts = {}
) => {
  const path = buyerId ? `${PATHS.activePurchasers}/${enc(buyerId)}` : PATHS.activePurchasers;
  const params = {
    ...(monthKey ? { monthKey } : {}),
    ...(leg ? { leg } : {}),
    ...(limit ? { limit } : {})
  };
  return get(path, { ...opts, params });
};

export const getSyncStatus = (buyerId, opts) =>
  get(`${PATHS.syncStatus}/${enc(buyerId)}`, { ...opts, noRetry: true, cacheTtlMs: 4000 });

export const getAssistantQuery = (buyerId, query = 'all', monthKey = '', opts) =>
  get(PATHS.assistantQuery, { ...opts, params: { buyerId, query, monthKey, limit: 5000 } });

export const getNewJoinings = (buyerId, { months = 3, monthKey = '', limit } = {}, opts) =>
  get(`${PATHS.newJoinings}/${enc(buyerId)}`, {
    ...opts,
    params: { months, ...(monthKey ? { monthKey } : {}), ...(limit ? { limit } : {}) }
  });

export const getTreeChildren = (buyerId, parentId, opts) =>
  get(`${PATHS.children}/${enc(buyerId)}`, { ...opts, params: { parentId } });

export const getMemberProfile = (rootBuyerId, memberId, opts) =>
  get(`${PATHS.member}/${enc(memberId)}`, { ...opts, params: { rootBuyerId } });

export const getMemberFullProfile = getMemberProfile;

export const searchLifelines = (rootBuyerId, q, limit = 20, opts) =>
  get(PATHS.search, { ...opts, params: { rootBuyerId, q, limit } });

export const getTerritorySummary = (buyerId, opts) =>
  get(`${PATHS.territory}/${enc(buyerId)}`, opts);

export const getFollowupList = (buyerId, opts) =>
  get(`${PATHS.followup}/${enc(buyerId)}`, opts);

export const getTurnoverHistory = (buyerId, opts) =>
  get(PATHS.turnoverHistory, { ...opts, params: { buyerId } });

export const updateCustomPhoto = (buyerId, photoUrl) =>
  api.post(PATHS.photo, { buyerId, custom_photo_url: photoUrl }, { __noRetry: true }).then((r) => {
    clearLifelinesCache();
    return r.data;
  });

export const getAdminBuildRequests = (status = '', opts) =>
  get(PATHS.adminBuildRequests, {
    ...opts,
    params: status ? { status } : {},
    noRetry: true
  });

export const markBuildReadyAndNotify = (idOrBuyerId, payload = {}, opts = {}) => {
  const path = idOrBuyerId
    ? `${PATHS.adminBuildRequests}/${enc(idOrBuyerId)}/ready`
    : `${PATHS.adminBuildRequests}/ready`;
  return api.post(path, payload, { __noRetry: true, signal: opts.signal }).then((r) => {
    clearLifelinesCache();
    return r.data;
  });
};

export const triggerClosingSnapshotAdmin = (monthKey = '', opts = {}) =>
  api
    .post(
      PATHS.adminClosingSnapshot,
      monthKey ? { monthKey } : {},
      { timeout: ADMIN_TIMEOUT_MS, __noRetry: true, signal: opts.signal }
    )
    .then((r) => {
      clearLifelinesCache();
      return r.data;
    });

export default api;