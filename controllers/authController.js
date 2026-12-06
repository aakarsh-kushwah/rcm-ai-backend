'use strict';

/**
 * @file src/controllers/authController.js
 * @description Titan Authentication Core
 *  - Google OAuth login with race-safe user provisioning
 *  - Opaque Refresh Tokens with rotation, grace-bounded reuse detection & background pruning
 *  - Zero-Trust 2-Phase Admin Auth with isolated Phase-2 signing key
 *  - Hardened with TiDB retry wrapper & safe production error handling
 */

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { OAuth2Client } = require('google-auth-library');
const { Op } = require('sequelize');

const models = require('../models');
const { User, Admin, RefreshToken } = models;
const { logger } = require('../utils/logger');
const { sendAdminAlert } = require('../utils/emailService');

const googleClient = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

// ============================================================
// ⚙️ CONFIGURATION
// ============================================================
const JWT_ACCESS_EXPIRY = process.env.JWT_ACCESS_EXPIRY || '15m';
const SALT_ROUNDS = 10;
const isProduction = process.env.NODE_ENV === 'production';
const REFRESH_COOKIE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000; // 90-day sliding window
const REUSE_GRACE_MS = 60 * 1000; // parallel tabs/requests grace window
const REVOKED_PRUNE_AGE_MS = 7 * 24 * 60 * 60 * 1000; // keep revoked audit trail 7 days

const USER_REFRESH_COOKIE = 'userRefreshToken';
const ADMIN_REFRESH_COOKIE = 'adminRefreshToken';
const LEGACY_REFRESH_COOKIE = 'refreshToken';
const SUPER_ADMIN_EMAIL = (process.env.SUPER_ADMIN_EMAIL || 'rcmaiasistant@gmail.com').toLowerCase().trim();

// ============================================================
// 🛡️ INTERNAL HELPERS
// ============================================================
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

const getJwtSecret = () => {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is not configured.');
  return secret;
};

// Separate derived secret so a Phase-1 temp token can NEVER authenticate normal admin routes
const getAdminPhase2Secret = () =>
  crypto.createHash('sha256').update(`${getJwtSecret()}:admin-phase2-temp`).digest('hex');

const hashToken = (rawToken) =>
  crypto.createHash('sha256').update(String(rawToken)).digest('hex');

const normalizeEmail = (email) =>
  typeof email === 'string' ? email.toLowerCase().trim() : '';

const safeUserAgent = (req) => {
  const ua = req?.headers?.['user-agent'];
  return ua ? String(ua).slice(0, 250) : null;
};

const timingSafeStringEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const getCookieOptions = (req) => {
  const secure = isProduction || Boolean(req.secure);
  return {
    httpOnly: true,
    secure,
    sameSite: secure ? 'none' : 'lax',
    maxAge: REFRESH_COOKIE_MAX_AGE_MS,
    path: '/'
  };
};

// Express 4 converts maxAge into expires, so clearCookie must omit maxAge
const getClearCookieOptions = (req) => {
  const { maxAge, ...rest } = getCookieOptions(req);
  return rest;
};

const clearRefreshCookies = (req, res, ...names) => {
  const opts = getClearCookieOptions(req);
  names.forEach((name) => res.clearCookie(name, opts));
};

const generateToken = (entity, expiresIn = JWT_ACCESS_EXPIRY) => {
  const parsedId = parseInt(entity.id, 10);
  const tokenId = Number.isNaN(parsedId) ? entity.id : parsedId;
  return jwt.sign(
    {
      id: tokenId,
      role: entity.role || 'USER',
      status: entity.status,
      isApproved: entity.isApproved
    },
    getJwtSecret(),
    { expiresIn }
  );
};

const scheduleTokenPruning = ({ userId = null, adminId = null, userType = 'USER' }) => {
  setImmediate(async () => {
    try {
      const ownerWhere = userType === 'ADMIN' ? { adminId } : { userId };
      if (!ownerWhere.userId && !ownerWhere.adminId) return;

      const now = new Date();
      const oldRevokedCutoff = new Date(Date.now() - REVOKED_PRUNE_AGE_MS);

      await dbRetry(
        () =>
          RefreshToken.destroy({
            where: {
              ...ownerWhere,
              userType,
              [Op.or]: [
                { expiresAt: { [Op.lt]: now } },
                { revokedAt: { [Op.lt]: oldRevokedCutoff } }
              ]
            }
          }),
        2,
        250
      );
    } catch (err) {
      logger.warn({ err: err.message }, 'Background refresh token prune skipped');
    }
  });
};

