'use strict';
/* rcm-patch-v4 */

/**
 * @file controllers/lifelineReportsController.js
 * @description Lifeline report endpoints (v2.1): Shared-tree lft/rgt range scans,
 *              canonical 3-bucket SQL, keyset pagination, reports-pool isolation,
 *              single-flight caching, honest 503 on overload.
 *
 * Exported handlers (names unchanged):
 *   getNewJoinings / newJoinings / getNewJoiningsList, getActiveBuilders,
 *   getActivePurchasers / activePurchasers, getAssistantQuery / assistantQuery,
 *   getGroupAlerts, markGroupAlertsRead, clearGroupAlerts
 */

const core = require('../services/lifelineCore');
const alertService = require('../services/rcmAlertService');
const {
  Sequelize,
  runReport,
  coalesce,
  invalidateCoalesce,
  isOverloadError,
  ReportOverloadError
} = require('../config/db');

const {
  sanitizeMonthKeyParam,
  pickValidName,
  sendSafe,
  setNoStore,
  isForceRefreshReq,
  safeNumber,
  round2,
  monthKeyOf,
  monthLabelOf,
  cleanMonthKey,
  dashedMonthKey,
  getCurrentAndClosedMonthKeys,
  resolveRoot,
  LIST_CACHE_TTL_MS,
  cachedCompute,
  loadIdentities,
  pickPhoto,
  pickMobile,
  pickPin,
  loadTree,
  loadMonthAdjustedTree,
  isInSubtree,
  isNodeTerminatedStrict,
  assignLegLetters,
  analyzeTreeCached,
  computeSubtreeStatsCached,
  getAvailableMonthKeys,
  buildSubtreeOverview,
  fetchTurnoverRows,
  parseQuery
} = core;

// ---------------------------------------------------------------------------
// Generic helpers
// ---------------------------------------------------------------------------
const safeTimeout = (promise, ms, fallback) =>
  core && typeof core.withTimeout === 'function'
    ? core.withTimeout(promise, ms, fallback)
    : Promise.race([
        Promise.resolve(promise).catch(() => fallback),
        new Promise((resolve) => setTimeout(() => resolve(fallback), ms))
      ]);

const withDeadline = (promise, ms, code) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new ReportOverloadError(code, 'Service is busy. Please retry shortly.', 2)),
      ms
    );
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });

class ClientError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.name = 'ClientError';
    this.statusCode = statusCode;
  }
}

const QUERY_TIMEOUT_RE =
  /max_statement_time|maximum statement execution time|Query execution was interrupted|ER_STATEMENT_TIMEOUT|ER_QUERY_TIMEOUT|ConnectionAcquireTimeout|Operation timeout/i;

const isQueryTimeoutError = (err) => {
  if (!err) return false;
  const errno = Number(err.errno ?? err?.parent?.errno ?? err?.original?.errno);
  if ([1969, 3024, 1317].includes(errno)) return true;
  const msg = `${err.name || ''} ${err.code || ''} ${err.message || ''} ${err?.parent?.message || ''}`;
  return QUERY_TIMEOUT_RE.test(msg);
};

const isUnavailableError = (err) => isOverloadError(err) || isQueryTimeoutError(err);

const respondUnavailable = (res, err) => {
  const retryAfter = Math.max(1, Math.ceil(Number(err?.retryAfterSec) || 2));
  try {
    if (!res.headersSent) res.setHeader('Retry-After', String(retryAfter));
  } catch (_) {
    /* ignore */
  }
  return sendSafe(res, 503, {
    success: false,
    code: err?.code && isOverloadError(err) ? err.code : 'DB_BUSY',
    retryable: true,
    retryAfterSec: retryAfter,
    message: 'Reports are busy right now. Please retry shortly.'
  });
};

const handleError = (res, err, label) => {
  if (err instanceof ClientError) {
    return sendSafe(res, err.statusCode, { success: false, message: err.message });
  }
  if (isUnavailableError(err)) {
    console.warn(`[${label}] 503 (${err.code || err.name}): ${err.message}`);
    return respondUnavailable(res, err);
  }
  console.error(`Error in ${label}:`, err && err.message);
  return sendSafe(res, 500, { success: false, message: `Failed to load ${label}.` });
};

const qs = (sq, sql, replacements) =>
  sq.query(sql, { replacements, type: Sequelize.QueryTypes.SELECT });

const normLeg = (raw) =>
  String(raw === null || raw === undefined ? '' : raw)
    .toUpperCase()
    .replace(/^LEG\s*/, '')
    .trim();

const legLabelOf = (letter) => (letter && letter !== 'OTHER' && letter !== 'SELF' ? `Leg ${letter}` : '');

const letterForIndex = (idx) => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  if (idx < alphabet.length) return alphabet[idx];
  return `L${idx + 1}`;
};

const legOfLft = (lftVal, legs) => {
  const n = Number(lftVal);
  if (!Number.isFinite(n) || !Array.isArray(legs)) return 'OTHER';
  for (let i = 0; i < legs.length; i += 1) {
    if (n >= legs[i].lft && n <= legs[i].rgt) return legs[i].letter;
  }
  return 'OTHER';
};

const getCurrentKey = () => {
  try {
    const r = getCurrentAndClosedMonthKeys();
    if (r && r.currentKey) return String(r.currentKey);
  } catch (_) {
    /* fall through */
  }
  return monthKeyOf(new Date());
};

function resolveMonthKeyParam(req) {
  const raw = sanitizeMonthKeyParam(req.query.monthKey) || req.query.month_key || '';
  const clean = String(cleanMonthKey(raw) || raw || '').replace(/\D/g, '').slice(0, 6);
  if (!/^\d{6}$/.test(clean)) return '';
  const mm = Number(clean.slice(4, 6));
  return mm >= 1 && mm <= 12 ? clean : '';
}

