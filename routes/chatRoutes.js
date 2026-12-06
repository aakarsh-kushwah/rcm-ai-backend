'use strict';

/**
 * @file src/routes/chatRoutes.js
 * @description RCM Titan ASI Engine - Routing Layer
 * Handles Text, Voice, and Vision traffic efficiently.
 */

const express = require('express');
const router = express.Router();
const multer = require('multer');

// ============================================================
// 📦 MULTER CONFIG (Memory Storage)
// Used for Admin Audio Uploads (Smart Response)
// ============================================================
const MAX_AUDIO_FILE_BYTES = 50 * 1024 * 1024; // 50MB Limit

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AUDIO_FILE_BYTES }
});

const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const handleSingleAudioUpload = (req, res, next) => {
  upload.single('audioFile')(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({
          success: false,
          code: 'AUDIO_FILE_TOO_LARGE',
          message: 'Audio file is too large. Maximum allowed size is 50MB.'
        });
      }
      return res.status(400).json({
        success: false,
        code: 'AUDIO_UPLOAD_ERROR',
        message: `Audio upload error: ${err.message}`
      });
    }
    return next(err);
  });
};

// ============================================================
// 🎯 CONTROLLER IMPORTS
// We are importing from the UPDATED ASI Controller
// ============================================================
const {
  handleChat,          // The Main ASI Brain (Text/Image -> Logic -> Response)
  handleSpeak,         // Direct TTS (Text -> Audio)
  addSmartResponse,    // Admin: Add FAQ
  upgradeToPremium,    // Admin: Upgrade FAQ
  getAllChatUsers,     // Admin: User List
  getChatHistoryByUser // Admin: Spy Mode (Monitoring)
} = require('../controllers/chatController');

// ============================================================
// 🛡️ MIDDLEWARE
// ============================================================
const {
  isAuthenticated,
  isAdmin,
  isPremiumUser
} = require('../middleware/authMiddleware');

router.param('userId', (req, res, next, val) => {
  const cleaned = String(val || '').trim();
  if (!/^\d{1,12}$/.test(cleaned)) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_USER_ID',
      message: 'Invalid userId parameter.'
    });
  }
  req.sanitizedUserId = Number(cleaned);
  next();
});

// ============================================================
// 💬 USER AI INTERACTION ROUTES (The ASI Interface)
// ============================================================

/**
 * @route   POST /api/chat/
 * @desc    Main Titan Interface. Handles:
 *          1. Text Queries (RAG + Groq)
 *          2. Image Analysis (Vision)
 * @access  Private (Premium Users Only)
 * @body    { message: "string", image: "base64_string" (optional) }
 */
router.post(
  '/',
  isAuthenticated,
  isPremiumUser,
  asyncHandler(handleChat)
);

/**
 * @route   POST /api/chat/speak
 * @desc    Direct Text-to-Speech (Edge TTS)
 *          Used when user clicks "Play" on a message manually.
 * @access  Private (Premium Users Only)
 */
router.post(
  '/speak',
  isAuthenticated,
  isPremiumUser,
  asyncHandler(handleSpeak)
);

// ============================================================
// 🧑‍💼 ADMIN INTELLIGENCE & MONITORING
// (Control Room for Titan ASI)
// ============================================================

/**
 * @route   GET /api/chat/all
 * @desc    Fetch list of users interacting with AI
 * @access  Private (Admin)
 */
router.get(
  '/all',
  isAuthenticated,
  isAdmin,
  asyncHandler(getAllChatUsers)
);

/**
 * @route   GET /api/chat/history/:userId
 * @desc    View full conversation log (Debugging/Monitoring)
 * @access  Private (Admin)
 */
router.get(
  '/history/:userId',
  isAuthenticated,
  isAdmin,
  asyncHandler(getChatHistoryByUser)
);

/**
 * @route   POST /api/chat/admin/smart-response
 * @desc    Add specific answers manually (Overriding AI)
 *          Useful for Fixed Company Info.
 * @access  Private (Admin)
 */
router.post(
  '/admin/smart-response',
  isAuthenticated,
  isAdmin,
  handleSingleAudioUpload,
  asyncHandler(addSmartResponse)
);

/**
 * @route   POST /api/chat/admin/upgrade
 * @desc    Edit/Upgrade an existing AI response
 * @access  Private (Admin)
 */
router.post(
  '/admin/upgrade',
  isAuthenticated,
  isAdmin,
  handleSingleAudioUpload,
  asyncHandler(upgradeToPremium)
);

module.exports = router;