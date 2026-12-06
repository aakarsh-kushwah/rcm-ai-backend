'use strict';

const express = require('express');
const router = express.Router();
const { handleChat } = require('../controllers/chatController');
const { isAuthenticated, isActiveUser } = require('../middleware/authMiddleware');

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

// User Chat (Login + Active Subscription Required)
router.post('/', isAuthenticated, isActiveUser, asyncHandler(handleChat));

module.exports = router;