const encodeCursor = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const decodeCursor = (str) => {
  try {
    const obj = JSON.parse(Buffer.from(String(str), 'base64url').toString('utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch (_) {
    return null;
  }
};

// page -> cursor memory so legacy `page=N` scrolling never needs deep OFFSET
const pageCursorCache = new Map();
const PAGE_CURSOR_TTL_MS = 10 * 60 * 1000;
const rememberPageCursor = (baseKey, page, cursor) => {
  if (!cursor) return;
  if (pageCursorCache.size > 3000) pageCursorCache.clear();
  pageCursorCache.set(`${baseKey}|p${page}`, { at: Date.now(), cursor });
};
const recallPageCursor = (baseKey, page) => {
  const hit = pageCursorCache.get(`${baseKey}|p${page}`);
  if (!hit) return null;
  if (Date.now() - hit.at > PAGE_CURSOR_TTL_MS) {
    pageCursorCache.delete(`${baseKey}|p${page}`);
    return null;
  }
  return hit.cursor;
};

// ---------------------------------------------------------------------------
// Tree-backed handlers gate (builders / new-joinings still use the in-memory tree)
// ---------------------------------------------------------------------------
const treeGate = { running: 0, queue: [] };
const TREE_MAX = 1;
const TREE_QUEUE_MAX = 4;
const TREE_WAIT_MS = 5000;
const TREE_SLOT_MAX_MS = 60000;

const runTreeJob = (fn) =>
  new Promise((resolve, reject) => {
    const start = () => {
      treeGate.running += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        clearTimeout(watchdog);
        treeGate.running = Math.max(0, treeGate.running - 1);
        const next = treeGate.queue.shift();
        if (next) {
          clearTimeout(next.timer);
          next.start();
        }
      };
      const watchdog = setTimeout(release, TREE_SLOT_MAX_MS);
      Promise.resolve()
        .then(fn)
        .then(
          (v) => {
            resolve(v);
            release();
          },
          (e) => {
            reject(e);
            release();
          }
        );
    };

    if (treeGate.running < TREE_MAX) return start();
    if (treeGate.queue.length >= TREE_QUEUE_MAX) {
      return reject(new ReportOverloadError('TREE_REPORTS_OVERLOADED', 'Reports are busy. Please retry shortly.', 3));
    }
    const item = { start, timer: null };
    item.timer = setTimeout(() => {
      const idx = treeGate.queue.indexOf(item);
      if (idx >= 0) treeGate.queue.splice(idx, 1);
      reject(new ReportOverloadError('TREE_REPORTS_QUEUE_TIMEOUT', 'Reports are busy. Please retry shortly.', 3));
    }, TREE_WAIT_MS);
    treeGate.queue.push(item);
    return undefined;
  });

// ---------------------------------------------------------------------------
// Schema probe (cached) - never assume optional columns exist
// ---------------------------------------------------------------------------
const SCHEMA_TABLES = ['rcm_downline_nodes', 'rcm_member_monthly_snapshots', 'rcm_identities'];
const NODE_REQUIRED = ['buyer_id', 'parent_id', 'status', 'self_pv'];

function getSchema() {
  return coalesce(
    'schema:v3',
    10 * 60 * 1000,
    async () => {
      const rows = await runReport((sq) =>
        qs(
          sq,
          `SELECT TABLE_NAME AS t, COLUMN_NAME AS c
             FROM INFORMATION_SCHEMA.COLUMNS
            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (:tables)`,
          { tables: SCHEMA_TABLES }
        )
      );
      const sets = {};
      for (const r of rows) {
        const t = String(r.t).toLowerCase();
        if (!sets[t]) sets[t] = new Set();
        sets[t].add(String(r.c).toLowerCase());
      }
      const nodes = sets.rcm_downline_nodes || new Set();
      const missing = NODE_REQUIRED.filter((c) => !nodes.has(c));
      if (missing.length > 0) {
        throw new Error(`rcm_downline_nodes is missing required columns: ${missing.join(', ')}`);
      }
      const snaps = sets.rcm_member_monthly_snapshots || new Set();
      const ident = sets.rcm_identities || new Set();

      const pvParts = ['pv', 'self_pv'].filter((c) => snaps.has(c));
      const amtParts = ['purchase_amt', 'repurchase_amt'].filter((c) => snaps.has(c));
      const snapOk = snaps.has('buyer_id') && snaps.has('month_key') && pvParts.length > 0;

      const nodeAmtCols = ['self_repurchase_amt', 'repurchase_amt'].filter((c) => nodes.has(c));
      const nodeAmtExpr =
        nodeAmtCols.length === 2
          ? 'GREATEST(COALESCE(n.self_repurchase_amt, 0), COALESCE(n.repurchase_amt, 0))'
          : nodeAmtCols.length === 1
          ? `COALESCE(n.${nodeAmtCols[0]}, 0)`
          : '0';

      return {
        nameCol: nodes.has('name') ? 'name' : null,
        depthCol: nodes.has('depth_level') ? 'depth_level' : nodes.has('depth') ? 'depth' : null,
        kycCol: nodes.has('kyc_status') ? 'kyc_status' : null,
        hasLftRgt: nodes.has('lft') && nodes.has('rgt'),
        nodeAmtExpr,
        snapOk,
        snapPv: pvParts.length === 0 ? '0' : `GREATEST(${pvParts.map((c) => `COALESCE(s.${c},0)`).join(', ')})`,
        snapAmt: amtParts.length === 0 ? '0' : `GREATEST(${amtParts.map((c) => `COALESCE(s.${c},0)`).join(', ')})`,
        snapPositive: pvParts.length === 0 ? '1 = 0' : `(${pvParts.map((c) => `s.${c} > 0`).join(' OR ')})`,
        identHasPin: ident.has('highest_pin')
      };
    },
    { shared: false }
  );
}

/**
 * Resolves owner's global nested-set (lft, rgt) and direct leg heads.
 * Works identically for uplines and downlines in a shared tree without
 * depending on mutable root_buyer_id or leg_type columns.
 */
function getOwnerTreeScope(rootId, schema, force) {
  return coalesce(
    `scope:v3:${rootId}`,
    60 * 1000,
    () =>
      runReport(async (sq) => {
        const [metaRows, directRows] = await Promise.all([
          qs(
            sq,
            `SELECT owner_id, member_count, leg_source, leg_heads, reconciled_at, view_month
               FROM rcm_tree_meta
              WHERE owner_id = :r
              LIMIT 1`,
            { r: Number(rootId) }
          ).catch(() => []),
          qs(
            sq,
            `SELECT buyer_id, ${schema.nameCol ? `${schema.nameCol} AS node_name,` : ''} leg_type, ${schema.hasLftRgt ? 'lft, rgt,' : 'NULL AS lft, NULL AS rgt,'} total_group_pv
               FROM rcm_downline_nodes
              WHERE parent_id = :rStr
              ORDER BY COALESCE(total_group_pv, 0) DESC, buyer_id ASC`,
            { rStr: String(rootId) }
          )
        ]);

        // Preserve stored leg_type only if every direct child has a distinct valid single letter
        const storedLetters = directRows.map((d) => normLeg(d.leg_type));
        const storedValidDistinct =
          directRows.length > 0 &&
          storedLetters.every((l) => /^[A-Z]$/.test(l)) &&
          new Set(storedLetters).size === directRows.length;

        const legs = directRows.map((d, idx) => ({
          letter: storedValidDistinct ? storedLetters[idx] : letterForIndex(idx),
          headId: Number(d.buyer_id),
          headName: d.node_name || null,
          lft: d.lft !== null ? Number(d.lft) : null,
          rgt: d.rgt !== null ? Number(d.rgt) : null
        }));

        const metaRow = metaRows[0] || null;
        if (metaRow && metaRow.reconciled_at) {
          let tmLegs = legs;
          if (metaRow.leg_heads) {
            try {
              const parsedHeads = typeof metaRow.leg_heads === 'string' ? JSON.parse(metaRow.leg_heads) : metaRow.leg_heads;
              if (parsedHeads && typeof parsedHeads === 'object' && !Array.isArray(parsedHeads)) {
                const directById = new Map(directRows.map((d) => [Number(d.buyer_id), d]));
                const built = [];
                for (const [rawLetter, rawVal] of Object.entries(parsedHeads)) {
                  const letter = normLeg(rawLetter);
                  const headId = Number(rawVal && typeof rawVal === 'object' ? (rawVal.buyer_id || rawVal.headId || rawVal.id) : rawVal);
                  if (!letter || !Number.isFinite(headId) || headId <= 0) continue;
                  const d = directById.get(headId);
                  built.push({
                    letter,
                    headId,
                    headName: d ? (d.node_name || null) : null,
                    lft: d && d.lft !== null ? Number(d.lft) : null,
                    rgt: d && d.rgt !== null ? Number(d.rgt) : null
                  });
                }
                if (built.length > 0) {
                  built.sort((a, b) => a.letter.localeCompare(b.letter));
                  tmLegs = built;
                }
              }
            } catch (_) {}
          }
          return {
            kind: 'tm',
            lft: null,
            rgt: null,
            legs: tmLegs,
            memberCount: Number(metaRow.member_count || 0),
            legSource: metaRow.leg_source || null,
            viewMonth: metaRow.view_month ? String(metaRow.view_month) : null
          };
        }

        if (!schema.hasLftRgt) return { kind: 'cte', lft: null, rgt: null, legs };

        const rootRows = await qs(
          sq,
          'SELECT buyer_id, lft, rgt FROM rcm_downline_nodes WHERE buyer_id = :r LIMIT 1',
          { r: Number(rootId) }
        );
        const root = rootRows[0];
        const rootLft = root && root.lft !== null ? Number(root.lft) : null;
        const rootRgt = root && root.rgt !== null ? Number(root.rgt) : null;
        const allKidsHaveBounds =
          directRows.length > 0 &&
          directRows.every((d) => d.lft !== null && d.rgt !== null && Number(d.rgt) >= Number(d.lft));

        if (rootLft !== null && rootRgt !== null && rootRgt >= rootLft && (directRows.length === 0 || allKidsHaveBounds)) {
          return { kind: 'lft', lft: rootLft, rgt: rootRgt, legs };
        }
        return { kind: 'cte', lft: null, rgt: null, legs };
      }),
    { shared: false, force }
  );
}

async function buildCtx({ rootId, monthKey, force }) {
  const currentKey = getCurrentKey();
  const mk = monthKey || currentKey;
  const isCurrent = mk === currentKey;
  const schema = await getSchema();
  const treeScope = await getOwnerTreeScope(rootId, schema, force);
  if (!isCurrent && !schema.snapOk) {
    throw new Error('rcm_member_monthly_snapshots is missing pv columns; closed-month reports unavailable.');
  }
  const useActiveView =
    isCurrent &&
    treeScope.kind === 'tm' &&
    Boolean(treeScope.viewMonth) &&
    cleanMonthKey(treeScope.viewMonth) === cleanMonthKey(mk);
  return {
    rootId: Number(rootId),
    rootStr: String(rootId),
    treeScope,
    kind: treeScope.kind,
    useActiveView,
    mk,
    mkd: dashedMonthKey(mk),
    currentKey,
    isCurrent,
    schema,
    force: Boolean(force)
  };
}

// ---------------------------------------------------------------------------
// Canonical SQL building blocks
// ---------------------------------------------------------------------------
const CTE_SQL = `WITH RECURSIVE sub (buyer_id) AS (
  SELECT c.buyer_id FROM rcm_downline_nodes c WHERE c.parent_id = :rootStr
  UNION
  SELECT c.buyer_id FROM rcm_downline_nodes c
    INNER JOIN sub s ON c.parent_id = CAST(s.buyer_id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_unicode_ci
)`;

function snapDerivedSql(schema) {
  return `SELECT s.buyer_id, MAX(${schema.snapPv}) AS pv, MAX(${schema.snapAmt}) AS amt
            FROM rcm_member_monthly_snapshots s
           WHERE s.month_key IN (:mk, :mkd) AND ${schema.snapPositive}
           GROUP BY s.buyer_id`;
}

function buildScope(ctx, { leg = '', needIdentity = false } = {}) {
  const params = { rootId: ctx.rootId, rootStr: ctx.rootStr };
  const where = [];
  let prefix = '';
  let from;

  if (ctx.kind === 'tm') {
    from = 'rcm_tree_members tm INNER JOIN rcm_downline_nodes n ON n.buyer_id = tm.buyer_id';
    where.push('tm.owner_id = :rootId', 'n.buyer_id <> :rootId');
    if (leg && leg !== 'ALL') {
      if (leg === 'OTHER') {
        where.push("(tm.leg IS NULL OR TRIM(tm.leg) = '' OR tm.leg = 'OTHER')");
      } else {
        where.push('tm.leg = :legTm');
        params.legTm = leg;
      }
    }
  } else if (ctx.kind === 'lft') {
    from = 'rcm_downline_nodes n';
    if (leg && leg !== 'ALL') {
      const targetLeg = ctx.treeScope.legs.find((l) => l.letter === leg);
      if (targetLeg) {
        where.push('n.lft >= :legLft', 'n.lft <= :legRgt');
        params.legLft = targetLeg.lft;
        params.legRgt = targetLeg.rgt;
      } else {
        where.push('1 = 0');
      }
    } else {
      where.push('n.lft > :rootLft', 'n.lft < :rootRgt');
      params.rootLft = ctx.treeScope.lft;
      params.rootRgt = ctx.treeScope.rgt;
    }
  } else {
    prefix = CTE_SQL;
    from = 'sub INNER JOIN rcm_downline_nodes n ON n.buyer_id = sub.buyer_id';
    where.push('n.buyer_id <> :rootId');
    if (leg && leg !== 'ALL') {
      if (leg === 'OTHER') {
        where.push("(n.leg_type IS NULL OR TRIM(n.leg_type) = '')");
      } else {
        where.push('n.leg_type IN (:legA, :legB)');
        params.legA = leg;
        params.legB = `Leg ${leg}`;
      }
    }
  }

  let pv = 'n.self_pv';
  if (!ctx.isCurrent) {
    from += ` LEFT JOIN (${snapDerivedSql(ctx.schema)}) sp ON sp.buyer_id = n.buyer_id`;
    params.mk = ctx.mk;
    params.mkd = ctx.mkd;
    pv = 'sp.pv';
  }
  if (needIdentity) from += ' LEFT JOIN rcm_identities i ON i.buyer_id = n.buyer_id';

  return { prefix, from, where, params, pv };
}

const nonActivePred = (pv) => `(${pv} IS NULL OR ${pv} <= 0)`;

function bucketPred(bucket, pv) {
  if (bucket === 'active') return `${pv} > 0`;
  if (bucket === 'terminated') return `(${nonActivePred(pv)} AND n.status = 0)`;
  return `(${nonActivePred(pv)} AND (n.status IS NULL OR n.status <> 0))`;
}

function foldCounts(rows) {
  const legs = {};
  const totals = { active: 0, inactive: 0, terminated: 0, total: 0, activePv: 0 };
  for (const r of rows) {
    const key = normLeg(r.leg) || 'OTHER';
    if (!legs[key]) legs[key] = { active: 0, inactive: 0, terminated: 0, total: 0, activePv: 0 };
    const a = safeNumber(r.active_cnt, 0);
    const i = safeNumber(r.inactive_cnt, 0);
    const t = safeNumber(r.terminated_cnt, 0);
    const n = safeNumber(r.total_cnt, 0);
    const pv = safeNumber(r.active_pv, 0);
    legs[key].active += a;
    legs[key].inactive += i;
    legs[key].terminated += t;
    legs[key].total += n;
    legs[key].activePv = round2(legs[key].activePv + pv);
    totals.active += a;
    totals.inactive += i;
    totals.terminated += t;
    totals.total += n;
    totals.activePv = round2(totals.activePv + pv);
  }
  const invariantOk = totals.active + totals.inactive + totals.terminated === totals.total;
  if (!invariantOk) console.error('[CANONICAL COUNT INVARIANT BROKEN]', JSON.stringify(totals));
  return { legs, totals, invariantOk };
}

function getBucketCounts(ctx) {
  const key = `cnt:v3:${ctx.rootId}:${ctx.mk}:${ctx.kind}`;
  return coalesce(
    key,
    ctx.isCurrent ? 3 * 1000 : 10 * 60 * 1000,
    () =>
      runReport(
        async (sq) => {
          const scope = buildScope(ctx);
          const pv = scope.pv;
          const nonActive = nonActivePred(pv);

          let legExpr = 'n.leg_type';
          if (ctx.kind === 'tm') {
            legExpr = 'tm.leg';
          } else if (ctx.kind === 'lft' && ctx.treeScope.legs.length > 0) {
            const parts = ctx.treeScope.legs.map((l, idx) => {
              scope.params[`lf${idx}`] = l.lft;
              scope.params[`rg${idx}`] = l.rgt;
              scope.params[`lk${idx}`] = l.letter;
              return `WHEN n.lft BETWEEN :lf${idx} AND :rg${idx} THEN :lk${idx}`;
            });
            legExpr = `CASE ${parts.join(' ')} ELSE 'OTHER' END`;
          }

          const rows = await qs(
            sq,
            `${scope.prefix}
             SELECT ${legExpr} AS leg,
                    SUM(CASE WHEN ${pv} > 0 THEN 1 ELSE 0 END) AS active_cnt,
                    SUM(CASE WHEN ${nonActive} AND (n.status IS NULL OR n.status <> 0) THEN 1 ELSE 0 END) AS inactive_cnt,
                    SUM(CASE WHEN ${nonActive} AND n.status = 0 THEN 1 ELSE 0 END) AS terminated_cnt,
                    COUNT(*) AS total_cnt,
                    COALESCE(SUM(CASE WHEN ${pv} > 0 THEN ${pv} ELSE 0 END), 0) AS active_pv
               FROM ${scope.from}
              WHERE ${scope.where.join(' AND ')}
              GROUP BY leg`,
            scope.params
          );
          return foldCounts(rows);
        },
        { timeoutMs: 8000 }
      ),
    { shared: false, force: ctx.force }
  );
}

function nodeSelectCols(ctx, scope) {
  const cols = [
    'n.buyer_id AS buyer_id',
    'n.parent_id AS parent_id',
    ctx.kind === 'tm' ? 'tm.leg AS leg_type' : 'n.leg_type AS leg_type',
    'n.status AS status',
    `COALESCE(${scope.pv}, 0) AS sel_pv`
  ];
  if (ctx.schema.hasLftRgt) cols.push('n.lft AS node_lft');
  if (ctx.schema.nameCol) cols.push(`n.${ctx.schema.nameCol} AS node_name`);
  if (ctx.kind === 'tm') {
    cols.push('tm.depth AS depth');
  } else if (ctx.schema.depthCol) {
    cols.push(`n.${ctx.schema.depthCol} AS depth`);
  }
  if (ctx.schema.kycCol) cols.push(`n.${ctx.schema.kycCol} AS node_kyc`);
  if (ctx.isCurrent) {
    cols.push(`${ctx.schema.nodeAmtExpr} AS sel_amt`);
  } else {
    cols.push('COALESCE(sp.amt, 0) AS sel_amt');
  }
  return cols.join(', ');
}

function filterParts(ctx, scope, bucket, filters) {
  const where = [];
  const pv = scope.pv;
  if (bucket === 'active') {
    if (filters.minPv !== null) {
      where.push(`${pv} >= :minPv`);
      scope.params.minPv = filters.minPv;
    }
    if (filters.maxPv !== null) {
      where.push(`${pv} <= :maxPv`);
      scope.params.maxPv = filters.maxPv;
    }
    if (filters.maxPvExcl !== null && filters.maxPvExcl !== undefined) {
      where.push(`${pv} < :maxPvExcl`);
      scope.params.maxPvExcl = filters.maxPvExcl;
    }
    if (filters.targetPv !== null) {
      where.push(`${pv} = :targetPv`);
      scope.params.targetPv = filters.targetPv;
    }
  }
  if (filters.pureConsumers) {
    where.push("(i.highest_pin IS NULL OR TRIM(i.highest_pin) = '')");
  }
  return where;
}

function hasRowFilters(filters, bucket) {
  if (filters.pureConsumers) return true;
  if (bucket !== 'active') return false;
  return filters.minPv !== null || filters.maxPv !== null || (filters.maxPvExcl !== null && filters.maxPvExcl !== undefined) || filters.targetPv !== null;
}

async function fetchBucketRows(ctx, { bucket, leg, filters, limit, offset, cursor, wantFilteredCount }) {
  const needIdentity = Boolean(filters.pureConsumers);
  if (needIdentity && !ctx.schema.identHasPin) {
    throw new ClientError('Pure-consumer filter is not available (identity pin column missing).', 400);
  }
  // [FAST-PATH] Direct indexed keyset read on rcm_active_view (~38ms even at 20L scale)
  if (bucket === 'active' && ctx.useActiveView && !needIdentity) {
    return runReport(
      async (sq) => {
        const params = { rootId: ctx.rootId, mk: ctx.mk };
        const where = [
          'av.owner_id = :rootId',
          'av.month_key = :mk',
          'av.buyer_id <> :rootId',
          'av.self_pv > 0'
        ];
        if (leg && leg !== 'ALL') {
          if (leg === 'OTHER') {
            where.push("(av.leg IS NULL OR TRIM(av.leg) = '' OR av.leg = 'OTHER')");
          } else {
            where.push('av.leg = :legTm');
            params.legTm = leg;
          }
        }
        if (filters.minPv !== null) {
          where.push('av.self_pv >= :minPv');
          params.minPv = filters.minPv;
        }
        const legOnlyWhere = [...where].join(' AND ');
        const legOnlyParams = { ...params };
        if (filters.maxPv !== null) {
          where.push('av.self_pv <= :maxPv');
          params.maxPv = filters.maxPv;
        }
        if (filters.maxPvExcl !== null && filters.maxPvExcl !== undefined) {
          where.push('av.self_pv < :maxPvExcl');
          params.maxPvExcl = filters.maxPvExcl;
        }
        if (filters.targetPv !== null) {
          where.push('av.self_pv = :targetPv');
          params.targetPv = filters.targetPv;
        }
        const isAsc = filters.sortDir === 'asc';
        const baseWhere = where.join(' AND ');
        const pageWhere = [...where];
        if (cursor) {
          pageWhere.push(
            isAsc
              ? '(av.self_pv > CAST(:cPv AS DECIMAL(14,4)) OR (av.self_pv = CAST(:cPv AS DECIMAL(14,4)) AND av.buyer_id > :cId))'
              : '(av.self_pv < CAST(:cPv AS DECIMAL(14,4)) OR (av.self_pv = CAST(:cPv AS DECIMAL(14,4)) AND av.buyer_id > :cId))'
          );
          params.cPv = String(cursor.pv);
          params.cId = Number(cursor.id);
        }
        const lim = Math.max(1, Math.min(25001, Math.floor(limit)));
        const off = cursor ? 0 : Math.max(0, Math.floor(offset || 0));
        const [rows, cntRows, clubRows] = await Promise.all([
          qs(
            sq,
            `SELECT av.buyer_id AS buyer_id,
                    av.parent_id AS parent_id,
                    av.leg AS leg_type,
                    1 AS status,
                    COALESCE(av.self_pv, 0) AS sel_pv,
                    av.name AS node_name,
                    av.depth AS depth,
                    COALESCE(av.amt, 0) AS sel_amt
               FROM rcm_active_view av
              WHERE ${pageWhere.join(' AND ')}
              ORDER BY av.self_pv ${isAsc ? 'ASC' : 'DESC'}, av.buyer_id ASC
              LIMIT ${lim} OFFSET ${off}`,
            params
          ),
          cursor
            ? Promise.resolve(null)
            : qs(
                sq,
                `SELECT COUNT(*) AS c,
                        COALESCE(SUM(av.self_pv), 0) AS sum_pv,
                        COALESCE(SUM(av.amt), 0) AS sum_amt
                   FROM rcm_active_view av
                  WHERE ${baseWhere}`,
                params
              ),
          cursor
            ? Promise.resolve(null)
            : qs(
                sq,
                `SELECT COUNT(*) AS c_all,
                        SUM(CASE WHEN av.self_pv >= 100   AND av.self_pv < 1500  THEN 1 ELSE 0 END) AS c_100,
                        SUM(CASE WHEN av.self_pv >= 1500  AND av.self_pv < 2500  THEN 1 ELSE 0 END) AS c_1500,
                        SUM(CASE WHEN av.self_pv >= 2500  AND av.self_pv < 5000  THEN 1 ELSE 0 END) AS c_2500,
                        SUM(CASE WHEN av.self_pv >= 5000  AND av.self_pv < 10000 THEN 1 ELSE 0 END) AS c_5000,
                        SUM(CASE WHEN av.self_pv >= 10000 AND av.self_pv < 25000 THEN 1 ELSE 0 END) AS c_10000,
                        SUM(CASE WHEN av.self_pv >= 25000 AND av.self_pv < 50000 THEN 1 ELSE 0 END) AS c_25000,
                        SUM(CASE WHEN av.self_pv >= 50000                        THEN 1 ELSE 0 END) AS c_50000
                   FROM rcm_active_view av
                  WHERE ${legOnlyWhere}`,
                legOnlyParams
              )
        ]);
        const cRow = clubRows && clubRows[0] ? clubRows[0] : null;
        return {
          rows,
          filteredCount: cntRows ? safeNumber(cntRows[0]?.c, 0) : null,
          filteredPv: cntRows ? round2(safeNumber(cntRows[0]?.sum_pv, 0)) : null,
          filteredAmt: cntRows ? round2(safeNumber(cntRows[0]?.sum_amt, 0)) : null,
          clubCounts: cRow
            ? {
                all: safeNumber(cRow.c_all, 0),
                c_100: safeNumber(cRow.c_100, 0),
                c_1500: safeNumber(cRow.c_1500, 0),
                c_2500: safeNumber(cRow.c_2500, 0),
                c_5000: safeNumber(cRow.c_5000, 0),
                c_10000: safeNumber(cRow.c_10000, 0),
                c_25000: safeNumber(cRow.c_25000, 0),
                c_50000: safeNumber(cRow.c_50000, 0)
              }
            : null,
          exactCount: Boolean(cntRows)
        };
      },
      { timeoutMs: 8000 }
    );
  }
  return runReport(
    async (sq) => {
      const scope = buildScope(ctx, { leg, needIdentity });
      const where = [...scope.where, `(${bucketPred(bucket, scope.pv)})`, ...filterParts(ctx, scope, bucket, filters)];
      const baseWhere = where.join(' AND ');
      const idCol = ctx.kind === 'tm' ? 'tm.buyer_id' : 'n.buyer_id';

      const isAsc = filters.sortDir === 'asc';
      const pageWhere = [...where];
      if (cursor) {
        if (bucket === 'active') {
          pageWhere.push(
            isAsc
              ? `(${scope.pv} > CAST(:cPv AS DECIMAL(14,4)) OR (${scope.pv} = CAST(:cPv AS DECIMAL(14,4)) AND n.buyer_id > :cId))`
              : `(${scope.pv} < CAST(:cPv AS DECIMAL(14,4)) OR (${scope.pv} = CAST(:cPv AS DECIMAL(14,4)) AND n.buyer_id > :cId))`
          );
          scope.params.cPv = String(cursor.pv);
        } else {
          pageWhere.push(`${idCol} > :cId`);
        }
        scope.params.cId = Number(cursor.id);
      }

      const order = bucket === 'active' ? `${scope.pv} ${isAsc ? 'ASC' : 'DESC'}, n.buyer_id ASC` : `${idCol} ASC`;
      const lim = Math.max(1, Math.min(25001, Math.floor(limit)));
      const off = cursor ? 0 : Math.max(0, Math.floor(offset || 0));

      const rows = await qs(
        sq,
        `${scope.prefix}
         SELECT ${nodeSelectCols(ctx, scope)}
           FROM ${scope.from}
          WHERE ${pageWhere.join(' AND ')}
          ORDER BY ${order}
          LIMIT ${lim} OFFSET ${off}`,
        scope.params
      );

      let filteredCount = null;
      if (wantFilteredCount) {
        const c = await qs(
          sq,
          `${scope.prefix} SELECT COUNT(*) AS c FROM ${scope.from} WHERE ${baseWhere}`,
          scope.params
        );
        filteredCount = safeNumber(c[0]?.c, 0);
      }
      return { rows, filteredCount };
    },
    { timeoutMs: 8000 }
  );
}

// ---------------------------------------------------------------------------
// Page enrichment (view rows, previous-month snapshots, identities)
// ---------------------------------------------------------------------------
async function loadViewRowsForIds(sq, ctx, ids) {
  if (!ids.length) return [];
  return qs(
    sq,
    `SELECT buyer_id, amt, amt_known, purchase_count, prev_pv, last_added_pv,
            first_purchase_at, last_purchase_at, reactivated
       FROM rcm_active_view
      WHERE owner_id = :o AND month_key = :mk AND buyer_id IN (:ids)`,
    { o: ctx.rootId, mk: ctx.mk, ids }
  );
}

async function loadSnapshotsForIds(sq, ctx, ids, monthKeys) {
  if (!ids.length || monthKeys.length === 0 || !ctx.schema.snapOk) return [];
  const keys = [...new Set(monthKeys.flatMap((k) => [k, dashedMonthKey(k)]))].filter(Boolean);
  return qs(
    sq,
    `SELECT s.buyer_id AS buyer_id, s.month_key AS month_key,
            ${ctx.schema.snapPv} AS pv, ${ctx.schema.snapAmt} AS amt
       FROM rcm_member_monthly_snapshots s
      WHERE s.buyer_id IN (:ids) AND s.month_key IN (:keys)`,
    { ids, keys }
  );
}

const resolveRowLeg = (ctx, row) => {
  if (ctx.kind === 'lft' && row.node_lft !== undefined && row.node_lft !== null) {
    return legOfLft(row.node_lft, ctx.treeScope.legs);
  }
  return normLeg(row.leg_type) || 'OTHER';
};

// ---------------------------------------------------------------------------
// GET /assistant-query  (canonical buckets + keyset pagination)
// ---------------------------------------------------------------------------
function parseFilters(parsed, reqQuery = {}) {
  const num = (v) => {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  };
  const qMin = num(reqQuery.minPv);
  const qMax = num(reqQuery.maxPv);
  const qMaxExcl = num(reqQuery.maxPvExcl);
  const sortRaw = String(reqQuery.sortDir || reqQuery.sort || '').trim().toLowerCase();
  return {
    minPv: qMin !== null ? qMin : num(parsed.minPv),
    maxPv: qMax !== null ? qMax : num(parsed.maxPv),
    maxPvExcl: qMaxExcl !== null ? qMaxExcl : null,
    targetPv: num(parsed.targetPv),
    sortDir: sortRaw === 'asc' ? 'asc' : 'desc',
    pureConsumers: Boolean(parsed.pureConsumers)
  };
}

async function buildAssistantPayload(p) {
  const { rootId, requestedMonthKey, bucket, leg, filters, limit, page, cursorIn, monthCount, force, baseKey } = p;
  const ctx = await buildCtx({ rootId, monthKey: requestedMonthKey, force });

  const [yy, mm] = [parseInt(ctx.mk.slice(0, 4), 10), parseInt(ctx.mk.slice(4, 6), 10)];
  const dynamicMonths = [];
  for (let i = 0; i < monthCount; i += 1) {
    const d = new Date(yy, mm - 1 - i, 1);
    const key = monthKeyOf(d);
    const isLive = key === ctx.currentKey;
    dynamicMonths.push({
      key,
      isLive,
      label: `${monthLabelOf(d)} (${isLive ? 'Current / Live' : 'Closed'})`
    });
  }
  const monthKeys = dynamicMonths.map((m) => m.key);
  const monthLabels = dynamicMonths.map((m) => m.label);

  let cursor = null;
  if (cursorIn) {
    const c = decodeCursor(cursorIn);
    if (!c || c.b !== bucket || c.mk !== ctx.mk || c.id === undefined) {
      throw new ClientError('Invalid or stale cursor. Restart from the first page.', 400);
    }
    cursor = c;
  } else if (page > 1) {
    const remembered = recallPageCursor(baseKey, page);
    if (remembered) {
      const c = decodeCursor(remembered);
      if (c && c.b === bucket && c.mk === ctx.mk) cursor = c;
    }
  }
  const offset = cursor ? 0 : (page - 1) * limit;

  const filtered = hasRowFilters(filters, bucket);
  const isCursorPage = Boolean(cursor);
  const [countsRaw, avLegRows, bucketRes] = await Promise.all([
    isCursorPage ? Promise.resolve(null) : getBucketCounts(ctx),
    !isCursorPage && ctx.useActiveView
      ? runReport(
          (sq) =>
            qs(
              sq,
              `SELECT COALESCE(NULLIF(TRIM(leg), ''), 'OTHER') AS leg,
                      COUNT(*) AS cnt,
                      COALESCE(SUM(self_pv), 0) AS active_pv,
                      COALESCE(SUM(amt), 0) AS active_amt
                 FROM rcm_active_view
                WHERE owner_id = :o AND month_key = :mk AND buyer_id <> :o AND self_pv > 0
                GROUP BY 1`,
              { o: ctx.rootId, mk: ctx.mk }
            ),
          { timeoutMs: 15000 }
        ).catch(() => null)
      : Promise.resolve(null),
    fetchBucketRows(ctx, {
      bucket,
      leg,
      filters,
      limit: limit + 1,
      offset,
      cursor,
      wantFilteredCount: !isCursorPage && filtered
    })
  ]);

  let counts = countsRaw;
  if (counts && Array.isArray(avLegRows) && avLegRows.length > 0) {
    const mergedLegs = {};
    for (const [k, v] of Object.entries(counts.legs || {})) {
      mergedLegs[k] = { ...v, active: 0, activePv: 0, activeAmt: 0 };
    }
    let totActive = 0;
    let totActivePv = 0;
    let totActiveAmt = 0;
    for (const r of avLegRows) {
      const lk = normLeg(r.leg) || 'OTHER';
      if (!mergedLegs[lk]) mergedLegs[lk] = { active: 0, inactive: 0, terminated: 0, total: 0, activePv: 0, activeAmt: 0 };
      const cnt = safeNumber(r.cnt, 0);
      const pv = round2(safeNumber(r.active_pv, 0));
      const amt = round2(safeNumber(r.active_amt, 0));
      mergedLegs[lk].active = cnt;
      mergedLegs[lk].activePv = pv;
      mergedLegs[lk].activeAmt = amt;
      totActive += cnt;
      totActivePv = round2(totActivePv + pv);
      totActiveAmt = round2(totActiveAmt + amt);
    }
    let totInactive = 0;
    let totTerminated = 0;
    for (const [lk, v] of Object.entries(mergedLegs)) {
      const oldLeg = counts.legs && counts.legs[lk];
      if (oldLeg && safeNumber(oldLeg.total, 0) > 0) {
        const diff = safeNumber(v.active, 0) - safeNumber(oldLeg.active, 0);
        if (diff !== 0) {
          v.inactive = Math.max(0, safeNumber(oldLeg.inactive, 0) - diff);
        }
      }
      v.total = safeNumber(v.active, 0) + safeNumber(v.inactive, 0) + safeNumber(v.terminated, 0);
      totInactive += safeNumber(v.inactive, 0);
      totTerminated += safeNumber(v.terminated, 0);
    }
    counts = {
      ...counts,
      legs: mergedLegs,
      totals: {
        ...counts.totals,
        active: totActive,
        inactive: totInactive,
        terminated: totTerminated,
        activePv: totActivePv,
        activeAmt: totActiveAmt,
        total: totActive + totInactive + totTerminated
      }
    };
  }

  const { rows: rawRows, filteredCount, filteredPv = null, filteredAmt = null, clubCounts = null, exactCount } = bucketRes;
  const hasMore = rawRows.length > limit;
  const rows = hasMore ? rawRows.slice(0, limit) : rawRows;

  const legSource = counts
    ? (leg && leg !== 'ALL' ? counts.legs[leg] || { active: 0, inactive: 0, terminated: 0, total: 0 } : counts.totals)
    : null;
  const bucketCount = legSource ? (legSource[bucket] || 0) : null;
  const totalCount = (filtered || exactCount) && filteredCount !== null ? filteredCount : bucketCount;

  const ids = rows.map((r) => Number(r.buyer_id));
  const pastKeys = monthKeys.slice(1);
  const [enrich, idMap] = await Promise.all([
    ids.length
      ? runReport(
          async (sq) => {
            const viewRows = await loadViewRowsForIds(sq, ctx, ids);
            const snapRows = await loadSnapshotsForIds(sq, ctx, ids, pastKeys);
            return { viewRows, snapRows };
          },
          { timeoutMs: 6000 }
        )
      : Promise.resolve({ viewRows: [], snapRows: [] }),
    ids.length ? safeTimeout(loadIdentities(ids).catch(() => new Map()), 3000, new Map()) : Promise.resolve(new Map())
  ]);

  const viewMap = new Map(enrich.viewRows.map((r) => [Number(r.buyer_id), r]));
  const snapMap = new Map();
  for (const s of enrich.snapRows) {
    const bid = Number(s.buyer_id);
    const ck = cleanMonthKey(s.month_key) || String(s.month_key);
    if (!snapMap.has(bid)) snapMap.set(bid, {});
    const slot = snapMap.get(bid);
    const prev = slot[ck] || { pv: 0, amt: 0 };
    slot[ck] = {
      pv: Math.max(prev.pv, round2(safeNumber(s.pv, 0))),
      amt: Math.max(prev.amt, round2(safeNumber(s.amt, 0)))
    };
  }

  const data = rows.map((r) => {
    const bid = Number(r.buyer_id);
    const identity = idMap.get(bid) || {};
    const view = viewMap.get(bid);
    const snaps = snapMap.get(bid) || {};
    const letter = resolveRowLeg(ctx, r);
    const isTerm = bucket === 'terminated';
    const selPv = round2(safeNumber(r.sel_pv, 0));
    const selAmt = round2(
      Math.max(view ? safeNumber(view.amt, 0) : 0, safeNumber(r.sel_amt, 0))
    );

    const monthlyPv = {};
    const monthlyPurchaseAmt = {};
    let totalPv = 0;
    dynamicMonths.forEach((m, idx) => {
      const snap = snaps[m.key];
      const pv = idx === 0 ? selPv : round2(safeNumber(snap?.pv, 0));
      const amt = idx === 0 ? selAmt : round2(safeNumber(snap?.amt, 0));
      monthlyPv[m.label] = pv;
      monthlyPurchaseAmt[m.label] = amt;
      totalPv = round2(totalPv + pv);
    });

    const nodeStatus = r.status === null || r.status === undefined ? 1 : Number(r.status);
    return {
      buyer_id: bid,
      parent_id: r.parent_id ? Number(r.parent_id) || null : null,
      depth: safeNumber(r.depth, 0),
      name: pickValidName(identity.name, r.node_name) || `Associate #${bid}`,
      mobile_no: pickMobile(identity) || null,
      district: identity.district || null,
      state: identity.state || null,
      display_wall: identity.highest_pin || (isTerm ? 'TERMINATED' : 'ASSOCIATE BUYER'),
      leg_letter: letter,
      leg_type: legLabelOf(letter),
      current_month_pv: selPv,
      self_pv: selPv,
      repurchase_amt: selAmt,
      monthly_pv: monthlyPv,
      monthly_purchase_amt: monthlyPurchaseAmt,
      total_pv: totalPv,
      bucket,
      status: isTerm ? 0 : nodeStatus,
      statusLabel: bucket === 'terminated' ? 'TERMINATED' : bucket === 'inactive' ? 'INACTIVE' : 'ACTIVE',
      kyc_status: r.node_kyc || identity.kyc_status || (isTerm ? 'Terminated' : null),
      custom_photo_url: identity.custom_photo_url || null,
      profile_photo_url: identity.profile_photo_url || null,
      photo_url: pickPhoto(identity)
    };
  });

  let nextCursor = null;
  if (hasMore && rows.length > 0) {
    const last = rows[rows.length - 1];
    nextCursor = encodeCursor(
      bucket === 'active'
        ? { v: 1, b: bucket, mk: ctx.mk, pv: String(last.sel_pv), id: Number(last.buyer_id) }
        : { v: 1, b: bucket, mk: ctx.mk, id: Number(last.buyer_id) }
    );
    rememberPageCursor(baseKey, page + 1, nextCursor);
  }

  return {
    success: true,
    fastSql: true,
    canonical: true,
    sharedTreeMode: ctx.kind,
    rootBuyerId: rootId,
    selectedMonthKey: ctx.mk,
    isViewingPastMonth: !ctx.isCurrent,
    bucket,
    leg: leg || 'ALL',
    months: monthLabels,
    monthKeys,
    page,
    limit,
    hasMore,
    nextCursor,
    count: totalCount,
    totalCount,
    filteredTotals: filteredPv !== null ? { pv: filteredPv, amt: filteredAmt, count: totalCount } : undefined,
    clubCounts: clubCounts || undefined,
    bucketCounts: legSource
      ? {
          active: legSource.active,
          inactive: legSource.inactive,
          terminated: legSource.terminated,
          total: legSource.total
        }
      : undefined,
    legCounts: counts ? counts.legs : undefined,
    countsConsistent: counts ? counts.invariantOk : true,
    data
  };
}

exports.getAssistantQuery = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.query.buyerId || req.query.rootBuyerId);
    if (!rootId) return undefined;

    const queryString = String(req.query.query || req.query.q || 'all').trim();
    const requestedMonthKey = resolveMonthKeyParam(req);
    const page = Math.max(1, Math.floor(safeNumber(req.query.page, 1)));
    const limit = Math.min(Math.max(Math.floor(safeNumber(req.query.limit, 50)), 1), 500);
    const monthCount = Math.min(Math.max(Math.floor(safeNumber(req.query.months, 3)), 1), 12);
    const parsed = parseQuery(queryString) || {};
    const filters = parseFilters(parsed, req.query || {});

    const legRaw = req.query.leg || parsed.leg || '';
    const leg = normLeg(legRaw);

    const wantsTerminated = /\bterminated\b/i.test(queryString);
    const wantsInactive = /\b(inactive|zero\s*pv|0\s*pv|pv\s*=\s*0)\b/i.test(queryString);
    const explicit = String(req.query.bucket || '').toLowerCase();
    let bucket = 'active';
    if (['active', 'inactive', 'terminated'].includes(explicit)) bucket = explicit;
    else if (wantsTerminated) bucket = 'terminated';
    else if (wantsInactive || parsed.targetPv === 0) bucket = 'inactive';

    const cursorIn = req.query.cursor ? String(req.query.cursor) : '';
    const force = isForceRefreshReq(req);

    const baseKey = [
      'aq4', rootId, requestedMonthKey || 'cur', bucket, leg || 'ALL', limit, monthCount,
      filters.minPv, filters.maxPv, filters.maxPvExcl, filters.targetPv, filters.sortDir, filters.pureConsumers ? 1 : 0
    ].join('|');
    const cacheKey = `${baseKey}|${cursorIn || `p${page}`}`;

    const payload = await coalesce(
      cacheKey,
      15 * 1000,
      () =>
        buildAssistantPayload({
          rootId, requestedMonthKey, bucket, leg, filters, limit, page, cursorIn, monthCount, force, baseKey
        }),
      { shared: false, force }
    );
    return sendSafe(res, 200, payload);
  } catch (error) {
    return handleError(res, error, 'getAssistantQuery');
  }
};