const generateOpaqueRefreshToken = async (
  userId,
  adminId,
  userType,
  userAgent,
  existingFirstIssuedAt
) => {
  const rawToken = crypto.randomBytes(40).toString('hex');
  const tokenHash = hashToken(rawToken);
  const now = Date.now();
  const expiresAt = new Date(now + REFRESH_COOKIE_MAX_AGE_MS);
  const firstIssuedAt = existingFirstIssuedAt ? new Date(existingFirstIssuedAt) : new Date(now);

  await dbRetry(
    () =>
      RefreshToken.create({
        userId: userId || null,
        adminId: adminId || null,
        userType: userType || 'USER',
        tokenHash,
        expiresAt,
        firstIssuedAt,
        userAgent: userAgent || null
      }),
    3,
    250
  );

  // Keep RefreshToken table lean at scale without blocking the login/refresh response
  scheduleTokenPruning({ userId, adminId, userType: userType || 'USER' });

  return rawToken;
};

const generateVerificationCode = () =>
  crypto.randomInt(100000, 1000000).toString();

// ============================================================
// 1. GOOGLE OAUTH LOGIN & ONBOARDING (User)
// ============================================================
exports.googleAuthLogin = async (req, res) => {
  const { credential } = req.body || {};

  if (!credential || typeof credential !== 'string') {
    return res.status(400).json({
      success: false,
      message: 'Google ID token (credential) is required.'
    });
  }

  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: process.env.GOOGLE_CLIENT_ID
    });

    const payload = ticket.getPayload();
    if (!payload || !payload.email) {
      return res.status(401).json({
        success: false,
        message: 'Invalid Google credential payload.'
      });
    }

    const { name, picture, sub: googleId, email_verified: emailVerified } = payload;
    const cleanEmail = normalizeEmail(payload.email);

    if (!emailVerified) {
      logger.warn({ traceId: req.id, email: cleanEmail }, 'Google auth failed: Email not verified');
      return res.status(401).json({
        success: false,
        message: 'Google account email is not verified.'
      });
    }

    let isNewUser = false;
    let user = await dbRetry(() =>
      User.findOne({
        where: {
          [Op.or]: [{ googleId }, { email: cleanEmail }]
        }
      })
    );

    if (user) {
      let updated = false;
      if (!user.googleId) {
        user.googleId = googleId;
        updated = true;
      }
      if (!user.avatar && picture) {
        user.avatar = picture;
        updated = true;
      }
      if (updated) {
        await dbRetry(() => user.save());
      }
    } else {
      try {
        user = await dbRetry(() =>
          User.create({
            fullName: (name && String(name).trim().slice(0, 120)) || 'Google User',
            email: cleanEmail,
            googleId,
            avatar: picture || null,
            status: 'active',
            autoPayStatus: false,
            nextBillingDate: null
          })
        );
        isNewUser = true;
        logger.info({ traceId: req.id, userId: user.id }, 'New user registered via Google OAuth');
      } catch (createErr) {
        // Handle concurrent double-click / multi-tab signup race cleanly
        if (createErr?.name === 'SequelizeUniqueConstraintError') {
          user = await dbRetry(() =>
            User.findOne({
              where: { [Op.or]: [{ googleId }, { email: cleanEmail }] }
            })
          );
          if (!user) throw createErr;
        } else {
          throw createErr;
        }
      }
    }

    if (user.status === 'banned' || user.status === 'suspended') {
      logger.warn({ traceId: req.id, userId: user.id }, 'Google login attempt: Account suspended/banned');
      return res.status(403).json({
        success: false,
        message: '🚫 Account Suspended. Contact Support.'
      });
    }

    const accessToken = generateToken(user, JWT_ACCESS_EXPIRY);
    const refreshTokenVal = await generateOpaqueRefreshToken(
      user.id,
      null,
      'USER',
      safeUserAgent(req)
    );

    if (isNewUser) {
      const clientIp = req.ip || req.headers['x-forwarded-for'];
      const clientUa = safeUserAgent(req);
      setImmediate(async () => {
        try {
          const totalUsersCount = await dbRetry(() => User.count(), 2, 250).catch(() => null);
          await sendAdminAlert({
            type: 'NEW_USER_REGISTRATION',
            user: {
              name: user.fullName || user.name || 'New Member',
              email: user.email,
              role: user.role || 'USER',
              id: user.id
            },
            totalUsers: totalUsersCount,
            ip: clientIp,
            userAgent: clientUa
          });
        } catch (err) {
          logger.warn({ err: err.message }, 'Admin Alert background dispatch failed');
        }
      });
    }

    res.cookie(USER_REFRESH_COOKIE, refreshTokenVal, getCookieOptions(req));

    logger.info({ traceId: req.id, userId: user.id, role: user.role }, 'Google authentication successful');

    return res.json({
      success: true,
      message: 'Authentication successful!',
      token: accessToken,
      accessToken,
      refreshToken: refreshTokenVal,
      user: {
        id: user.id,
        fullName: user.fullName,
        email: user.email,
        rcmId: user.rcmId,
        avatar: user.avatar,
        status: user.status,
        role: user.role
      }
    });
  } catch (error) {
    logger.error({ traceId: req.id, error: error.message }, 'Google Auth Verification Error');
    return res.status(500).json({
      success: false,
      message: 'Google authentication failed.',
      ...(!isProduction ? { error: error.message } : {})
    });
  }
};

