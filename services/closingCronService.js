/**
 * @file src/services/closingCronService.js
 * @description Automated Month-End Closing Snapshot Service (Asia/Kolkata IST)
 *              Zero-RAM TiDB bulk snapshot + Root Turnover History lock
 */

const { sequelize, withDbRetry, ensureLifelineSchema } = require('../models');
const { logger } = require('../utils/logger');

let cronStarted = false;
let fallbackInterval = null;
let nodeCronTasks = [];
let isJobRunning = false;
const executedRunKeys = new Set();

/**
 * Get current date/time parts in Asia/Kolkata (IST)
 */
const getIstParts = (date = new Date()) => {
    const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
    });

    const parts = {};
    for (const part of formatter.formatToParts(date)) {
        if (part.type !== 'literal') {
            parts[part.type] = part.value;
        }
    }

    const year = Number(parts.year);
    const month = Number(parts.month);
    const day = Number(parts.day);
    const hour = Number(parts.hour === '24' ? '0' : parts.hour);
    const minute = Number(parts.minute);

    // Check if tomorrow in IST is day 1 (handles 28, 29, 30, 31 day months cleanly)
    const tomorrow = new Date(date.getTime() + 24 * 60 * 60 * 1000);
    const tomorrowParts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
    }).formatToParts(tomorrow);
    const tomorrowDay = Number(tomorrowParts.find((p) => p.type === 'day')?.value || 0);
    const isLastDayOfMonth = tomorrowDay === 1;

    // Previous month calculation
    const prevYear = month === 1 ? year - 1 : year;
    const prevMonth = month === 1 ? 12 : month - 1;

    return {
        year,
        month,
        day,
        hour,
        minute,
        isLastDayOfMonth,
        ymCompact: `${year}${String(month).padStart(2, '0')}`,
        ymDashed: `${year}-${String(month).padStart(2, '0')}`,
        prevYmCompact: `${prevYear}${String(prevMonth).padStart(2, '0')}`,
        prevYmDashed: `${prevYear}-${String(prevMonth).padStart(2, '0')}`,
        dateStamp: `${parts.year}-${parts.month}-${parts.day}`,
    };
};

/**
 * Detect whether existing TiDB snapshot rows use 'YYYY-MM' or 'YYYYMM'
 */
const detectMonthKeyFormat = async () => {
    try {
        const [rows] = await withDbRetry(() =>
            sequelize.query(`
                SELECT month_key FROM rcm_member_monthly_snapshots
                WHERE month_key IS NOT NULL AND month_key != ''
                LIMIT 1
            `)
        );
        if (rows && rows.length > 0 && String(rows[0].month_key).includes('-')) {
            return 'DASHED';
        }

        const [histRows] = await withDbRetry(() =>
            sequelize.query(`
                SELECT year_month FROM rcm_monthly_turnover_history
                WHERE year_month IS NOT NULL AND year_month != ''
                LIMIT 1
            `)
        );
        if (histRows && histRows.length > 0 && String(histRows[0].year_month).includes('-')) {
            return 'DASHED';
        }
    } catch (_) {
        // Fallback to compact YYYYMM
    }
    return 'COMPACT';
};

const normalizeTargetMonth = async (overrideMonthKey) => {
    const ist = getIstParts();
    const formatStyle = await detectMonthKeyFormat();

    if (overrideMonthKey) {
        const clean = String(overrideMonthKey).trim();
        const digits = clean.replace(/[^0-9]/g, '');
        if (digits.length === 6) {
            const dashed = `${digits.slice(0, 4)}-${digits.slice(4, 6)}`;
            return {
                monthKey: formatStyle === 'DASHED' ? dashed : digits,
                ymCompact: digits,
                ymDashed: dashed,
            };
        }
        return {
            monthKey: clean,
            ymCompact: digits || ist.ymCompact,
            ymDashed: clean,
        };
    }

    return {
        monthKey: formatStyle === 'DASHED' ? ist.ymDashed : ist.ymCompact,
        ymCompact: ist.ymCompact,
        ymDashed: ist.ymDashed,
    };
};