// ---------------------------------------------------------------------------
// GET /active-purchasers/:buyerId
// ---------------------------------------------------------------------------
async function getAvailableMonthKeysFast(rootId, currentKey, force) {
  const task = coalesce(
    `avk:v2:${rootId}`,
    5 * 60 * 1000,
    async () => {
      const historyRows = await safeTimeout(Promise.resolve(fetchTurnoverRows(rootId, 12)).catch(() => []), 2000, []);
      const keys = await safeTimeout(Promise.resolve(getAvailableMonthKeys(rootId, historyRows)).catch(() => []), 2000, []);
      if (!Array.isArray(keys) || keys.length === 0) throw new Error('NO_MONTH_KEYS');
      return keys;
    },
    { shared: true, force }
  );
  return safeTimeout(task, 1500, [currentKey]);
}

function fmtPurchaser({ node, view, idInfo, letter, isSelf }) {
  const bid = Number(node.buyer_id);
  const pv = round2(safeNumber(node.sel_pv, 0));
  const prevPv = round2(safeNumber(view ? view.prev_pv : 0, 0));
  const addedPv = round2(
    safeNumber(view ? view.last_added_pv : undefined, Math.max(0, pv - prevPv))
  );
  const pCount = Math.max(1, Math.floor(safeNumber(view ? view.purchase_count : 1, 1)));
  const isRepeat = pCount >= 2 || (prevPv > 0 && addedPv > 0);
  const isReact = Boolean(Number(view ? view.reactivated : 0));
  const amt = round2(Math.max(safeNumber(view ? view.amt : 0, 0), safeNumber(node.sel_amt, 0)));
  const lk = isSelf ? 'SELF' : letter || 'OTHER';
  return {
    buyer_id: bid,
    parent_id: node.parent_id ? Number(node.parent_id) || null : null,
    depth: safeNumber(node.depth, 0),
    name: pickValidName(idInfo.name, node.node_name) || `Associate #${bid}`,
    mobile_no: pickMobile(idInfo) || null,
    district: idInfo.district || null,
    state: idInfo.state || null,
    highest_pin: idInfo.highest_pin || null,
    display_wall: idInfo.highest_pin || 'ASSOCIATE BUYER',
    custom_photo_url: idInfo.custom_photo_url || null,
    profile_photo_url: idInfo.profile_photo_url || null,
    photo_url: pickPhoto(idInfo),
    leg_letter: lk,
    root_leg: lk,
    leg_type: isSelf ? 'Self' : legLabelOf(lk),
    self_pv: pv,
    current_pv: pv,
    previous_pv: prevPv,
    added_pv: addedPv,
    total_pv: pv,
    combined_pv: pv,
    repurchase_amt: amt,
    isNewPurchaser: !isRepeat,
    is_new_purchaser: !isRepeat,
    highlightNew: !isRepeat,
    isRepeatPurchase: isRepeat,
    is_repeat_purchase: isRepeat,
    purchaseCountInMonth: pCount,
    purchase_count_in_month: pCount,
    isReactivation: isReact,
    is_reactivation: isReact,
    first_purchase_at: view ? view.first_purchase_at || null : null,
    last_purchase_at: view ? view.last_purchase_at || null : null,
    status: 'ACTIVE'
  };
}