// ============================================================
// 2. ADMIN SIGNUP (Secure Protocol)
// ============================================================
exports.adminSignup = async (req, res) => {
  const { fullName, email, phone, password } = req.body || {};
  const cleanEmail = normalizeEmail(email);

  if (!fullName || !cleanEmail || !password) {
    return res.status(400).json({
      success: false,
      message: 'Full name, valid email, and password are required.'
    });
  }

  try {
    const existingAdmin = await dbRetry(() => User.findOne({ where: { email: cleanEmail } }));
    if (existingAdmin) {
      logger.warn({ traceId: req.id, email: cleanEmail }, 'Admin signup attempt: Admin already exists');
      return res.status(409).json({ success: false, message: 'Admin already exists.' });
    }

    const hashedPassword = await bcrypt.hash(String(password), SALT_ROUNDS);
    const isSuperAdmin = cleanEmail === SUPER_ADMIN_EMAIL;
    const verificationCode = generateVerificationCode();

    const admin = await dbRetry(() =>
      User.create({
        fullName: String(fullName).trim().slice(0, 120),
        email: cleanEmail,
        phone: phone ? String(phone).trim().slice(0, 20) : null,
        password: hashedPassword,
        role: 'ADMIN',
        status: isSuperAdmin ? 'active' : 'pending',
        isApproved: isSuperAdmin,
        verificationCode
      })
    );

    logger.info({ traceId: req.id, adminId: admin.id, email: admin.email }, 'New admin registered, awaiting verification');

    return res.status(202).json({
      success: true,
      message: '✅ Admin registration successful. Awaiting verification.',
      user: {
        id: admin.id,
        email: admin.email,
        role: admin.role,
        status: admin.status,
        isApproved: admin.isApproved
      }
    });
  } catch (error) {
    logger.error({ traceId: req.id, error: error.message }, 'Admin Signup Error');
    return res.status(500).json({
      success: false,
      message: 'System Error.',
      ...(!isProduction ? { error: error.message } : {})
    });
  }
};

