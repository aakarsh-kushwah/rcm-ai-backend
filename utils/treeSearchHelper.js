'use strict';

const { Op } = require('sequelize');
const { DownlineNode } = require('../models');

const SEARCH_ATTRIBUTES = [
  'buyer_id',
  'root_buyer_id',
  'parent_id',
  'upline_id',
  'name',
  'mobile_no',
  'district',
  'state',
  'leg_type',
  'level',
  'status',
  'self_pv',
  'current_pv',
  'repurchase_amt',
  'total_group_pv',
  'kyc_status',
  'lineage'
];

function normalizeQuery(value) {
  if (value === undefined || value === null) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function getUplineId(node) {
  if (!node) return null;
  const raw = node.upline_id ?? node.parent_id ?? null;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function hasRootInLineage(lineage, rootId) {
  if (!lineage || typeof lineage !== 'string') return false;
  return lineage.split('/').some((seg) => Number(seg) === rootId);
}

async function verifyAncestor(targetBuyerId, rootBuyerId, { maxDepth = 80, model = DownlineNode } = {}) {
  if (!targetBuyerId || !rootBuyerId || !model || typeof model.findByPk !== 'function') {
    return { isDescendant: false };
  }

  const targetId = Number(targetBuyerId);
  const rootId = Number(rootBuyerId);
  if (!Number.isFinite(targetId) || targetId <= 0 || !Number.isFinite(rootId) || rootId <= 0) {
    return { isDescendant: false };
  }
  if (targetId === rootId) {
    return { isDescendant: true, depth: 0 };
  }

  const safeMaxDepth = Math.max(1, Math.min(120, Number(maxDepth) || 80));
  const visited = new Set([targetId]);
  let currentBuyerId = targetId;
  let depth = 0;

  while (depth <= safeMaxDepth && currentBuyerId) {
    const node = await model.findByPk(currentBuyerId, {
      attributes: ['buyer_id', 'root_buyer_id', 'parent_id', 'upline_id', 'lineage'],
      raw: true
    });

    if (!node) return { isDescendant: false };

    if (Number(node.buyer_id) === rootId) {
      return { isDescendant: true, depth };
    }

    const nextUpline = getUplineId(node);
    if (nextUpline === rootId || Number(node.root_buyer_id) === rootId) {
      return { isDescendant: true, depth: depth + 1 };
    }

    if (hasRootInLineage(node.lineage, rootId)) {
      return { isDescendant: true, depth: depth + 1 };
    }

    if (!nextUpline || visited.has(nextUpline)) {
      return { isDescendant: false };
    }

    visited.add(nextUpline);
    currentBuyerId = nextUpline;
    depth += 1;
  }

  return { isDescendant: false };
}

async function searchLifelineMembers({ rootBuyerId, searchQuery, limit = 20, model = DownlineNode } = {}) {
  const rootId = Number(rootBuyerId);
  if (!Number.isFinite(rootId) || rootId <= 0 || !model) return null;

  const normalizedQuery = normalizeQuery(searchQuery);
  if (!normalizedQuery) return null;

  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 20));
  const numericQuery = Number(normalizedQuery);

  if (Number.isInteger(numericQuery) && numericQuery > 0 && String(numericQuery) === normalizedQuery) {
    const node = await model.findByPk(numericQuery, {
      attributes: SEARCH_ATTRIBUTES,
      raw: true
    });
    if (!node) return null;

    if (Number(node.root_buyer_id) === rootId) {
      return node;
    }

    const ancestorCheck = await verifyAncestor(node.buyer_id, rootId, { model });
    return ancestorCheck.isDescendant ? node : null;
  }

  const likeQuery = `${normalizedQuery}%`;
  const scopeConditions = [
    { root_buyer_id: rootId },
    { lineage: { [Op.like]: `%/${rootId}/%` } }
  ];

  const rows = await model.findAll({
    attributes: SEARCH_ATTRIBUTES,
    where: {
      name: { [Op.like]: likeQuery },
      [Op.or]: scopeConditions
    },
    limit: safeLimit,
    order: [['name', 'ASC'], ['buyer_id', 'ASC']],
    raw: true
  });

  return rows;
}

module.exports = {
  verifyAncestor,
  searchLifelineMembers
};