'use strict';

/**
 * @file config/firebase.js
 * @description TITAN FIREBASE CONNECTOR (Universal & High-Scale Resilient Loader)
 *  - Supports FIREBASE_SERVICE_ACCOUNT (JSON / Base64 JSON) & individual .env variables
 *  - Non-fatal init so API & Lifeline tree continue operating even if Firebase env is absent
 */

const admin = require('firebase-admin');
require('dotenv').config();

const formatPrivateKey = (key) => {
  if (!key || typeof key !== 'string') return undefined;

  let cleaned = key.trim();

  // Strip outer single or double quotes if present
  if (
    (cleaned.startsWith('"') && cleaned.endsWith('"')) ||
    (cleaned.startsWith("'") && cleaned.endsWith("'"))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }

  // Normalize Windows CR and literal \n escape sequences
  cleaned = cleaned.replace(/\r/g, '').replace(/\\n/g, '\n').trim();

  if (!cleaned) return undefined;

  if (!cleaned.includes('-----BEGIN PRIVATE KEY-----')) {
    cleaned = `-----BEGIN PRIVATE KEY-----\n${cleaned}`;
  }
  if (!cleaned.includes('-----END PRIVATE KEY-----')) {
    cleaned = `${cleaned}\n-----END PRIVATE KEY-----`;
  }

  return cleaned.trim();
};

const parseServiceAccountFromEnv = () => {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT;
  const rawB64 = process.env.FIREBASE_SERVICE_ACCOUNT_B64;

  if (rawJson && String(rawJson).trim()) {
    try {
      const parsed = JSON.parse(String(rawJson).trim());
      if (parsed && typeof parsed === 'object') {
        console.log('🔑 [TITAN FIREBASE]: Loaded via FIREBASE_SERVICE_ACCOUNT JSON.');
        return parsed;
      }
    } catch (parseError) {
      console.error('❌ [TITAN FIREBASE]: FIREBASE_SERVICE_ACCOUNT JSON parse failed:', parseError.message);
    }
  }

  if (rawB64 && String(rawB64).trim()) {
    try {
      const decoded = Buffer.from(String(rawB64).trim(), 'base64').toString('utf8');
      const parsed = JSON.parse(decoded);
      if (parsed && typeof parsed === 'object') {
        console.log('🔑 [TITAN FIREBASE]: Loaded via FIREBASE_SERVICE_ACCOUNT_B64.');
        return parsed;
      }
    } catch (b64Error) {
      console.error('❌ [TITAN FIREBASE]: FIREBASE_SERVICE_ACCOUNT_B64 decode/parse failed:', b64Error.message);
    }
  }

  const projectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  const clientEmail = (process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKey = formatPrivateKey(process.env.FIREBASE_PRIVATE_KEY);

  if (projectId && clientEmail && privateKey) {
    console.log('🔑 [TITAN FIREBASE]: Loaded via individual FIREBASE_* env variables.');
    return {
      projectId,
      clientEmail,
      privateKey
    };
  }

  return null;
};

let firebaseReady = admin.apps.length > 0;

if (!admin.apps.length) {
  try {
    console.log('🔌 [TITAN FIREBASE]: Connecting...');

    const serviceAccount = parseServiceAccountFromEnv();

    if (serviceAccount?.private_key && typeof serviceAccount.private_key === 'string') {
      serviceAccount.private_key = formatPrivateKey(serviceAccount.private_key);
    }

    const resolvedProjectId = (
      serviceAccount?.project_id ||
      serviceAccount?.projectId ||
      process.env.FIREBASE_PROJECT_ID ||
      ''
    ).trim();

    const resolvedClientEmail = (
      serviceAccount?.client_email ||
      serviceAccount?.clientEmail ||
      process.env.FIREBASE_CLIENT_EMAIL ||
      ''
    ).trim();

    const resolvedPrivateKey =
      serviceAccount?.privateKey || serviceAccount?.private_key || '';

    if (!resolvedProjectId || !resolvedClientEmail || !resolvedPrivateKey) {
      throw new Error(
        'Incomplete Firebase credentials. Provide valid FIREBASE_SERVICE_ACCOUNT or FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL, and FIREBASE_PRIVATE_KEY.'
      );
    }

    const certPayload = {
      projectId: resolvedProjectId,
      clientEmail: resolvedClientEmail,
      privateKey: resolvedPrivateKey
    };

    const appOptions = {
      credential: admin.credential.cert(certPayload)
    };

    const explicitBucket = (process.env.FIREBASE_STORAGE_BUCKET || '').trim();
    if (explicitBucket) {
      appOptions.storageBucket = explicitBucket;
    } else if (resolvedProjectId) {
      appOptions.storageBucket = `${resolvedProjectId}.appspot.com`;
    }

    admin.initializeApp(appOptions);
    firebaseReady = true;
    console.log('✅ [TITAN FIREBASE]: System Online.');
  } catch (error) {
    firebaseReady = false;
    console.warn('❌ [TITAN FIREBASE INIT FAILED]:', error.message);
  }
}

const getBucket = () => {
  if (!admin.apps.length || !firebaseReady) return null;
  try {
    return admin.storage().bucket();
  } catch (err) {
    console.warn('[TITAN FIREBASE BUCKET WARN]:', err.message);
    return null;
  }
};

const bucket = getBucket();
const isFirebaseReady = () => Boolean(firebaseReady && admin.apps.length > 0);

module.exports = {
  admin,
  bucket,
  getBucket,
  isFirebaseReady
};