// ============================================================
// 3. SHARED REFRESH ROTATION ENGINE (User & Admin)
// ============================================================
async function handleRefreshRotation(req, res, { userType, cookieName, loadEntity, validateEntity, shapeUser }) {
  const rawToken = req.cookies?.[cookieName] || req.cookies?.[LEGACY_REFRESH_COOKIE];

  if (!rawToken) {
    return res.status(401).json({
      success: false,
      message: `${userType === 'ADMIN' ? 'Admin refresh' : 'Refresh'} token not provided in cookie.`
    });
  }

  try {
    const tokenHash = hashToken(rawToken);
    const tokenRecord = await dbRetry(() =>
      RefreshToken.findOne({ where: { tokenHash, userType } })
    );

    if (!tokenRecord) {
      logger.warn({ traceId: req.id, userType }, 'Refresh token not found in DB');
      return res.status(401).json({
        success: false,
        message: 'Invalid or expired refresh token.'
      });
    }

    const now = new Date();
    if (tokenRecord.expiresAt < now) {
      if (!tokenRecord.revokedAt) {
        await dbRetry(() => tokenRecord.update({ revokedAt: now })).catch(() => {});
      }
      clearRefreshCookies(req, res, cookieName, LEGACY_REFRESH_COOKIE);
      return res.status(401).json({
        success: false,
        message: 'Refresh token expired.'
      });
    }

    const ownerField = userType === 'ADMIN' ? 'adminId' : 'userId';
    const ownerId = tokenRecord[ownerField];

    // Reuse detection: allow brief grace period for parallel tabs without extending revokedAt
    let withinGraceReuse = false;
    if (tokenRecord.revokedAt) {
      const sinceRevokedMs = Date.now() - new Date(tokenRecord.revokedAt).getTime();
      if (sinceRevokedMs <= REUSE_GRACE_MS) {
        withinGraceReuse = true;
        logger.warn({ traceId: req.id, [ownerField]: ownerId, userType }, 'Refresh token reuse within grace period.');
      } else {
        logger.error({ traceId: req.id, [ownerField]: ownerId, userType }, '🚨 Refresh Token Reuse Detected! Revoking all sessions.');
        await dbRetry(() =>
          RefreshToken.update(
            { revokedAt: now },
            { where: { [ownerField]: ownerId, userType, revokedAt: null } }
          )
        );
        clearRefreshCookies(req, res, cookieName, LEGACY_REFRESH_COOKIE);
        return res.status(401).json({
          success: false,
          message: 'Security Alert: Token reuse detected. All sessions revoked.'
        });
      }
    }

    const entity = await dbRetry(() => loadEntity(ownerId));
    const validationErr = validateEntity(entity);
    if (validationErr) {
      if (validationErr.revokeAll) {
        await dbRetry(() =>
          RefreshToken.update(
            { revokedAt: now },
            { where: { [ownerField]: ownerId, userType, revokedAt: null } }
          )
        ).catch(() => {});
        clearRefreshCookies(req, res, cookieName, LEGACY_REFRESH_COOKIE);
      }
      return res.status(validationErr.status).json({
        success: false,
        message: validationErr.message
      });
    }

    // Rotate without bumping original revokedAt if already in grace window
    if (!withinGraceReuse) {
      await dbRetry(() => tokenRecord.update({ revokedAt: now }));
    }

    const newAccessToken = generateToken(entity, JWT_ACCESS_EXPIRY);
    const newRefreshTokenVal = await generateOpaqueRefreshToken(
      userType === 'USER' ? entity.id : null,
      userType === 'ADMIN' ? entity.id : null,
      userType,
      safeUserAgent(req),
      tokenRecord.firstIssuedAt || tokenRecord.createdAt
    );

    res.cookie(cookieName, newRefreshTokenVal, getCookieOptions(req));

    logger.info({ traceId: req.id, [ownerField]: entity.id, userType }, 'Access token refreshed with rotation');

    return res.json({
      success: true,
      message: `${userType === 'ADMIN' ? 'Admin access' : 'Access'} token refreshed.`,
      token: newAccessToken,
      accessToken: newAccessToken,
      refreshToken: newRefreshTokenVal,
      user: shapeUser(entity)
    });
  } catch (error) {
    logger.error({ traceId: req.id, userType, error: error.message }, 'Refresh Token Error');
    return res.status(500).json({
      success: false,
      message: 'Could not refresh session right now. Please retry.'
    });
  }
}

// ============================================================
// 3.1. USER REFRESH TOKEN
// ============================================================
exports.refreshToken = (req, res) =>
  handleRefreshRotation(req, res, {
    userType: 'USER',
    cookieName: USER_REFRESH_COOKIE,
    loadEntity: (id) => User.findByPk(id),
    validateEntity: (user) => {
      if (!user) return { status: 401, message: 'User not found.', revokeAll: false };
      if (user.status === 'banned' || user.status === 'suspended') {
        return { status: 403, message: '🚫 Account Suspended. Contact Support.', revokeAll: true };
      }
      return null;
    },
    shapeUser: (user) => ({
      id: user.id,
      fullName: user.fullName,
      email: user.email,
      rcmId: user.rcmId,
      avatar: user.avatar,
      status: user.status,
      role: user.role
    })
  });