async function buildActivePurchasersPayload({ rootId, requestedMonthKey, legFilter, limit, force }) {
  const ctx = await buildCtx({ rootId, monthKey: requestedMonthKey, force });
  const [counts, availKeys] = await Promise.all([
    getBucketCounts(ctx),
    getAvailableMonthKeysFast(rootId, ctx.currentKey, force)
  ]);

  /* phase5-ap-pool-fix */
  /* phase5-selectreport-fix */
  // Keep full active set (up to 5000) so small ?limit= values never truncate totals/byLeg/new-vs-repeat counts.
  const rowCap = 5000;
  const scope = buildScope(ctx);
  const [activeRows, viewRows, selfNodeRows] = await Promise.all([
    ctx.useActiveView
      ? runReport(
          (sq) => qs(
            sq,
            `SELECT av.buyer_id AS buyer_id, av.parent_id AS parent_id, av.leg AS leg_type,
                    1 AS status, COALESCE(av.self_pv, 0) AS sel_pv, av.name AS node_name,
                    av.depth AS depth, COALESCE(av.amt, 0) AS sel_amt
               FROM rcm_active_view av
              WHERE av.owner_id = :o AND av.month_key = :mk AND av.buyer_id <> :o AND av.self_pv > 0
              ORDER BY av.self_pv DESC, av.buyer_id ASC
              LIMIT ${rowCap}`,
            { o: ctx.rootId, mk: ctx.mk }
          ),
          { timeoutMs: 6000 }
        )
      : runReport(
          (sq) => qs(
            sq,
            `${scope.prefix}
             SELECT ${nodeSelectCols(ctx, scope)}
               FROM ${scope.from}
              WHERE ${[...scope.where, `(${bucketPred('active', scope.pv)})`].join(' AND ')}
              ORDER BY ${scope.pv} DESC, n.buyer_id ASC
              LIMIT ${rowCap}`,
            scope.params
          ),
          { timeoutMs: 6000 }
        ),
    runReport(
      (sq) => qs(
        sq,
        `SELECT buyer_id, amt, amt_known, purchase_count, prev_pv, last_added_pv,
                first_purchase_at, last_purchase_at, reactivated, self_pv
           FROM rcm_active_view
          WHERE owner_id = :o AND month_key = :mk
          LIMIT ${rowCap}`,
        { o: ctx.rootId, mk: ctx.mk }
      ),
      { timeoutMs: 8000 }
    ),
    ctx.isCurrent
      ? runReport(
          (sq) => qs(
            sq,
            `SELECT n.buyer_id AS buyer_id, n.parent_id AS parent_id, n.self_pv AS sel_pv,
                    ${ctx.schema.nodeAmtExpr} AS sel_amt
               ${ctx.schema.nameCol ? `, n.${ctx.schema.nameCol} AS node_name` : ''}
               FROM rcm_downline_nodes n WHERE n.buyer_id = :rootId LIMIT 1`,
            { rootId: ctx.rootId }
          ),
          { timeoutMs: 3000 }
        )
      : Promise.resolve([])
  ]);
  const bundle = { activeRows, viewRows, selfNodeRows };

  const viewMap = new Map(bundle.viewRows.map((r) => [Number(r.buyer_id), r]));
  const rootNum = ctx.rootId;

  let selfNode = null;
  const selfView = viewMap.get(rootNum) || null;
  if (selfView && safeNumber(selfView.self_pv, 0) > 0) {
    selfNode = { buyer_id: rootNum, parent_id: null, sel_pv: selfView.self_pv, sel_amt: selfView.amt };
  } else if (ctx.isCurrent && bundle.selfNodeRows[0] && safeNumber(bundle.selfNodeRows[0].sel_pv, 0) > 0) {
    selfNode = { ...bundle.selfNodeRows[0], parent_id: null };
  }

  const downline = bundle.activeRows;
  const rawByLeg = {};
  for (const r of downline) {
    const lk = resolveRowLeg(ctx, r);
    if (!rawByLeg[lk]) rawByLeg[lk] = [];
    rawByLeg[lk].push(r);
  }

  const targetDownline = legFilter && legFilter !== 'ALL' && legFilter !== 'SELF' ? rawByLeg[legFilter] || [] : downline;
  const neededIds = new Set();
  if (selfNode) neededIds.add(rootNum);
  Object.keys(rawByLeg).forEach((lk) => rawByLeg[lk].slice(0, limit).forEach((r) => neededIds.add(Number(r.buyer_id))));
  targetDownline.slice(0, limit).forEach((r) => neededIds.add(Number(r.buyer_id)));
  ctx.treeScope.legs.forEach((h) => neededIds.add(Number(h.headId)));

  const idMap = neededIds.size
    ? await safeTimeout(loadIdentities([...neededIds]).catch(() => new Map()), 3500, new Map())
    : new Map();

  const fmt = (node, letter, isSelf = false) =>
    fmtPurchaser({
      node,
      view: viewMap.get(Number(node.buyer_id)),
      idInfo: idMap.get(Number(node.buyer_id)) || {},
      letter,
      isSelf
    });

  const selfPurchaser = selfNode ? fmt(selfNode, 'SELF', true) : null;

  const byLeg = {};
  Object.keys(rawByLeg).forEach((lk) => {
    byLeg[lk] = rawByLeg[lk].slice(0, limit).map((r) => fmt(r, lk));
  });

  const headByLeg = {};
  for (const h of ctx.treeScope.legs) {
    if (h.letter && !headByLeg[h.letter]) headByLeg[h.letter] = h;
  }

  const legKeys = Object.keys(counts.legs)
    .filter((lk) => lk !== 'OTHER' || counts.legs[lk].total > 0)
    .sort((a, b) => a.localeCompare(b));
  const rootLegs = legKeys.map((lk) => {
    const c = counts.legs[lk];
    const head = headByLeg[lk];
    const headId = head ? Number(head.headId) : null;
    const headIdentity = headId ? idMap.get(headId) || {} : {};
    return {
      leg: lk,
      leg_letter: lk,
      leg_type: `Leg ${lk}`,
      leg_label: `Leg ${lk}`,
      head_id: headId,
      head_name: headId ? pickValidName(headIdentity.name, head.headName) || `Associate #${headId}` : null,
      total_pv: c.activePv,
      total_members: c.total,
      active_purchasers: c.active,
      active_purchasers_count: c.active,
      inactive_members: c.inactive,
      terminated_members: c.terminated
    };
  });

  let responseData;
  if (legFilter === 'SELF') {
    responseData = selfPurchaser ? [selfPurchaser] : [];
  } else if (legFilter && legFilter !== 'ALL') {
    responseData = (byLeg[legFilter] || []).slice(0, limit);
  } else {
    const downlineFmt = downline.slice(0, limit).map((r) => fmt(r, resolveRowLeg(ctx, r)));
    responseData = (selfPurchaser ? [selfPurchaser, ...downlineFmt] : downlineFmt).slice(0, limit);
  }

  let newCount = 0;
  let repeatCount = 0;
  const countRepeat = (id, pv) => {
    const v = viewMap.get(id);
    const pCount = safeNumber(v ? v.purchase_count : 1, 1);
    const prevPv = safeNumber(v ? v.prev_pv : 0, 0);
    const added = safeNumber(v ? v.last_added_pv : 0, 0);
    if (pCount >= 2 || (prevPv > 0 && added > 0)) repeatCount += 1;
    else newCount += 1;
    return pv;
  };
  downline.forEach((r) => countRepeat(Number(r.buyer_id), r.sel_pv));
  if (selfNode) countRepeat(rootNum, selfNode.sel_pv);

  return {
    success: true,
    fastSql: true,
    canonical: true,
    sharedTreeMode: ctx.kind,
    selectedMonthKey: ctx.mk,
    isViewingPastMonth: !ctx.isCurrent,
    hasSnapshotData: downline.length > 0 || bundle.viewRows.length > 0,
    availableMonthKeys: availKeys,
    /* option-a-downline-only */ totalActivePurchasers: downline.length,
    downlineActivePurchasers: downline.length,
    totalInactiveMembers: counts.totals.inactive,
    totalTerminatedMembers: counts.totals.terminated,
    totalMembers: counts.totals.total,
    countsConsistent: counts.invariantOk,
    newPurchasersCount: newCount,
    repeatPurchasersCount: repeatCount,
    selfPurchased: Boolean(selfPurchaser),
    selfPurchaser,
    rootLegs,
    byLeg,
    data: responseData
  };
}

