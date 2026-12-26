'use strict';
/* Root-Self Leg Isolation & 0-Diff Parity Patch (v5) */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const MARK = '/* rcm-patch-v5 */';
const DRY = process.argv.includes('--check');
const fileRel = path.join('services', 'rcmActiveView.js');
const absPath = path.join(process.cwd(), fileRel);
const raw = fs.readFileSync(absPath, 'utf8');

if (raw.includes(MARK)) {
  console.log('skip services/rcmActiveView.js (already patched)');
  process.exit(0);
}

const crlf = raw.includes('\r\n');
let s = raw.replace(/\r\n/g, '\n');
const errors = [];

const edits = [
  ['force leg=SELF for owner row on upsert update',
    /parent_id = COALESCE\(VALUES\(parent_id\), parent_id\),\n(\s*)leg = COALESCE\(VALUES\(leg\), leg\),/g,
    `parent_id = COALESCE(VALUES(parent_id), parent_id),\n$1leg = IF(buyer_id = owner_id, 'SELF', COALESCE(VALUES(leg), leg)),`],

  ['always bucket owner self-purchase under SELF in getSummary and require self_pv > 0',
    `    select(
      \`SELECT leg, COUNT(*) AS buyers, SUM(self_pv) AS pv, SUM(amt) AS amt, SUM(amt_known = 0) AS amt_unknown,
              SUM(reactivated = 1) AS reactivated_buyers, SUM(buyer_id = :owner) AS self_rows
         FROM rcm_active_view WHERE owner_id = :owner AND month_key = :monthKey GROUP BY leg\`,
      { owner, monthKey: mKey }
    )`,
    `    select(
      \`SELECT CASE WHEN buyer_id = :owner THEN 'SELF' ELSE leg END AS leg,
              COUNT(*) AS buyers, SUM(self_pv) AS pv, SUM(amt) AS amt, SUM(amt_known = 0) AS amt_unknown,
              SUM(reactivated = 1) AS reactivated_buyers, SUM(buyer_id = :owner) AS self_rows
         FROM rcm_active_view WHERE owner_id = :owner AND month_key = :monthKey AND self_pv > 0 GROUP BY 1\`,
      { owner, monthKey: mKey }
    )`]
];

for (const [label, find, replace] of edits) {
  const found = find instanceof RegExp ? (s.match(find) || []).length : s.split(find).length - 1;
  if (found !== 1) {
    errors.push(`${fileRel} [${label}]: expected 1 match, found ${found}`);
    continue;
  }
  s = find instanceof RegExp ? s.replace(find, replace) : s.split(find).join(replace);
}

if (errors.length) {
  console.error('NOT APPLIED:\n - ' + errors.join('\n - '));
  process.exit(1);
}

s = `${MARK}\n${s}`;
const outText = crlf ? s.replace(/\n/g, '\r\n') : s;

const tmp = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rcm-v5-')), 'rcmActiveView.js');
fs.writeFileSync(tmp, outText);
execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });

if (DRY) {
  console.log('CHECK OK. Will update: services/rcmActiveView.js');
  process.exit(0);
}

const backup = path.join(process.cwd(), '_rcm_backup', 'v5_' + Date.now());
fs.mkdirSync(backup, { recursive: true });
fs.writeFileSync(path.join(backup, 'rcmActiveView.js'), raw);
fs.writeFileSync(absPath, outText);
console.log('updated services/rcmActiveView.js | Backup: ' + backup);