// ============================================================
// 3.2. ADMIN REFRESH TOKEN
// ============================================================
exports.adminRefresh = (req, res) =>
  handleRefreshRotation(req, res, {
    userType: 'ADMIN',
    cookieName: ADMIN_REFRESH_COOKIE,
    loadEntity: (id) => Admin.findByPk(id),
    validateEntity: (admin) => {
      if (!admin || !admin.isApproved || admin.status !== 'active') {
        return { status: 403, message: 'Admin account not active or approved.', revokeAll: true };
      }
      return null;
    },
    shapeUser: (admin) => ({
      id: admin.id,
      fullName: admin.name,
      email: admin.email,
      role: admin.role,
      status: admin.status,
      isApproved: admin.isApproved
    })
  });

// ============================================================
// 3.3. LOGOUT (Revoke DB tokens in one query + Clear Cookies)
// ============================================================
exports.logout = async (req, res) => {
  try {
    const rawTokens = [
      req.cookies?.[USER_REFRESH_COOKIE],
      req.cookies?.[ADMIN_REFRESH_COOKIE],
      req.cookies?.[LEGACY_REFRESH_COOKIE]
    ].filter(Boolean);

    if (rawTokens.length > 0) {
      const hashes = [...new Set(rawTokens.map(hashToken))];
      await dbRetry(() =>
        RefreshToken.update(
          { revokedAt: new Date() },
          { where: { tokenHash: { [Op.in]: hashes }, revokedAt: null } }
        )
      );
    }
  } catch (error) {
    logger.error({ traceId: req.id, error: error.message }, 'Logout: failed to revoke refresh token');
  }

  clearRefreshCookies(req, res, USER_REFRESH_COOKIE, ADMIN_REFRESH_COOKIE, LEGACY_REFRESH_COOKIE);
  return res.json({ success: true, message: 'Logged out successfully.' });
};

// ============================================================
// 3.4. ADMIN VERIFY (Code verification)
// ============================================================
exports.adminVerify = async (req, res) => {
  const { email, code } = req.body || {};
  const cleanEmail = normalizeEmail(email);
  const cleanCode = typeof code === 'string' || typeof code === 'number' ? String(code).trim() : '';

  if (!cleanEmail || !cleanCode) {
    return res.status(400).json({
      success: false,
      message: 'Email and verification code are required.'
    });
  }

  try {
    const admin = await dbRetry(() => User.findOne({ where: { email: cleanEmail } }));

    if (!admin) {
      logger.warn({ traceId: req.id, email: cleanEmail }, 'Admin verification failed: Admin not found');
      return res.status(404).json({ success: false, message: 'Admin not found.' });
    }

    if (!admin.verificationCode || !timingSafeStringEqual(String(admin.verificationCode), cleanCode)) {
      logger.warn({ traceId: req.id, email: cleanEmail }, 'Admin verification failed: Invalid code');
      return res.status(400).json({ success: false, message: 'Invalid verification code.' });
    }

    admin.status = 'active';
    admin.isApproved = true;
    admin.verificationCode = null;
    await dbRetry(() => admin.save());

    const accessToken = generateToken(admin, JWT_ACCESS_EXPIRY);
    const refreshTokenVal = await generateOpaqueRefreshToken(
      null,
      admin.id,
      'ADMIN',
      safeUserAgent(req)
    );

    res.cookie(ADMIN_REFRESH_COOKIE, refreshTokenVal, getCookieOptions(req));

    logger.info({ traceId: req.id, adminId: admin.id, email: admin.email }, 'Admin account verified and activated');

    return res.json({
      success: true,
      message: '✅ Admin account verified and activated.',
      token: accessToken,
      accessToken,
      refreshToken: refreshTokenVal,
      user: {
        id: admin.id,
        fullName: admin.fullName,
        email: admin.email,
        role: admin.role,
        status: admin.status,
        isApproved: admin.isApproved
      }
    });
  } catch (error) {
    logger.error({ traceId: req.id, error: error.message }, 'Admin Verification Error');
    return res.status(500).json({
      success: false,
      message: 'System Error during verification.',
      ...(!isProduction ? { error: error.message } : {})
    });
  }
};

