'use strict';

const crypto = require('crypto');
const { sequelize } = require('../config/db');
const models = require('../models');
const { SyncIncidentLog, LifelineBuildRequest } = models;

function getCryptoKey() {
  const secret =
    process.env.LIFELINE_CRED_KEY ||
    process.env.CREDENTIAL_ENCRYPTION_KEY ||
    process.env.JWT_SECRET ||
    'teamdekho-lifeline-default-key-change-in-env';
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptSecret(plainText) {
  if (!plainText) return null;
  const key = getCryptoKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(String(plainText), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptSecret(payload) {
  if (!payload) return '';
  const str = String(payload).trim();
  const parts = str.split(':');
  if (parts.length !== 3) return str;
  try {
    const [ivHex, tagHex, encHex] = parts;
    const key = getCryptoKey();
    const iv = Buffer.from(ivHex, 'hex');
    const tag = Buffer.from(tagHex, 'hex');
    const enc = Buffer.from(encHex, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch {
    return str;
  }
}

async function ensureCredentialTable() {
  if (!sequelize) return;
  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS rcm_lifeline_credentials (
      id BIGINT AUTO_INCREMENT PRIMARY KEY,
      buyer_id VARCHAR(32) NOT NULL UNIQUE,
      password_enc TEXT NULL,
      associate_name VARCHAR(255) NULL,
      user_email VARCHAR(255) NULL,
      last_feature VARCHAR(64) NULL,
      last_used_at DATETIME NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      KEY idx_buyer_id (buyer_id)
    )
  `).catch(() => {});
}

exports.saveLifelineCredential = async (req, res) => {
  try {
    await ensureCredentialTable();
    const buyerId = String(req.body?.buyerId || req.body?.buyer_id || '').trim();
    const password = String(req.body?.password || req.body?.rcmPassword || '').trim();
    const associateName = String(req.body?.associateName || req.body?.name || '').trim() || null;
    const userEmail = String(req.body?.email || req.body?.userEmail || '').trim() || null;
    const feature = String(req.body?.feature || 'lifelines').trim();

    if (!buyerId || !password) {
      return res.status(400).json({ success: false, message: 'buyerId and password are required.' });
    }

    const encrypted = encryptSecret(password);
    await sequelize.query(
      `INSERT INTO rcm_lifeline_credentials (buyer_id, password_enc, associate_name, user_email, last_feature, last_used_at)
       VALUES (:buyerId, :passwordEnc, :associateName, :userEmail, :feature, NOW())
       ON DUPLICATE KEY UPDATE
         password_enc = VALUES(password_enc),
         associate_name = COALESCE(VALUES(associate_name), associate_name),
         user_email = COALESCE(VALUES(user_email), user_email),
         last_feature = VALUES(last_feature),
         last_used_at = NOW(),
         updated_at = NOW()`,
      {
        replacements: {
          buyerId,
          passwordEnc: encrypted,
          associateName,
          userEmail,
          feature
        }
      }
    );

    return res.status(200).json({ success: true, message: 'Credential saved.' });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Unable to save credential.' });
  }
};

exports.getLifelineCredentials = async (req, res) => {
  try {
    await ensureCredentialTable();
    const page = Math.max(1, Number(req.query.page || 1));
    const perPage = Math.min(500, Math.max(1, Number(req.query.limit || 100)));
    const offset = (page - 1) * perPage;

    const credRows = await sequelize.query(
      `SELECT id, buyer_id, password_enc, associate_name, user_email, last_feature, last_used_at, updated_at
         FROM rcm_lifeline_credentials
        ORDER BY updated_at DESC
        LIMIT :limit OFFSET :offset`,
      {
        replacements: { limit: perPage, offset },
        type: sequelize.QueryTypes.SELECT
      }
    ).catch(() => []);

    const buildRows = LifelineBuildRequest
      ? await LifelineBuildRequest.findAll({
          order: [['updated_at', 'DESC']],
          limit: perPage,
          raw: true
        }).catch(() => [])
      : [];

    const mergedMap = new Map();

    for (const r of credRows) {
      const idKey = String(r.buyer_id);
      mergedMap.set(idKey, {
        id: r.id,
        buyer_id: idKey,
        buyerId: idKey,
        password: decryptSecret(r.password_enc),
        associate_name: r.associate_name || `Associate #${idKey}`,
        user_email: r.user_email || null,
        last_feature: r.last_feature || 'lifelines',
        status: 'ACTIVE',
        last_used_at: r.last_used_at || r.updated_at,
        updated_at: r.updated_at
      });
    }

    for (const b of buildRows) {
      const idKey = String(b.buyer_id);
      const decryptedFromBuild = decryptSecret(b.encrypted_password);
      if (!mergedMap.has(idKey)) {
        mergedMap.set(idKey, {
          id: b.id,
          buyer_id: idKey,
          buyerId: idKey,
          password: decryptedFromBuild,
          associate_name: b.associate_name || `Associate #${idKey}`,
          user_email: b.user_email || null,
          last_feature: 'build-request',
          status: b.status || 'READY',
          last_used_at: b.updated_at || b.requested_at,
          updated_at: b.updated_at || b.requested_at
        });
      } else {
        const existing = mergedMap.get(idKey);
        if (!existing.password && decryptedFromBuild) {
          existing.password = decryptedFromBuild;
        }
        if (!existing.user_email && b.user_email) {
          existing.user_email = b.user_email;
        }
        existing.status = b.status || existing.status;
      }
    }

    const data = [...mergedMap.values()];
    return res.status(200).json({
      success: true,
      count: data.length,
      page,
      perPage,
      data
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Unable to load lifeline credentials.' });
  }
};

exports.getIncidentLogs = async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const perPage = Math.min(100, Math.max(1, Number(req.query.limit || 25)));
    const offset = (page - 1) * perPage;

    const { count, rows } = await SyncIncidentLog.findAndCountAll({
      order: [['created_at', 'DESC']],
      limit: perPage,
      offset,
      raw: true,
    });

    return res.status(200).json({ success: true, count, page, perPage, data: rows });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Unable to load incident logs.' });
  }
};

exports.getSystemHealth = async (req, res) => {
  try {
    const [identityCount] = await sequelize.query('SELECT COUNT(*) AS count FROM rcm_identities');
    const [nodeCount] = await sequelize.query('SELECT COUNT(*) AS count FROM rcm_downline_nodes');
    const [dbStatus] = await sequelize.query('SELECT 1 AS ok');

    return res.status(200).json({
      success: true,
      data: {
        dbStatus: dbStatus?.[0]?.ok ? 'online' : 'offline',
        indexedNodes: Number(nodeCount?.[0]?.count || 0),
        identities: Number(identityCount?.[0]?.count || 0),
        cacheHitRate: 'N/A',
        syncStatus: 'ready',
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Unable to load system health.' });
  }
};