exports.getActivePurchasers = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const requestedMonthKey = resolveMonthKeyParam(req);
    const legFilter = normLeg(req.query.leg);
    const limit = Math.min(Math.max(safeNumber(req.query.limit, 250), 1), 5000);
    const force = isForceRefreshReq(req);

    const cacheKey = `ap:v3:${rootId}:${requestedMonthKey || 'cur'}:${legFilter || 'ALL'}:${limit}`;
    const payload = await coalesce(
      cacheKey,
      15 * 1000,
      () => buildActivePurchasersPayload({ rootId, requestedMonthKey, legFilter, limit, force }),
      { shared: false, force }
    );
    return sendSafe(res, 200, payload);
  } catch (error) {
    return handleError(res, error, 'getActivePurchasers');
  }
};

exports.assistantQuery = exports.getAssistantQuery;
exports.activePurchasers = exports.getActivePurchasers;

// ---------------------------------------------------------------------------
// GET /new-joinings/:buyerId   (tree-backed, gated, short single-flight cache)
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
    const limit = Math.min(Math.max(safeNumber(req.query.limit, 500), 1), 1000);
    const force = isForceRefreshReq(req);

    const payload = await coalesce(
      `nj:v2:${rootId}:${focusId}:${historyMonths}:${requestedMonthKey || 'live'}:${limit}`,
      20 * 1000,
      () =>
        runTreeJob(async () => {
          const tree = await loadTree(rootId);
          const overview = await buildSubtreeOverview({ tree, focusId, rootId, historyMonths, requestedMonthKey });
          const history = overview.joiningHistoryByMonth || [];
          const activeBucket = /^\d{6}$/.test(requestedMonthKey)
            ? history.find((h) => h.monthKey === requestedMonthKey) || history[0]
            : history[0];
          const data = (activeBucket?.joinings || []).slice(0, limit);
          return {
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
          };
        }),
      { shared: false, force }
    );
    return sendSafe(res, 200, payload);
  } catch (error) {
    return handleError(res, error, 'getNewJoinings');
  }
};