// ============================================================
// 4. ADMIN ZERO-TRUST AUTH (Phase 1: Google OAuth Verification)
// ============================================================
exports.adminGooglePhaseOne = async (req, res) => {
  const { credential } = req.body || {};

  if (!credential || typeof credential !== 'string') {
    return res.status(400).json({
      success: false,
      message: 'Google ID token (credential) is required.'
    });
  }

  try {
    const ticket = await googleClient.verifyIdToken({
      idToken: credential,
      audience: process.env.GOOGLE_CLIENT_ID
    });

    const payload = ticket.getPayload();
    if (!payload || !payload.email) {
      return res.status(401).json({ success: false, message: 'Invalid Google credential payload.' });
    }

    const cleanEmail = normalizeEmail(payload.email);
    if (!payload.email_verified) {
      logger.warn({ traceId: req.id, email: cleanEmail }, 'Admin Google Phase One failed: Email not verified');
      return res.status(401).json({
        success: false,
        message: 'Google account email is not verified.'
      });
    }

    const admin = await dbRetry(() => Admin.findOne({ where: { email: cleanEmail } }));

    if (!admin) {
      logger.warn({ traceId: req.id, email: cleanEmail }, 'Admin Google Phase One: Admin record not found');
      return res.status(403).json({
        success: false,
        message: '🚫 Access Denied: Admin record not found for this email in the Admin registry.'
      });
    }

    if (!admin.isApproved) {
      logger.warn({ traceId: req.id, email: cleanEmail }, 'Admin Google Phase One: Admin not approved');
      return res.status(403).json({
        success: false,
        message: '🚫 Access Denied: Admin account is pending approval.'
      });
    }

    if (admin.status !== 'active') {
      logger.warn({ traceId: req.id, email: cleanEmail, status: admin.status }, 'Admin Google Phase One: Admin account not active');
      return res.status(403).json({
        success: false,
        message: `🚫 Access Denied: Admin account status is '${admin.status}'.`
      });
    }

    // Signed with isolated Phase-2 secret so it cannot be used as a normal admin Bearer token
    const tempAdminToken = jwt.sign(
      { id: admin.id, email: admin.email, role: admin.role, purpose: 'ADMIN_PHASE2_TEMP' },
      getAdminPhase2Secret(),
      { expiresIn: '10m' }
    );

    logger.info({ traceId: req.id, adminId: admin.id }, 'Admin Google Phase One successful, issued temp token');

    return res.json({
      success: true,
      tempAdminToken,
      message: 'Proceed to master password verification.'
    });
  } catch (error) {
    logger.error({ traceId: req.id, error: error.message }, 'Admin Google Phase One Error');
    return res.status(500).json({
      success: false,
      message: 'Admin Google authentication failed.',
      ...(!isProduction ? { error: error.message } : {})
    });
  }
};