/**
 * Optional lightweight delta refresh for READY leaders before locking snapshot
 */
const refreshReadyRootsBeforeClosing = async () => {
    try {
        const scraper = require('./rcmGroupScraper');
        const refreshFn =
            scraper.syncDeltaForReadyRoots ||
            scraper.refreshAllReadyTrees ||
            scraper.runLightweightDeltaSync;

        if (typeof refreshFn === 'function') {
            logger.info('[CLOSING-CRON] Running pre-closing live PV/joining delta refresh...');
            await refreshFn();
        }
    } catch (err) {
        logger.warn({ err: err.message }, '[CLOSING-CRON] Pre-closing live refresh skipped/partial');
    }
};

/**
 * Core Zero-RAM Set-Based Month-End Snapshot Job
 */
const runMonthEndClosingJob = async ({ monthKeyOverride = null, skipLiveRefresh = false, reason = 'scheduled' } = {}) => {
    if (isJobRunning) {
        logger.warn('[CLOSING-CRON] Snapshot job already in progress, skipping duplicate trigger.');
        return { success: false, message: 'Snapshot job already running' };
    }

    isJobRunning = true;
    const startedAt = Date.now();

    try {
        await ensureLifelineSchema();
        const { monthKey, ymCompact, ymDashed } = await normalizeTargetMonth(monthKeyOverride);

        logger.info({ monthKey, reason }, '🔒 [CLOSING-CRON] Starting Month-End Closing Snapshot...');

        if (!skipLiveRefresh) {
            await refreshReadyRootsBeforeClosing();
        }

        // 1. Copy EVERY member from rcm_downline_nodes (+ rcm_identities) into rcm_member_monthly_snapshots
        await withDbRetry(
            () =>
                sequelize.query(
                    `
                    INSERT INTO rcm_member_monthly_snapshots (
                        buyer_id,
                        month_key,
                        parent_id,
                        upline_id,
                        name,
                        level,
                        self_pv,
                        pv,
                        total_group_pv,
                        purchase_amt,
                        self_repurchase_amt,
                        repurchase_amt,
                        leg_type,
                        kyc_status,
                        curr_pin,
                        highest_pin,
                        status,
                        is_new_joining,
                        snapshotted_at
                    )
                    SELECT
                        n.buyer_id,
                        :monthKey AS month_key,
                        n.parent_id,
                        n.upline_id,
                        COALESCE(NULLIF(i.name, ''), n.name) AS name,
                        COALESCE(n.level, 1) AS level,
                        COALESCE(n.self_pv, 0.00) AS self_pv,
                        COALESCE(n.current_pv, 0.00) AS pv,
                        COALESCE(NULLIF(n.total_group_pv, 0), n.current_pv, 0.00) AS total_group_pv,
                        COALESCE(n.purchase_amt, 0.00) AS purchase_amt,
                        COALESCE(NULLIF(n.self_repurchase_amt, 0), n.purchase_amt, 0.00) AS self_repurchase_amt,
                        COALESCE(n.repurchase_amt, 0.00) AS repurchase_amt,
                        COALESCE(NULLIF(n.leg_type, ''), 'A') AS leg_type,
                        COALESCE(NULLIF(i.kyc_status, ''), n.kyc_status, 'KYC OK') AS kyc_status,
                        i.curr_pin,
                        i.highest_pin,
                        CASE WHEN n.status = 1 THEN 1 ELSE 0 END AS status,
                        CASE
                            WHEN n.is_baseline = 0
                              OR DATE_FORMAT(i.join_date, '%Y%m') = :ymCompact
                              OR DATE_FORMAT(i.join_date, '%Y-%m') = :ymDashed
                            THEN 1
                            ELSE 0
                        END AS is_new_joining,
                        NOW() AS snapshotted_at
                    FROM rcm_downline_nodes n
                    LEFT JOIN rcm_identities i ON i.buyer_id = n.buyer_id
                    ON DUPLICATE KEY UPDATE
                        parent_id = VALUES(parent_id),
                        upline_id = VALUES(upline_id),
                        name = VALUES(name),
                        level = VALUES(level),
                        self_pv = VALUES(self_pv),
                        pv = VALUES(pv),
                        total_group_pv = VALUES(total_group_pv),
                        purchase_amt = VALUES(purchase_amt),
                        self_repurchase_amt = VALUES(self_repurchase_amt),
                        repurchase_amt = VALUES(repurchase_amt),
                        leg_type = VALUES(leg_type),
                        kyc_status = VALUES(kyc_status),
                        curr_pin = VALUES(curr_pin),
                        highest_pin = VALUES(highest_pin),
                        status = VALUES(status),
                        is_new_joining = VALUES(is_new_joining),
                        snapshotted_at = NOW()
                    `,
                    {
                        replacements: { monthKey, ymCompact, ymDashed },
                    }
                ),
            3,
            500
        );

        // 2. Count exact locked rows for this month_key
        const [countRows] = await withDbRetry(() =>
            sequelize.query(
                `SELECT COUNT(*) AS total_snapshotted FROM rcm_member_monthly_snapshots WHERE month_key = :monthKey`,
                { replacements: { monthKey } }
            )
        );
        const totalSnapshotted = Number(countRows?.[0]?.total_snapshotted || 0);

        // 3. Upsert Root-Level Monthly Turnover History for all READY leaders & top root IDs
        const [rootRows] = await withDbRetry(() =>
            sequelize.query(`
                SELECT DISTINCT buyer_id FROM (
                    SELECT buyer_id FROM lifeline_build_requests WHERE status = 'READY'
                    UNION
                    SELECT DISTINCT root_buyer_id AS buyer_id FROM rcm_downline_nodes WHERE root_buyer_id IS NOT NULL
                    UNION
                    SELECT buyer_id FROM rcm_downline_nodes WHERE parent_id IS NULL OR level <= 1
                ) roots
                WHERE buyer_id IS NOT NULL AND buyer_id > 0
            `)
        );

        let rootsUpdated = 0;
        for (const r of rootRows || []) {
            const rootId = Number(r.buyer_id);
            if (!rootId) continue;

            const [rootNodeRows] = await withDbRetry(() =>
                sequelize.query(
                    `
                    SELECT
                        buyer_id,
                        lft,
                        rgt,
                        COALESCE(self_pv, 0) AS self_pv,
                        COALESCE(NULLIF(total_group_pv, 0), current_pv, 0) AS total_group_pv,
                        COALESCE(NULLIF(self_repurchase_amt, 0), purchase_amt, 0) AS self_repurchase_amt,
                        COALESCE(repurchase_amt, 0) AS total_repurchase_amt
                    FROM rcm_downline_nodes
                    WHERE buyer_id = :rootId
                    LIMIT 1
                    `,
                    { replacements: { rootId } }
                )
            );

            const rootNode = rootNodeRows?.[0];
            if (!rootNode) continue;

            // Direct children (Leg A / Leg B heads)
            const [legRows] = await withDbRetry(() =>
                sequelize.query(
                    `
                    SELECT
                        COALESCE(NULLIF(leg_type, ''), 'A') AS leg_type,
                        SUM(COALESCE(NULLIF(total_group_pv, 0), current_pv, 0)) AS leg_pv
                    FROM rcm_downline_nodes
                    WHERE parent_id = :rootId
                    GROUP BY COALESCE(NULLIF(leg_type, ''), 'A')
                    `,
                    { replacements: { rootId } }
                )
            );

            let legAPv = 0;
            let legBPv = 0;
            for (const lr of legRows || []) {
                const lt = String(lr.leg_type || '').toUpperCase();
                if (lt === 'B' || lt === '2' || lt === 'RIGHT') {
                    legBPv += Number(lr.leg_pv || 0);
                } else {
                    legAPv += Number(lr.leg_pv || 0);
                }
            }

            // Subtree counts (use Nested Set lft/rgt if populated, else root_buyer_id / lineage fallback)
            const hasNestedSet = rootNode.lft != null && rootNode.rgt != null && Number(rootNode.rgt) > Number(rootNode.lft);
            const scopeWhere = hasNestedSet
                ? `n.lft > :lft AND n.rgt < :rgt`
                : `(n.root_buyer_id = :rootId OR n.parent_id = :rootId OR FIND_IN_SET(:rootIdStr, REPLACE(COALESCE(n.lineage, ''), '>', ',')) > 0)`;

            const [statsRows] = await withDbRetry(() =>
                sequelize.query(
                    `
                    SELECT
                        COUNT(*) AS total_members,
                        SUM(CASE WHEN s.status = 1 THEN 1 ELSE 0 END) AS active_members,
                        SUM(CASE WHEN s.status != 1 THEN 1 ELSE 0 END) AS inactive_members,
                        SUM(CASE WHEN s.is_new_joining = 1 THEN 1 ELSE 0 END) AS new_joinings_count,
                        SUM(COALESCE(s.self_repurchase_amt, 0)) AS sum_repurchase
                    FROM rcm_downline_nodes n
                    INNER JOIN rcm_member_monthly_snapshots s
                        ON s.buyer_id = n.buyer_id AND s.month_key = :monthKey
                    WHERE ${scopeWhere}
                    `,
                    {
                        replacements: {
                            monthKey,
                            rootId,
                            rootIdStr: String(rootId),
                            lft: Number(rootNode.lft || 0),
                            rgt: Number(rootNode.rgt || 0),
                        },
                    }
                )
            );

            const st = statsRows?.[0] || {};
            const totalGroupPv = Number(rootNode.total_group_pv || legAPv + legBPv + Number(rootNode.self_pv || 0));
            const totalRepurchase = Number(rootNode.total_repurchase_amt || 0) || Number(st.sum_repurchase || 0);

            await withDbRetry(() =>
                sequelize.query(
                    `
                    INSERT INTO rcm_monthly_turnover_history (
                        buyer_id,
                        year_month,
                        self_pv,
                        leg_a_pv,
                        leg_b_pv,
                        total_group_pv,
                        self_repurchase_amt,
                        total_repurchase_amt,
                        total_members,
                        active_members,
                        inactive_members,
                        new_joinings_count,
                        created_at,
                        updated_at
                    )
                    VALUES (
                        :rootId,
                        :monthKey,
                        :selfPv,
                        :legAPv,
                        :legBPv,
                        :totalGroupPv,
                        :selfRepurchaseAmt,
                        :totalRepurchaseAmt,
                        :totalMembers,
                        :activeMembers,
                        :inactiveMembers,
                        :newJoiningsCount,
                        NOW(),
                        NOW()
                    )
                    ON DUPLICATE KEY UPDATE
                        self_pv = VALUES(self_pv),
                        leg_a_pv = VALUES(leg_a_pv),
                        leg_b_pv = VALUES(leg_b_pv),
                        total_group_pv = VALUES(total_group_pv),
                        self_repurchase_amt = VALUES(self_repurchase_amt),
                        total_repurchase_amt = VALUES(total_repurchase_amt),
                        total_members = VALUES(total_members),
                        active_members = VALUES(active_members),
                        inactive_members = VALUES(inactive_members),
                        new_joinings_count = VALUES(new_joinings_count),
                        updated_at = NOW()
                    `,
                    {
                        replacements: {
                            rootId,
                            monthKey,
                            selfPv: Number(rootNode.self_pv || 0),
                            legAPv,
                            legBPv,
                            totalGroupPv,
                            selfRepurchaseAmt: Number(rootNode.self_repurchase_amt || 0),
                            totalRepurchaseAmt: totalRepurchase,
                            totalMembers: Number(st.total_members || 0),
                            activeMembers: Number(st.active_members || 0),
                            inactiveMembers: Number(st.inactive_members || 0),
                            newJoiningsCount: Number(st.new_joinings_count || 0),
                        },
                    }
                )
            );
            rootsUpdated += 1;
        }

        const durationMs = Date.now() - startedAt;
        logger.info(
            { monthKey, totalSnapshotted, rootsUpdated, durationMs, reason },
            '✅ [CLOSING-CRON] Month-End Closing Snapshot Completed Successfully.'
        );

        return {
            success: true,
            monthKey,
            totalSnapshotted,
            rootsUpdated,
            durationMs,
        };
    } catch (err) {
        logger.error({ err: err.message, stack: err.stack }, '❌ [CLOSING-CRON] Month-End Snapshot Failed');
        throw err;
    } finally {
        isJobRunning = false;
    }
};

