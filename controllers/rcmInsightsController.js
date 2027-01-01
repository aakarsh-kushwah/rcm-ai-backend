'use strict';

const axios = require('axios');
const rcmSessionService = require('../services/rcmSessionService');

const RCM_API_BASE = 'https://ecomapi.rcmworld.com';
const cache = new Map();

function getCached(key) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.exp) {
    cache.delete(key);
    return null;
  }
  return entry.val;
}

function setCached(key, val, ttlMs) {
  if (cache.size > 1000) {
    const firstKey = cache.keys().next().value;
    if (firstKey) cache.delete(firstKey);
  }
  cache.set(key, { val, exp: Date.now() + ttlMs });
}

function getCurrentFinancialYear() {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth() + 1; // 1-12
  return m >= 4 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
}

async function rcmGetWithSession(session, path, params = {}) {
  const url = path.startsWith('http') ? path : `${RCM_API_BASE}${path}`;
  if (session && session.client && typeof session.client.get === 'function') {
    const res = await session.client.get(url, { params, timeout: 15000 });
    return res.data;
  }
  const token =
    (typeof session?.getToken === 'function' ? session.getToken() : null) ||
    session?.token ||
    '';
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await axios.get(url, { params, headers, timeout: 15000 });
  return res.data;
}

exports.getBillingTimer = async (req, res) => {
  try {
    const cacheKey = 'billing_timer';
    const hit = getCached(cacheKey);
    if (hit) return res.json({ success: true, cached: true, data: hit });

    const { data: raw } = await axios.get(`${RCM_API_BASE}/api/app/billing-timer`, {
      timeout: 10000,
      headers: { Accept: 'application/json' }
    });

    const d = raw?.data || raw || {};
    // Ensure current IST month always appears for the active financial year (even if 0 PV)
    if (year === getCurrentFinancialYear()) {
      const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000);
      const curMonthNo = nowIst.getUTCMonth() + 1;
      const curYearNum = nowIst.getUTCFullYear();
      const MONTH_FULL = [
        '', 'January', 'February', 'March', 'April', 'May', 'June',
        'July', 'August', 'September', 'October', 'November', 'December'
      ];
      const hasCurMonth = months.some((m) => Number(m.monthNo) === curMonthNo);
      if (!hasCurMonth) {
        months.push({
          fyear: year,
          monthNo: curMonthNo,
          monthName: `${MONTH_FULL[curMonthNo]} ${curYearNum}`,
          pv: 0,
          amount: 0,
          isCurrentMonth: true
        });
      }
    }

    const payload = {
      showTimer: Boolean(d.show_timer),
      billingEnded: Boolean(d.billing_ended),
      serverTime: d.server_time || null,
      endTime: d.end_time || null,
      remainingSeconds: Number(d.remaining_seconds || 0)
    };

    setCached(cacheKey, payload, 60 * 1000);
    return res.json({ success: true, cached: false, data: payload });
  } catch (err) {
    return res.status(503).json({
      success: false,
      message: 'Could not fetch RCM billing timer right now.'
    });
  }
};

exports.getBrandCategories = async (req, res) => {
  try {
    const ownerId = String(req.lifelinesRoot || '').trim();
    if (!/^\d{4,12}$/.test(ownerId)) {
      return res.status(401).json({ success: false, message: 'Verified RCM session required.' });
    }

    const cacheKey = 'brand_categories';
    const hit = getCached(cacheKey);
    if (hit) return res.json({ success: true, cached: true, data: hit });

    const session = await rcmSessionService.getSession(ownerId);
    if (!session) {
      return res.status(401).json({ success: false, message: 'Active RCM session not found. Please re-login.' });
    }

    const raw = await rcmGetWithSession(session, '/api/user/business-info/get-category-dropdown');
    const list = Array.isArray(raw?.data) ? raw.data : (Array.isArray(raw) ? raw : []);
    const categories = list.map((b) => ({
      id: b.brand_id ?? b.id ?? null,
      name: String(b.brand_name || b.name || '').trim(),
      slug: String(b.brand_slug || b.slug || '').trim()
    })).filter((b) => b.name && b.slug);

    setCached(cacheKey, categories, 6 * 60 * 60 * 1000);
    return res.json({ success: true, cached: false, data: categories });
  } catch (err) {
    return res.status(503).json({
      success: false,
      message: 'Could not load brand categories right now.'
    });
  }
};

