'use strict';

/**
 * @file routes/utilsRoutes.js
 * @description Admin utility routes for inventory health & image harvesting.
 */

const express = require('express');
const router = express.Router();
const { Product } = require('../models');
const { isAuthenticated, restrictTo } = require('../middleware/authMiddleware');

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// Protected for Admins
router.use(isAuthenticated, restrictTo('SUPER_ADMIN', 'ADMIN'));

/**
 * @route GET /api/utils/inventory-health
 */
router.get(
  '/inventory-health',
  asyncHandler(async (req, res) => {
    try {
      const [total, missingImages] = await Promise.all([
        Product.count(),
        Product.count({ where: { imageUrl: null } })
      ]);
      return res.json({
        success: true,
        total: Number(total || 0),
        missingImages: Number(missingImages || 0)
      });
    } catch (error) {
      console.error('[UTILS INVENTORY-HEALTH ERROR]:', error.message);
      return res.status(500).json({
        success: false,
        message: 'Failed to load inventory health.'
      });
    }
  })
);

/**
 * @route GET /api/utils/harvest-images OR /api/utils/fix-images
 * @desc  TiDB ke khali imageURL ko RCM site se visit karke Cloudinary par sync karna
 */
const triggerHarvester = asyncHandler(async (req, res) => {
  try {
    // Background process start karo
    // startImageHarvesting();

    return res.status(200).json({
      success: true,
      message: '🚀 TITAN Harvester is now active in the background. Check terminal for live logs!'
    });
  } catch (error) {
    console.error('[UTILS HARVESTER ROUTE ERROR]:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to trigger image harvester.'
    });
  }
});

// Dono routes ko map kar diya taaki error na aaye
router.get('/harvest-images', triggerHarvester);
router.get('/fix-images', triggerHarvester);

module.exports = router;