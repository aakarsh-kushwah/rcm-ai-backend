'use strict';

const models = require('../models');
const { User } = models;

const dbRetry =
  typeof models.withDbRetry === 'function'
    ? models.withDbRetry
    : async (fn, retries = 3, baseDelayMs = 250) => {
        let lastErr;
        for (let attempt = 1; attempt <= retries; attempt += 1) {
          try {
            return await fn();
          } catch (err) {
            lastErr = err;
            const msg = `${err?.code || ''} ${err?.message || ''}`;
            if (
              !/ECONNRESET|ETIMEDOUT|EPIPE|PROTOCOL_CONNECTION_LOST|Connection lost/i.test(msg) ||
              attempt === retries
            ) {
              throw err;
            }
            await new Promise((r) => setTimeout(r, baseDelayMs * Math.pow(2, attempt - 1)));
          }
        }
        throw lastErr;
      };

const SAFE_PROFILE_FIELDS = [
  'id',
  'fullName',
  'email',
  'rcmId',
  'avatar',
  'status',
  'role',
  'autoPayStatus',
  'nextBillingDate'
];

function getAllowedProfileAttributes() {
  if (!User || !User.rawAttributes) return SAFE_PROFILE_FIELDS;
  const available = SAFE_PROFILE_FIELDS.filter((col) => Boolean(User.rawAttributes[col]));
  return available.length > 0 ? available : ['id', 'fullName', 'email', 'status', 'role'];
}

// ============================================================
// 🔹 GET MY PROFILE (User Only)
// Route: GET /api/users/me
// ============================================================
const getMyProfile = async (req, res) => {
  try {
    if (!res.headersSent) {
      res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    }

    if (!User || typeof User.findByPk !== 'function') {
      return res.status(500).json({
        success: false,
        message: 'Server error: User model is not available.'
      });
    }

    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Unauthorized: User context missing.'
      });
    }

    const user = await dbRetry(
      () =>
        User.findByPk(userId, {
          attributes: getAllowedProfileAttributes(),
          raw: true
        }),
      3,
      250
    );

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    if (user.status === 'banned' || user.status === 'suspended') {
      return res.status(403).json({
        success: false,
        message: 'Account suspended. Contact support.'
      });
    }

    return res.status(200).json({
      success: true,
      data: user
    });
  } catch (error) {
    console.error('[GET MY PROFILE ERROR]:', error.message);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch profile.'
    });
  }
};

module.exports = {
  getMyProfile
};