exports.getPurchaseHistory = async (req, res) => {
  try {
    const ownerId = String(req.lifelinesRoot || '').trim();
    if (!/^\d{4,12}$/.test(ownerId)) {
      return res.status(401).json({ success: false, message: 'Verified RCM session required.' });
    }

    const targetBuyerId = String(req.query.buyerId || ownerId).trim();
    if (!/^\d{4,12}$/.test(targetBuyerId)) {
      return res.status(400).json({ success: false, message: 'Valid buyerId is required.' });
    }

    const product = String(req.query.product || 'all').trim().toLowerCase() || 'all';
    const year = /^\d{4}-\d{4}$/.test(String(req.query.year || '').trim())
      ? String(req.query.year).trim()
      : getCurrentFinancialYear();

    const cacheKey = `ph:${ownerId}:${targetBuyerId}:${product}:${year}`;
    const hit = getCached(cacheKey);
    if (hit) return res.json({ success: true, cached: true, data: hit });

    const session = await rcmSessionService.getSession(ownerId);
    if (!session) {
      return res.status(401).json({ success: false, message: 'Active RCM session not found. Please re-login.' });
    }

    const raw = await rcmGetWithSession(session, '/api/user/business-info/get-product-purchase-data', {
      buyer_no: targetBuyerId,
      product,
      year
    });

    const d = raw?.data || raw || {};
    const rows = Array.isArray(d.data) ? d.data : (Array.isArray(raw?.data) ? raw.data : []);

    let totalPv = 0;
    let totalAmount = 0;
    let activeMonths = 0;
    let diamondClubMonths = 0;

    const months = rows.map((r) => {
      const pv = Math.round((Number(r.pv || 0) + Number.EPSILON) * 100) / 100;
      const amount = Math.round((Number(r.amount || 0) + Number.EPSILON) * 100) / 100;
      totalPv += pv;
      totalAmount += amount;
      if (pv > 0) activeMonths += 1;
      if (pv >= 5000) diamondClubMonths += 1;
      return {
        fyear: r.fyear || year,
        monthNo: Number(r.month_no || 0),
        monthName: r.month_name || null,
        pv,
        amount
      };
    });

    const payload = {
      buyerId: String(d.dist_no || targetBuyerId),
      name: d.dist_name || null,
      kycStatus: d.kyc_status ?? null,
      kycStatusText: d.kyc_status_text || null,
      terminated: Boolean(d.terminated),
      remark: d.remark || null,
      product,
      year,
      summary: {
        totalPv: Math.round((totalPv + Number.EPSILON) * 100) / 100,
        totalAmount: Math.round((totalAmount + Number.EPSILON) * 100) / 100,
        activeMonths,
        diamondClubMonths
      },
      months
    };

    setCached(cacheKey, payload, 5 * 60 * 1000);
    return res.json({ success: true, cached: false, data: payload });
  } catch (err) {
    return res.status(503).json({
      success: false,
      message: 'Could not fetch purchase history right now.'
    });
  }
};

exports.searchMembers = async (req, res) => {
  try {
    const ownerId = String(req.lifelinesRoot || '').trim();
    if (!/^\d{4,12}$/.test(ownerId)) {
      return res.status(401).json({ success: false, message: 'Verified RCM session required.' });
    }

    const q = String(req.query.q || '').trim();
    if (q.length < 2) {
      return res.json({ success: true, data: [] });
    }

    const cacheKey = `sm:${ownerId}:${q.toLowerCase()}`;
    const hit = getCached(cacheKey);
    if (hit) return res.json({ success: true, cached: true, data: hit });

    const { sequelize } = require('../models');
    const isNumeric = /^\d+$/.test(q);
    const qLower = q.toLowerCase();

    const sql = isNumeric
      ? `SELECT buyer_id, name, total_group_pv, self_pv
         FROM rcm_downline_nodes
         WHERE (root_buyer_id = :ownerId OR buyer_id = :ownerId)
           AND (CAST(buyer_id AS CHAR) LIKE :idPrefix OR LOWER(name) LIKE :nameLike)
         ORDER BY (buyer_id = :exactId) DESC, total_group_pv DESC
         LIMIT 12`
      : `SELECT buyer_id, name, total_group_pv, self_pv
         FROM rcm_downline_nodes
         WHERE (root_buyer_id = :ownerId OR buyer_id = :ownerId)
           AND LOWER(name) LIKE :nameLike
         ORDER BY (LOWER(name) LIKE :namePrefix) DESC, total_group_pv DESC
         LIMIT 12`;

    const rows = await sequelize.query(sql, {
      replacements: {
        ownerId,
        exactId: isNumeric ? q : '0',
        idPrefix: `${q}%`,
        namePrefix: `${qLower}%`,
        nameLike: `%${qLower}%`
      },
      type: sequelize.QueryTypes.SELECT
    });

    const results = (rows || []).map((r) => ({
      buyerId: String(r.buyer_id),
      name: String(r.name || '').trim(),
      totalGroupPv: Number(r.total_group_pv || 0),
      selfPv: Number(r.self_pv || 0)
    }));

    setCached(cacheKey, results, 30 * 1000);
    return res.json({ success: true, cached: false, data: results });
  } catch (err) {
    return res.status(503).json({
      success: false,
      message: 'Could not search members right now.'
    });
  }
};
