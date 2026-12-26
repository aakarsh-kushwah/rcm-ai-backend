'use strict';
/* Run from the backend root:  node rcm-patch.js --check   (test only)
 *                             node rcm-patch.js           (apply)
 * All edits are matched first; if any one fails, NOTHING is written. */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const MARK = '/* rcm-patch-v1 */';
const DRY = process.argv.includes('--check');
const dir = path.join(process.cwd(), 'services');
const FULL = {"portalGovernor.js": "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", "pvWatcherService.js": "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"};
const errors = [];
const out = {};
const original = {};

function load(name) {
  const file = path.join(dir, name);
  if (!fs.existsSync(file)) { errors.push(`${name}: file not found (run from backend root)`); return null; }
  original[name] = fs.readFileSync(file, 'utf8');
  return original[name];
}

function patch(name, edits) {
  const raw = load(name);
  if (raw === null) return;
  if (raw.includes(MARK)) { console.log(`skip ${name} (already patched)`); return; }
  const crlf = raw.includes('\r\n');
  let s = raw.replace(/\r\n/g, '\n');
  for (const [label, find, replace, count = 1] of edits) {
    const re = find instanceof RegExp ? find : null;
    const found = re ? (s.match(re) || []).length : s.split(find).length - 1;
    if (count === null ? found < 1 : found !== count) { errors.push(`${name} [${label}]: expected ${count ?? "at least 1"} match, found ${found}`); continue; }
    s = re ? s.replace(re, replace) : s.split(find).join(replace);
  }
  s = s.replace(/^(\s*'use strict';)/, `$1\n${MARK}`);
  if (!s.includes(MARK)) s = `${MARK}\n${s}`;
  out[name] = crlf ? s.replace(/\n/g, '\r\n') : s;
}

// Whole-file replacements
for (const [name, b64] of Object.entries(FULL)) {
  const raw = load(name);
  if (raw === null) continue;
  const next = zlib.gunzipSync(Buffer.from(b64, 'base64')).toString('utf8');
  if (raw.replace(/\r\n/g, '\n') === next) console.log(`skip ${name} (already updated)`);
  else out[name] = next;
}

const HELPER = `const portalGovernor = require('./portalGovernor');
const isPortalStop = (m) => m === 'PORTAL_PAUSED' || m === 'PORTAL_BLOCKED';
`;

