'use strict';
/* Reports <-> Frontend Single-Source Zero-Drift Parity Patch (v4)
 *   node rcm-patch-v4.js --check
 *   node rcm-patch-v4.js */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const MARK = '/* rcm-patch-v4 */';
const DRY = process.argv.includes('--check');
const BE_ROOT = process.cwd();
const FE_ROOT = path.resolve(BE_ROOT, '..', 'RCM-AI-frontend');

const errors = [];
const out = {};
const original = {};

function patchFile(absPath, labelPath, edits, isBackendJs = true) {
  if (!fs.existsSync(absPath)) {
    errors.push(`${labelPath}: file not found (${absPath})`);
    return;
  }
  const raw = fs.readFileSync(absPath, 'utf8');
  original[labelPath] = { absPath, raw, isBackendJs };
  if (raw.includes(MARK)) {
    console.log(`skip ${labelPath} (already patched)`);
    return;
  }
  const crlf = raw.includes('\r\n');
  let s = raw.replace(/\r\n/g, '\n');

  for (const [label, find, replace, count = 1] of edits) {
    const f = typeof find === 'string' ? find.replace(/\r\n/g, '\n') : find;
    const r = typeof replace === 'string' ? replace.replace(/\r\n/g, '\n') : replace;
    const found = f instanceof RegExp ? (s.match(f) || []).length : s.split(f).length - 1;
    if (count === null ? found < 1 : found !== count) {
      errors.push(`${labelPath} [${label}]: expected ${count ?? '>=1'} match, found ${found}`);
      continue;
    }
    s = f instanceof RegExp ? s.replace(f, r) : s.split(f).join(r);
  }

  s = s.replace(/^(\s*'use strict';)/, `$1\n${MARK}`);
  if (!s.includes(MARK)) s = `${MARK}\n${s}`;
  out[labelPath] = { absPath, text: crlf ? s.replace(/\n/g, '\r\n') : s, isBackendJs };
}

/* ───────────── 1. Backend: controllers/lifelineReportsController.js ───────────── */
patchFile(path.join(BE_ROOT, 'controllers', 'lifelineReportsController.js'), 'backend/controllers/lifelineReportsController.js', [
  ['shorten current-month bucket count cache from 15s to 3s',
    `function getBucketCounts(ctx) {
  const key = \`cnt:v3:\${ctx.rootId}:\${ctx.mk}:\${ctx.kind}\`;
  return coalesce(
    key,
    ctx.isCurrent ? 15 * 1000 : 10 * 60 * 1000,`,
    `function getBucketCounts(ctx) {
  const key = \`cnt:v3:\${ctx.rootId}:\${ctx.mk}:\${ctx.kind}\`;
  return coalesce(
    key,
    ctx.isCurrent ? 3 * 1000 : 10 * 60 * 1000,`],

  ['preserve active+inactive+terminated===total invariant when merging live rcm_active_view',
    `    for (const r of avLegRows) {
      const lk = normLeg(r.leg) || 'OTHER';
      if (!mergedLegs[lk]) mergedLegs[lk] = { active: 0, inactive: 0, terminated: 0, total: 0, activePv: 0, activeAmt: 0 };
      const cnt = safeNumber(r.cnt, 0);
      const pv = round2(safeNumber(r.active_pv, 0));
      const amt = round2(safeNumber(r.active_amt, 0));
      mergedLegs[lk].active = cnt;
      mergedLegs[lk].activePv = pv;
      mergedLegs[lk].activeAmt = amt;
      mergedLegs[lk].total = cnt + mergedLegs[lk].inactive + mergedLegs[lk].terminated;
      totActive += cnt;
      totActivePv = round2(totActivePv + pv);
      totActiveAmt = round2(totActiveAmt + amt);
    }
    counts = {
      ...counts,
      legs: mergedLegs,
      totals: {
        ...counts.totals,
        active: totActive,
        activePv: totActivePv,
        activeAmt: totActiveAmt,
        total: totActive + counts.totals.inactive + counts.totals.terminated
      }
    };`,
    `    for (const r of avLegRows) {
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
    };`]
], true);

/* ───────────── 2. Frontend: ReportsTab.jsx ───────────── */
patchFile(path.join(FE_ROOT, 'src', 'components', 'Lifelines', 'ReportsTab.jsx'), 'frontend/Lifelines/ReportsTab.jsx', [
  ['shorten tab-switch silent skip window from 15s to 4s',
    `    const fresh = fromMemory && hit && Date.now() - Number(cached.at || 0) < 15000;`,
    `    const fresh = fromMemory && hit && Date.now() - Number(cached.at || 0) < 4000;`],

  ['use canonical activeLegOption.count as single source of truth when unfiltered',
    `  const serverTotalCount =
    totalServerCount > 0 ? totalServerCount : activeLegOption?.count || 0;`,
    `  const serverTotalCount =
    !hasSearch && !serverQuery && activeLegOption
      ? activeLegOption.count
      : totalServerCount > 0
        ? totalServerCount
        : activeLegOption?.count || 0;`]
], false);

if (errors.length) {
  console.error('\nNOT APPLIED. Nothing was changed:\n - ' + errors.join('\n - '));
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-v4-'));
for (const [labelPath, item] of Object.entries(out)) {
  if (!item.isBackendJs) continue;
  const t = path.join(tmp, path.basename(item.absPath));
  fs.writeFileSync(t, item.text);
  try {
    execFileSync(process.execPath, ['--check', t], { stdio: 'pipe' });
  } catch (e) {
    console.error(`NOT APPLIED. Syntax error in ${labelPath}:\n${e.stderr}`);
    process.exit(1);
  }
}

if (DRY) {
  console.log('CHECK OK. Will update:\n - ' + (Object.keys(out).join('\n - ') || 'nothing'));
  process.exit(0);
}

const backup = path.join(BE_ROOT, '_rcm_backup', 'v4_' + Date.now());
fs.mkdirSync(backup, { recursive: true });
for (const [labelPath, item] of Object.entries(out)) {
  const safeName = labelPath.replace(/[\\/]/g, '__');
  fs.writeFileSync(path.join(backup, safeName), original[labelPath].raw);
  fs.writeFileSync(item.absPath, item.text);
  console.log('updated ' + labelPath);
}
console.log('Done. Backup: ' + backup);
