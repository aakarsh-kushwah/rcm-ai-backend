'use strict';

const express = require('express');
const router = express.Router();
const rcmInsightsController = require('../controllers/rcmInsightsController');
const lifelinesAuthModule = require('../services/lifelinesAuth');

const requireAuth =
  lifelinesAuthModule?.requireLifelinesAuth ||
  lifelinesAuthModule?.verifyToken ||
  lifelinesAuthModule?.lifelinesAuth;

// Public/lightweight closing countdown timer
router.get('/billing-timer', requireAuth, rcmInsightsController.getBillingTimer);

// Authenticated user RCM insights
router.get('/brand-categories', requireAuth, rcmInsightsController.getBrandCategories);
router.get('/purchase-history', requireAuth, rcmInsightsController.getPurchaseHistory);
router.get('/search-members', requireAuth, rcmInsightsController.searchMembers);

module.exports = router;