patch('rcmGroupScraper.js', [
  // must run before HELPER is inserted
  ['portal-stop checks', /\b(err|e)\.message === 'PORTAL_PAUSED'/g, 'isPortalStop($1.message)', null],
  ['require', "const axios = require('axios');\n", "const axios = require('axios');\n" + HELPER],
  ['safeGet signature', 'async function safeGet(session, url) {', 'async function safeGet(session, url, opts = {}) {'],
  ['safeGet request',
    `    if (session?.client) {
      res = await session.client.get(url, { headers, timeout: 15000, validateStatus: () => true });
    } else {
      res = await axios.get(url, { headers, timeout: 15000, validateStatus: () => true });
    }
    notePortalStatus(res.status, session);
    return res;`,
    `    const config = { headers, timeout: 15000, validateStatus: () => true, signal: opts.signal };
    const client = session?.client || axios;
    res = await portalGovernor.executePortalCall(
      () => client.get(url, config),
      { ...portalGovernor.getContext(), signal: opts.signal }
    );
    if (res.status === 200 && typeof res.data === 'string' && /^\\s*<(!doctype|html)/i.test(res.data)) {
      notePortalStatus(503, session);
      return { status: 503, data: null, error: 'HTML_MAINTENANCE_PAGE' };
    }
    notePortalStatus(res.status, session);
    return res;`],
  ['getWithRetry signature', 'async function getWithRetry(session, url, label, tries = FETCH_TRIES) {',
    'async function getWithRetry(session, url, label, tries = FETCH_TRIES, opts = {}) {'],
  ['getWithRetry call', '    const res = await safeGet(session, url);\n    lastStatus = res.status;',
    "    if (opts.signal?.aborted) throw new Error('ABORTED');\n    const res = await safeGet(session, url, opts);\n    lastStatus = res.status;"],
  ['401 vs 403', "    if (res.status === 401 || res.status === 403) throw new Error('SESSION_EXPIRED');",
    "    if (res.status === 401) throw Object.assign(new Error('SESSION_EXPIRED'), { status: 401 });\n    if (res.status === 403) throw Object.assign(new Error('PORTAL_BLOCKED'), { status: 403 });"],
  ['fetchPvOnlyFull signature', 'async function fetchPvOnlyFull(session, distNo, month, year) {',
    'async function fetchPvOnlyFull(session, distNo, month, year, opts = {}) {'],
  ['fetchPvOnlyFull request', 'const res = await getWithRetry(session, url, `pvOnly ${distNo}`, 2);',
    'const res = await getWithRetry(session, url, `pvOnly ${distNo}`, 2, opts);'],
  ['fetchPvOnlyFull catch', "    if (err.message === 'SESSION_EXPIRED') throw err;\n    return { ok: false, error: err.message };",
    "    if (err.message === 'SESSION_EXPIRED') throw err;\n    return { ok: false, status: err.status || 0, error: err.message };"],
  ['fetchDistributorInfo catch', "    if (e.message === 'SESSION_EXPIRED') throw e;\n    return { ok: false, error: e.message };",
    "    if (e.message === 'SESSION_EXPIRED' || isPortalStop(e.message)) throw e;\n    return { ok: false, error: e.message };"],
  // Never overwrite root PV with zeros when the portal did not answer
  ['overview zero guard', '  const downlineList = extractDownlineList(downlineRes);\n\n  const parsedLegs',
    "  if (downlineRes.status !== 200) {\n    throw new Error(downlineRes.status === 401 ? 'SESSION_EXPIRED' : 'PORTAL_PAUSED');\n  }\n  const downlineList = extractDownlineList(downlineRes);\n\n  const parsedLegs"],
  ['skeleton node lock', '    const kids = await fetchPvChildren(session, item.id, m, y);\n    const kidsSum',
    "    portalGovernor.claimNode(item.id, 'crawl');\n    const kids = await fetchPvChildren(session, item.id, m, y)\n      .finally(() => portalGovernor.releaseNode(item.id, 'crawl'));\n    const kidsSum"],
  ['structure node lock', '      const children = await fetchDownline(session, key);\n',
    "      portalGovernor.claimNode(key, 'crawl');\n      const children = await fetchDownline(session, key)\n        .finally(() => portalGovernor.releaseNode(key, 'crawl'));\n"],
]);