// ============================================================
// 5. ADMIN ZERO-TRUST AUTH (Phase 2: Master Password Verification)
// ============================================================
exports.adminMasterPasswordPhaseTwo = async (req, res) => {
  const { tempToken, masterPassword } = req.body || {};

  if (!tempToken || !masterPassword) {
    return res.status(400).json({
      success: false,
      message: 'Temporary token and master password are required.'
    });
  }

  try {
    const decoded = jwt.verify(String(tempToken), getAdminPhase2Secret());
    if (!decoded || decoded.purpose !== 'ADMIN_PHASE2_TEMP' || !decoded.id) {
      return res.status(403).json({
        success: false,
        message: 'Invalid temporary session token.'
      });
    }

    const admin = await dbRetry(() => Admin.findByPk(decoded.id));

    if (!admin) {
      logger.warn({ traceId: req.id, adminId: decoded.id }, 'Admin Phase 2: Admin not found');
      return res.status(403).json({ success: false, message: '🚫 Access Denied: Admin record not found.' });
    }

    if (!admin.isApproved) {
      logger.warn({ traceId: req.id, adminId: decoded.id }, 'Admin Phase 2: Admin not approved');
      return res.status(403).json({ success: false, message: '🚫 Access Denied: Admin account is not approved.' });
    }

    if (admin.status !== 'active') {
      logger.warn({ traceId: req.id, adminId: decoded.id, status: admin.status }, 'Admin Phase 2: Admin status not active');
      return res.status(403).json({
        success: false,
        message: `🚫 Access Denied: Admin account status is '${admin.status}'.`
      });
    }

    if (!admin.masterPassword) {
      return res.status(403).json({ success: false, message: 'Admin master password is not configured.' });
    }

    const isMatch = await bcrypt.compare(String(masterPassword), admin.masterPassword);
    if (!isMatch) {
      logger.warn({ traceId: req.id, adminId: admin.id }, 'Master password verification failed');
      return res.status(401).json({ success: false, message: 'Invalid master password.' });
    }

    const accessToken = generateToken(admin, JWT_ACCESS_EXPIRY);
    const refreshTokenVal = await generateOpaqueRefreshToken(
      null,
      admin.id,
      'ADMIN',
      safeUserAgent(req)
    );

    res.cookie(ADMIN_REFRESH_COOKIE, refreshTokenVal, getCookieOptions(req));

    logger.info({ traceId: req.id, adminId: admin.id }, 'Admin authenticated successfully via 2-step verification');

    return res.json({
      success: true,
      message: 'Admin authentication successful!',
      token: accessToken,
      accessToken,
      refreshToken: refreshTokenVal,
      admin: {
        id: admin.id,
        name: admin.name,
        email: admin.email,
        role: admin.role,
        status: admin.status,
        isApproved: admin.isApproved
      },
      user: {
        id: admin.id,
        fullName: admin.name,
        email: admin.email,
        role: admin.role,
        status: admin.status,
        isApproved: admin.isApproved
      }
    });
  } catch (error) {
    logger.error({ traceId: req.id, error: error.message }, 'Admin Master Password Verification Error');
    return res.status(403).json({
      success: false,
      message: 'Invalid or expired temporary session token.',
      ...(!isProduction ? { error: error.message } : {})
    });
  }
};

// ============================================================
// 6. ADMIN DIRECT LOGIN (Email & Password)
// ============================================================
exports.adminLogin = async (req, res) => {
  const { loginId, password } = req.body || {};
  const cleanEmail = normalizeEmail(loginId);

  if (!cleanEmail || !password) {
    return res.status(400).json({
      success: false,
      message: 'Login ID and password are required.'
    });
  }

  try {
    const admin = await dbRetry(() => Admin.findOne({ where: { email: cleanEmail } }));

    if (!admin) {
      logger.warn({ traceId: req.id, loginId: cleanEmail }, 'Admin login failed: Admin not found');
      return res.status(401).json({ success: false, message: 'Invalid credentials.' });
    }

    if (!admin.isApproved || admin.status !== 'active') {
      logger.warn({ traceId: req.id, adminId: admin.id }, 'Admin login failed: Account not active or approved');
      return res.status(403).json({
        success: false,
        message: '🚫 Access Denied: Admin account not active or approved.'
      });
    }

    if (!admin.masterPassword) {
      return res.status(401).json({ success: false, message: 'Invalid credentials.' });
    }

    const isMatch = await bcrypt.compare(String(password), admin.masterPassword);
    if (!isMatch) {
      logger.warn({ traceId: req.id, adminId: admin.id }, 'Admin login failed: Invalid password');
      return res.status(401).json({ success: false, message: 'Invalid credentials.' });
    }

    const accessToken = generateToken(admin, JWT_ACCESS_EXPIRY);
    const refreshTokenVal = await generateOpaqueRefreshToken(
      null,
      admin.id,
      'ADMIN',
      safeUserAgent(req)
    );

    res.cookie(ADMIN_REFRESH_COOKIE, refreshTokenVal, getCookieOptions(req));

    logger.info({ traceId: req.id, adminId: admin.id }, 'Admin logged in successfully via direct credentials');

    return res.json({
      success: true,
      message: 'Admin login successful!',
      token: accessToken,
      accessToken,
      refreshToken: refreshTokenVal,
      user: {
        id: admin.id,
        fullName: admin.name,
        email: admin.email,
        role: admin.role,
        status: admin.status,
        isApproved: admin.isApproved
      }
    });
  } catch (error) {
    logger.error({ traceId: req.id, error: error.message }, 'Admin Direct Login Error');
    return res.status(500).json({
      success: false,
      message: 'Internal server error during login.',
      ...(!isProduction ? { error: error.message } : {})
    });
  }
};