/**
 * Evaluate IST clock every 30s and trigger closing jobs reliably
 */
const checkAndTriggerIstSchedule = async () => {
    try {
        const ist = getIstParts(new Date());

        // 1. Month-End Last Day: 11:30 PM IST (pre-closing) & 11:58 PM IST (final closing)
        if (ist.isLastDayOfMonth && ist.hour === 23 && (ist.minute === 30 || ist.minute === 58)) {
            const runKey = `${ist.dateStamp}-${ist.hour}:${ist.minute}`;
            if (!executedRunKeys.has(runKey)) {
                executedRunKeys.add(runKey);
                await runMonthEndClosingJob({
                    reason: ist.minute === 58 ? 'auto-month-end-final-23:58-IST' : 'auto-month-end-pre-23:30-IST',
                });
            }
        }

        // 2. Next Month 1st Day: 06:00 AM IST reconciliation for previous closed month
        if (ist.day === 1 && ist.hour === 6 && ist.minute === 0) {
            const runKey = `${ist.dateStamp}-06:00-reconcile`;
            if (!executedRunKeys.has(runKey)) {
                executedRunKeys.add(runKey);
                await runMonthEndClosingJob({
                    monthKeyOverride: ist.prevYmCompact,
                    skipLiveRefresh: true,
                    reason: 'auto-post-closing-reconcile-06:00-IST',
                });
            }
        }
    } catch (err) {
        logger.error({ err: err.message }, '[CLOSING-CRON] Scheduler tick error');
    }
};

