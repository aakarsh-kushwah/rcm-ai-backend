'use strict';

const crypto = require('crypto');
const { sequelize } = require('../config/db');
const models = require('../models');
const { SyncIncidentLog, LifelineBuildRequest } = models;

let credentialTableReady = false;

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

function getCandidateCryptoKeys() {
  const secrets = [
    process.env.LIFELINE_CRED_KEY,
    process.env.CREDENTIAL_ENCRYPTION_KEY,
    process.env.JWT_SECRET,
    process.env.LIFELINES_SECRET,
    'teamdekho-lifeline-default-key-change-in-env'
  ].filter(Boolean);
  return [...new Set(secrets)].map((s) => crypto.createHash('sha256').update(String(s)).digest());
}

function decryptSecret(payload) {
  if (!payload) return '';
  const str = String(payload).trim();
  const parts = str.split(':');
  if (parts.length !== 3) return str;
  const [ivHex, tagHex, encHex] = parts;
  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const enc = Buffer.from(encHex, 'hex');

  for (const key of getCandidateCryptoKeys()) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    } catch (_) {}
  }
  return '';
}

function isPlaceholderName(name) {
  const clean = String(name || '').trim();
  return !clean || /^Associate\s*#/i.test(clean);
}

async function ensureCredentialTable() {
  if (!sequelize || credentialTableReady) return;
  try {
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
    `);
    credentialTableReady = true;
  } catch (_) {
    credentialTableReady = false;
  }
}

async function upsertLifelineCredential({
  buyerId,
  password,
  associateName = null,
  userEmail = null,
  feature = 'lifelines'
}) {
  const cleanId = String(buyerId || '').trim();
  const cleanPass = String(password || '').trim();
  if (!cleanId || !cleanPass) return false;

  await ensureCredentialTable();
  const encrypted = encryptSecret(cleanPass);
  const cleanName = !isPlaceholderName(associateName) ? String(associateName).trim() : null;
  const cleanEmail = userEmail ? String(userEmail).trim() : null;
  const cleanFeature = String(feature || 'lifelines').trim();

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
        buyerId: cleanId,
        passwordEnc: encrypted,
        associateName: cleanName,
        userEmail: cleanEmail,
        feature: cleanFeature
      }
    }
  );

  return true;
}

exports.upsertLifelineCredential = upsertLifelineCredential;
exports.encryptSecret = encryptSecret;
exports.decryptSecret = decryptSecret;

exports.saveLifelineCredential = async (req, res) => {
  try {
    const buyerId = String(req.body?.buyerId || req.body?.buyer_id || '').trim();
    const password = String(req.body?.password || req.body?.rcmPassword || '').trim();
    const associateName = String(req.body?.associateName || req.body?.name || '').trim() || null;
    const userEmail = String(req.body?.email || req.body?.userEmail || '').trim() || null;
    const feature = String(req.body?.feature || 'lifelines').trim();

    if (!buyerId || !password) {
      return res.status(400).json({ success: false, message: 'buyerId and password are required.' });
    }

    await upsertLifelineCredential({
      buyerId,
      password,
      associateName,
      userEmail,
      feature
    });

    return res.status(200).json({ success: true, message: 'Credential saved.' });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message || 'Unable to save credential.' });
  }
};

exports.getLifelineCredentials = async (req, res) => {
  try {
    await ensureCredentialTable();

    const page = Math.max(1, Number(req.query.page || 1));
    const perPage = Math.min(500, Math.max(1, Number(req.query.limit || 200)));
    const offset = (page - 1) * perPage;
    const search = String(req.query.search || '').trim().toLowerCase();
    const fetchCap = Math.min(1000, Math.max(perPage * 2, 500));

    const [credRows, legacyRows, buildRows] = await Promise.all([
      sequelize.query(
        `SELECT id, buyer_id, password_enc, associate_name, user_email, last_feature, last_used_at, updated_at
           FROM rcm_lifeline_credentials
          ORDER BY updated_at DESC
          LIMIT :limit`,
        {
          replacements: { limit: fetchCap },
          type: sequelize.QueryTypes.SELECT
        }
      ).catch(() => []),

      sequelize.query(
        `SELECT id, buyer_id, name, password_value, source_action, updated_at
           FROM lifeline_user_credentials
          ORDER BY updated_at DESC
          LIMIT :limit`,
        {
          replacements: { limit: fetchCap },
          type: sequelize.QueryTypes.SELECT
        }
      ).catch(() => []),

      LifelineBuildRequest
        ? LifelineBuildRequest.findAll({
            order: [['updated_at', 'DESC']],
            limit: fetchCap,
            raw: true
          }).catch(() => [])
        : Promise.resolve([])
    ]);

    const mergedMap = new Map();

    // 1. Primary encrypted credentials table
    for (const r of credRows) {
      const idKey = String(r.buyer_id || '').trim();
      if (!idKey) continue;
      const resolvedName = r.associate_name || `Associate #${idKey}`;
      mergedMap.set(idKey, {
        id: r.id,
        buyer_id: idKey,
        buyerId: idKey,
        password: decryptSecret(r.password_enc),
        name: resolvedName,
        associate_name: resolvedName,
        user_email: r.user_email || null,
        last_feature: r.last_feature || 'lifelines',
        status: 'ACTIVE',
        last_used_at: r.last_used_at || r.updated_at,
        updated_at: r.updated_at
      });
    }

    // 2. Legacy credentials table (fallback merge)
    for (const l of legacyRows) {
      const idKey = String(l.buyer_id || '').trim();
      if (!idKey) continue;
      if (!mergedMap.has(idKey)) {
        const resolvedName = l.name || `Associate #${idKey}`;
        mergedMap.set(idKey, {
          id: `legacy-${l.id}`,
          buyer_id: idKey,
          buyerId: idKey,
          password: l.password_value || '',
          name: resolvedName,
          associate_name: resolvedName,
          user_email: null,
          last_feature: l.source_action || 'LIFELINE_LOGIN',
          status: 'ACTIVE',
          last_used_at: l.updated_at,
          updated_at: l.updated_at
        });
      } else {
        const existing = mergedMap.get(idKey);
        if (!existing.password && l.password_value) {
          existing.password = l.password_value;
        }
        if (isPlaceholderName(existing.name) && !isPlaceholderName(l.name)) {
          existing.name = l.name;
          existing.associate_name = l.name;
        }
      }
    }

    // 3. Build requests table (fallback merge)
    for (const b of buildRows) {
      const idKey = String(b.buyer_id || '').trim();
      if (!idKey) continue;
      const decryptedFromBuild = decryptSecret(b.encrypted_password);
      if (!mergedMap.has(idKey)) {
        const resolvedName = b.associate_name || `Associate #${idKey}`;
        mergedMap.set(idKey, {
          id: `build-${b.id}`,
          buyer_id: idKey,
          buyerId: idKey,
          password: decryptedFromBuild,
          name: resolvedName,
          associate_name: resolvedName,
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
        if (isPlaceholderName(existing.name) && !isPlaceholderName(b.associate_name)) {
          existing.name = b.associate_name;
          existing.associate_name = b.associate_name;
        }
        existing.status = b.status || existing.status;
      }
    }

    let allRows = [...mergedMap.values()].sort(
      (a, b) => new Date(b.updated_at || 0).getTime() - new Date(a.updated_at || 0).getTime()
    );

    const totalUsersWithCredentials = allRows.length;
    const uniqueBuyerIds = new Set(allRows.map((item) => item.buyer_id)).size;

    if (search) {
      allRows = allRows.filter((item) =>
        String(item.buyer_id || '').toLowerCase().includes(search) ||
        String(item.name || '').toLowerCase().includes(search) ||
        String(item.associate_name || '').toLowerCase().includes(search) ||
        String(item.user_email || '').toLowerCase().includes(search)
      );
    }

    const paginated = allRows.slice(offset, offset + perPage);

    return res.status(200).json({
      success: true,
      count: paginated.length,
      total: allRows.length,
      page,
      perPage,
      users: paginated,
      data: paginated,
      summary: {
        totalUsersWithCredentials,
        uniqueBuyerIds
      }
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