patch('gapHunterService.js', [
  ['excluded owners', 'const SUPER_ROOT_ID = 8917422;',
    `const portalGovernor = require('./portalGovernor');
const SUPER_ROOT_ID = String(process.env.GAP_HUNTER_EXCLUDED_OWNERS || '8917422')
  .split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0);
if (!SUPER_ROOT_ID.length) SUPER_ROOT_ID.push(0);`],
  ['excluded SQL', /<> :superRoot/g, 'NOT IN (:superRoot)', null],
  ['night var', 'let nightTickSkip = 0;\n', ''],
  ['night block', /  const minsOfDay = ist\.hour \* 60 \+ ist\.minute;\n  \/\/ Night quiet window[\s\S]*?\n  }\n\n  running = true;/g,
    '  running = true;'],
  ['tick wrapper', 'async function runGapHunterTick() {',
    `async function runGapHunterTick() {
  const ctx = { engine: 'gap-hunter', priority: 'background' };
  if (!portalGovernor.canRunBackground(ctx).allowed) return;
  return portalGovernor.runWithContext(ctx, runGapHunterBody);
}

async function runGapHunterBody() {`],
  ['403 pv', /if \(pvSnap && \(pvSnap\.sessionExpired \|\| pvSnap\.status === 401 \|\| pvSnap\.status === 403\)\) {/g,
    "if (pvSnap?.status === 403) throw new Error('PORTAL_BLOCKED');\n  if (pvSnap && (pvSnap.sessionExpired || pvSnap.status === 401)) {"],
  ['403 recheck', /if \(check && \(check\.sessionExpired \|\| check\.status === 401 \|\| check\.status === 403\)\) {/g,
    "if (check?.status === 403) throw new Error('PORTAL_BLOCKED');\n  if (check && (check.sessionExpired || check.status === 401)) {"],
  ['403 zero check', /if \(zCheck && \(zCheck\.sessionExpired \|\| zCheck\.status === 401 \|\| zCheck\.status === 403\)\) {/g,
    "if (zCheck?.status === 403) throw new Error('PORTAL_BLOCKED');\n        if (zCheck && (zCheck.sessionExpired || zCheck.status === 401)) {"],
  ['paused handlers', /err\.message === 'PORTAL_PAUSED'/g,
    "(err.message === 'PORTAL_PAUSED' || err.message === 'PORTAL_BLOCKED')", 2],
  ['lock start', '      const owners = await getCandidateOwnerIds(seq, f.buyerId, activeOwnerSizes, deadSessions);\n      let done = false;',
    "      if (!portalGovernor.claimNode(f.buyerId, 'gap-hunter')) continue;\n      try {\n      const owners = await getCandidateOwnerIds(seq, f.buyerId, activeOwnerSizes, deadSessions);\n      let done = false;"],
  ['lock end', '      if (!done) markCooldown(frontierCooldown, f.buyerId, false);\n',
    "      if (!done) markCooldown(frontierCooldown, f.buyerId, false);\n      } finally {\n        portalGovernor.releaseNode(f.buyerId, 'gap-hunter');\n      }\n"],
  // Starvation fix: fold cancelling child gaps into the parent, then 3 real gaps : 1 repair
  ['parent id', '      frontiers.push({\n        buyerId: Number(r.buyer_id),',
    '      frontiers.push({\n        parentId: Number(r.parent_id) || 0,\n        buyerId: Number(r.buyer_id),'],
  ['gap order', '  frontiers.sort((a, b) => Math.abs(b.gapPv) - Math.abs(a.gapPv));\n', '  orderFrontiers(frontiers);\n'],
  ['order helper', 'async function scanFrontiersAndLegs(seq, mKey) {',
    `function orderFrontiers(list) {
  const byId = new Map(list.map((f) => [f.buyerId, f]));
  const net = new Map(list.map((f) => [f.buyerId, f.gapPv]));
  const folded = new Set();
  for (const f of list) {
    const p = f.gapPv < 0 ? byId.get(f.parentId) : null;
    if (p && p.gapPv > 0) {
      net.set(p.buyerId, net.get(p.buyerId) + f.gapPv);
      folded.add(f.buyerId); // drilling the parent refreshes this child
    }
  }
  const left = list.filter((f) => !folded.has(f.buyerId));
  const real = left.filter((f) => net.get(f.buyerId) > GAP_THRESHOLD)
    .sort((a, b) => net.get(b.buyerId) - net.get(a.buyerId));
  const repair = left.filter((f) => net.get(f.buyerId) <= GAP_THRESHOLD)
    .sort((a, b) => Math.abs(b.gapPv) - Math.abs(a.gapPv));
  list.length = 0;
  for (let i = 0, j = 0; i < real.length || j < repair.length;) {
    for (let k = 0; k < 3 && i < real.length; k += 1) list.push(real[i++]);
    if (j < repair.length) list.push(repair[j++]);
  }
}

async function scanFrontiersAndLegs(seq, mKey) {`],
]);


if (errors.length) {
  console.error('\nNOT APPLIED. Nothing was changed:\n - ' + errors.join('\n - '));
  process.exit(1);
}

// Syntax check in a temp folder before touching the real files
const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'rcm-'));
for (const [name, text] of Object.entries(out)) {
  const t = path.join(tmp, name);
  fs.writeFileSync(t, text);
  try { execFileSync(process.execPath, ['--check', t], { stdio: 'pipe' }); }
  catch (e) { console.error(`NOT APPLIED. Syntax error in ${name}:\n${e.stderr}`); process.exit(1); }
}

if (DRY) { console.log('CHECK OK. Will update: ' + (Object.keys(out).join(', ') || 'nothing')); process.exit(0); }

const backup = path.join(process.cwd(), '_rcm_backup', String(Date.now()));
fs.mkdirSync(backup, { recursive: true });
for (const [name, text] of Object.entries(out)) {
  fs.writeFileSync(path.join(backup, name), original[name]);
  fs.writeFileSync(path.join(dir, name), text);
  console.log('updated services/' + name);
}
console.log('Done. Backup: ' + backup);