const initClosingCronJobs = () => {
    if (cronStarted) return;
    cronStarted = true;

    try {
        const cron = require('node-cron');
        // Check on last-day window (days 28-31 at 23:30 and 23:58 IST) + 1st day 06:00 IST
        const t1 = cron.schedule(
            '30,58 23 28-31 * *',
            () => {
                checkAndTriggerIstSchedule();
            },
            { timezone: 'Asia/Kolkata' }
        );
        const t2 = cron.schedule(
            '0 6 1 * *',
            () => {
                checkAndTriggerIstSchedule();
            },
            { timezone: 'Asia/Kolkata' }
        );
        nodeCronTasks.push(t1, t2);
        logger.info('⏰ [CLOSING-CRON] node-cron initialized (23:30 & 23:58 IST month-end + 06:00 IST 1st-day reconcile).');
    } catch (_) {
        // Fallback built-in IST clock watcher (zero extra dependency needed)
        fallbackInterval = setInterval(checkAndTriggerIstSchedule, 25 * 1000);
        fallbackInterval.unref();
        logger.info('⏰ [CLOSING-CRON] Built-in IST scheduler initialized (23:30 & 23:58 IST month-end + 06:00 IST reconcile).');
    }
};

const stopClosingCronJobs = () => {
    for (const task of nodeCronTasks) {
        try {
            task.stop();
        } catch (_) {}
    }
    nodeCronTasks = [];
    if (fallbackInterval) {
        clearInterval(fallbackInterval);
        fallbackInterval = null;
    }
    cronStarted = false;
};

module.exports = {
    initClosingCronJobs,
    stopClosingCronJobs,
    runMonthEndClosingJob,
    getIstParts,
};