// ---------------------------------------------------------------------------
// GET /active-builders/:buyerId   (tree-backed, gated)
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
      const effectivePv = round2(st.pv > 0 ? st.pv : safeNumber(head.total_group_pv));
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
    const totalPv = round2(combinedLegPv + selfPv);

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

  const identityMap = await safeTimeout(loadIdentities([...neededIdentityIds]), 3500, new Map());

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
    const legPv = round2(rl.pv > 0 ? rl.pv : safeNumber(rl.head.total_group_pv));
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
    const limitPerLeg = Math.min(Math.max(safeNumber(req.query.limit, 250), 1), 5000);

    const forceRefresh = isForceRefreshReq(req);
    const cacheKey = `${rootId}|builders|${requestedMonthKey || 'live'}|${legFilter || 'all'}|${limitPerLeg}`;
    const payload = await cachedCompute(
      cacheKey,
      LIST_CACHE_TTL_MS,
      () =>
        runTreeJob(() =>
          computeActiveBuilders({ rootId, requestedMonthKey, legFilter, limitPerLeg, fresh: forceRefresh })
        ),
      { force: forceRefresh }
    );

    return sendSafe(res, 200, payload);
  } catch (error) {
    return handleError(res, error, 'getActiveBuilders');
  }
};

exports.getNewJoinings = getNewJoinings;
exports.newJoinings = getNewJoinings;
exports.getNewJoiningsList = getNewJoinings;

