/**
 * @file src/scripts/runMonthEndSnapshot.js
 * @description Manual / CLI Month-End Closing Snapshot Runner
 * Usage:
 *   node src/scripts/runMonthEndSnapshot.js 202611
 *   node src/scripts/runMonthEndSnapshot.js 202611 --with-refresh
 */

const path = require('path');
const fs = require('fs');

const envCandidates = [
    path.resolve(__dirname, '../.env'),
    path.resolve(__dirname, '../../.env'),
];
for (const envPath of envCandidates) {
    if (fs.existsSync(envPath)) {
        require('dotenv').config({ path: envPath });
        break;
    }
}

const { connectDB, closeDB } = require('../models');
const { runMonthEndClosingJob } = require('../services/closingCronService');

(async () => {
    const args = process.argv.slice(2);
    const argMonth = args.find((a) => !a.startsWith('--')) || null;
    // Fast snapshot by default so 11:59 PM closing never stalls on live API calls
    const skipRefresh = !args.includes('--with-refresh');

    try {
        console.log(`\n🚀 [SNAPSHOT CLI] Connecting to TiDB Cloud...`);
        await connectDB();

        const result = await runMonthEndClosingJob({
            monthKeyOverride: argMonth,
            skipLiveRefresh: skipRefresh,
            reason: 'manual-cli-execution',
        });

        console.log(`\n✅ [SNAPSHOT CLI SUCCESS]:`, JSON.stringify(result, null, 2));
        await closeDB();
        process.exit(0);
    } catch (err) {
        console.error(`\n❌ [SNAPSHOT CLI ERROR]:`, err.message);
        await closeDB().catch(() => {});
        process.exit(1);
    }
})();