// ---------------------------------------------------------------------------
// ALERTS (read-only: no tree load, no backfill from GET)
// ---------------------------------------------------------------------------
exports.getGroupAlerts = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId || req.query.rootBuyerId);
    if (!rootId) return undefined;

    const type = String(req.query.type || 'ALL').trim().toUpperCase();
    const limit = Math.min(Math.max(safeNumber(req.query.limit, 120), 1), 500);
    const force = isForceRefreshReq(req);

    const result = await coalesce(
      `alerts:${rootId}:${type}:${limit}`,
      30 * 1000,
      async () => {
        const resData = await withDeadline(
          alertService.getAlertsForOwner(rootId, { type, limit }),
          10000,
          'ALERTS_TIMEOUT'
        );
        return {
          alerts: Array.isArray(resData?.alerts) ? resData.alerts : [],
          unreadCount: safeNumber(resData?.unreadCount, 0)
        };
      },
      { shared: false, force }
    );

    return sendSafe(res, 200, {
      success: true,
      buyerId: rootId,
      unreadCount: result.unreadCount,
      data: result.alerts
    });
  } catch (err) {
    return handleError(res, err, 'getGroupAlerts');
  }
};

exports.markGroupAlertsRead = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.body?.buyerId || req.query.buyerId);
    if (!rootId) return undefined;

    const alertIds = Array.isArray(req.body?.alertIds) ? req.body.alertIds : null;
    await alertService.markAlertsRead(rootId, alertIds);
    invalidateCoalesce(`alerts:${rootId}:`);
    return sendSafe(res, 200, { success: true });
  } catch (err) {
    if (isUnavailableError(err)) return respondUnavailable(res, err);
    return sendSafe(res, 200, { success: false, message: err.message });
  }
};

exports.clearGroupAlerts = async (req, res) => {
  try {
    setNoStore(res);
    const rootId = resolveRoot(req, res, req.params.buyerId || req.query.buyerId || req.body?.buyerId);
    if (!rootId) return undefined;

    await alertService.clearAlertsForOwner(rootId);
    invalidateCoalesce(`alerts:${rootId}:`);
    return sendSafe(res, 200, { success: true });
  } catch (err) {
    if (isUnavailableError(err)) return respondUnavailable(res, err);
    return sendSafe(res, 200, { success: false, message: err.message });
  }
};

exports.__internals = { buildScope, bucketPred, foldCounts, encodeCursor, decodeCursor, normLeg, legOfLft };