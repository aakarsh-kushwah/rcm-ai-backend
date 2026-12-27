const { v2: cloudinary } = require('cloudinary');
const { isCloudinaryConfigured } = require('./cloudinaryService');
const { RcmIdentity } = require('../models');
const { Op } = require('sequelize');

const URL_CACHE = new Map(); // buyerId -> { url: string|null, exp: number }
const IN_FLIGHT = new Map(); // buyerId -> Promise<string|null>

const HIT_TTL_MS = 30 * 60 * 1000;
const MISS_TTL_MS = 5 * 60 * 1000;

function isGarbagePhotoUrl(url) {
  if (!url || typeof url !== 'string') return true;
  const s = url.trim();
  if (!s) return true;
  if (s.includes('/_next/static/')) return true;
  if (/\.svg(\?|$)/i.test(s)) return true;
  if (/ecomapi\.rcmworld\.com\/kyc\//i.test(s)) return true;
  return !(/^https?:\/\//i.test(s) || s.startsWith('/api/'));
}

function isS3SignedExpired(url) {
  if (!url || typeof url !== 'string' || !url.includes('X-Amz-Date=')) return false;
  try {
    const u = new URL(url);
    const amzDate = u.searchParams.get('X-Amz-Date');
    const expires = Number(u.searchParams.get('X-Amz-Expires') || 300);
    if (!amzDate || amzDate.length < 15) return false;
    const iso =
      amzDate.slice(0, 4) + '-' + amzDate.slice(4, 6) + '-' + amzDate.slice(6, 8) +
      'T' + amzDate.slice(9, 11) + ':' + amzDate.slice(11, 13) + ':' + amzDate.slice(13, 15) + 'Z';
    const createdAt = Date.parse(iso);
    if (!Number.isFinite(createdAt)) return false;
    return Date.now() >= createdAt + Math.max(0, expires - 15) * 1000;
  } catch {
    return false;
  }
}

function sanitizePhotoUrl(url) {
  if (isGarbagePhotoUrl(url)) return null;
  if (isS3SignedExpired(url)) return null;
  return url.trim();
}

function isPermanentPhotoUrl(url) {
  if (isGarbagePhotoUrl(url)) return false;
  return !url.includes('X-Amz-Signature=');
}

function pickBestPhoto(identity = {}) {
  const list = [
    identity.custom_photo_url,
    identity.profile_photo_url,
    identity.photo_url
  ];
  for (const u of list) {
    if (isPermanentPhotoUrl(u)) return u.trim();
  }
  for (const u of list) {
    const clean = sanitizePhotoUrl(u);
    if (clean) return clean;
  }
  return null;
}

async function saveAvatarToDb(buyerId, permanentUrl) {
  const numId = Number(String(buyerId).replace(/\D/g, ''));
  if (!numId || !permanentUrl || !RcmIdentity) return;
  const attrs = RcmIdentity.rawAttributes || {};
  const payload = {};
  if (attrs.profile_photo_url) payload.profile_photo_url = permanentUrl;
  if (attrs.photo_url) payload.photo_url = permanentUrl;
  if (Object.keys(payload).length === 0) return;

  const [updated] = await RcmIdentity.update(payload, { where: { buyer_id: numId } }).catch(() => [0]);
  if (!updated) {
    await RcmIdentity.upsert({ buyer_id: numId, ...payload }).catch(() => {});
  }
}

async function mirrorAvatarToCloudinary(buyerId, sourceUrl) {
  const id = String(buyerId || '').replace(/\D/g, '');
  if (!id || isGarbagePhotoUrl(sourceUrl)) return null;
  const cleanSrc = sourceUrl.trim();

  if (cleanSrc.includes('res.cloudinary.com')) {
    URL_CACHE.set(id, { url: cleanSrc, exp: Date.now() + HIT_TTL_MS });
    return cleanSrc;
  }
  if (isS3SignedExpired(cleanSrc)) return null;
  if (!isCloudinaryConfigured?.()) return cleanSrc;

  if (IN_FLIGHT.has(id)) return IN_FLIGHT.get(id);

  const job = (async () => {
    try {
      const resp = await fetch(cleanSrc, {
        headers: {
          Referer: 'https://www.rcmworld.com/',
          'User-Agent': 'Mozilla/5.0'
        },
        signal: AbortSignal.timeout(12000)
      });
      if (!resp.ok) return null;
      const ctype = resp.headers.get('content-type') || '';
      if (!ctype.toLowerCase().startsWith('image/')) return null;

      const buf = Buffer.from(await resp.arrayBuffer());
      if (buf.length < 300 || buf.length > 10 * 1024 * 1024) return null;

      const uploaded = await new Promise((resolve, reject) => {
        const stream = cloudinary.uploader.upload_stream(
          {
            folder: 'rcm_avatars',
            public_id: 'ab_' + id,
            overwrite: true,
            resource_type: 'image',
            transformation: [
              { width: 320, height: 320, crop: 'fill', gravity: 'face', quality: 'auto', fetch_format: 'auto' }
            ]
          },
          (err, result) => {
            if (err) return reject(err);
            return resolve(result?.secure_url || null);
          }
        );
        stream.on('error', reject);
        stream.end(buf);
      });

      if (uploaded) {
        URL_CACHE.set(id, { url: uploaded, exp: Date.now() + HIT_TTL_MS });
        await saveAvatarToDb(id, uploaded);
        return uploaded;
      }
      return null;
    } catch (e) {
      console.warn('[AVATAR MIRROR WARN]', id, e.message);
      return null;
    } finally {
      IN_FLIGHT.delete(id);
    }
  })();

  IN_FLIGHT.set(id, job);
  return job;
}

async function fetchLiveAvatarFromSession(buyerId) {
  const numId = Number(buyerId);
  if (!numId) return null;
  try {
    const core = require('./lifelineCore');
    const session = await core.retrieveSessionSafely?.(numId);
    if (!session?.client) return null;

    const r = await session.client.get('https://ecomapi.rcmworld.com/api/user/cart/user-data', { timeout: 8000 });
    const rawUrl = r.data?.data?.user_image || null;
    if (!rawUrl || isGarbagePhotoUrl(rawUrl)) return null;
    return await mirrorAvatarToCloudinary(numId, rawUrl);
  } catch {
    return null;
  }
}

async function resolveAvatarUrl(buyerId) {
  const id = String(buyerId || '').replace(/\D/g, '');
  if (!id) return null;

  const cached = URL_CACHE.get(id);
  if (cached && cached.exp > Date.now()) return cached.url;

  const row = await RcmIdentity.findOne({
    where: { buyer_id: Number(id) },
    attributes: ['buyer_id', 'custom_photo_url', 'profile_photo_url', 'photo_url'],
    raw: true
  }).catch(() => null);

  if (row) {
    const perm = [row.custom_photo_url, row.profile_photo_url, row.photo_url].find(isPermanentPhotoUrl);
    if (perm) {
      URL_CACHE.set(id, { url: perm.trim(), exp: Date.now() + HIT_TTL_MS });
      return perm.trim();
    }
    const freshS3 = [row.profile_photo_url, row.photo_url].find((u) => sanitizePhotoUrl(u));
    if (freshS3) {
      const mirrored = await mirrorAvatarToCloudinary(id, freshS3);
      if (mirrored) return mirrored;
    }
  }

  const live = await fetchLiveAvatarFromSession(id);
  if (live) return live;

  URL_CACHE.set(id, { url: null, exp: Date.now() + MISS_TTL_MS });
  return null;
}

async function serveAvatar(req, res) {
  res.set('Cross-Origin-Resource-Policy', 'cross-origin');
  try {
    const id = String(req.params.buyerId || '').replace(/\D/g, '');
    if (!id) return res.status(404).end();
    const url = await resolveAvatarUrl(id);
    if (!url) {
      res.set('Cache-Control', 'public, max-age=300');
      return res.status(404).end();
    }
    res.set('Cache-Control', 'public, max-age=86400');
    return res.redirect(302, url);
  } catch {
    return res.status(404).end();
  }
}

async function cleanupGarbageAvatars() {
  if (!RcmIdentity) return 0;
  const badWhere = [
    { profile_photo_url: { [Op.like]: '%cartOutlined%' } },
    { photo_url: { [Op.like]: '%cartOutlined%' } },
    { profile_photo_url: { [Op.like]: '%/_next/static/%' } },
    { photo_url: { [Op.like]: '%/_next/static/%' } },
    { profile_photo_url: { [Op.like]: '%ecomapi.rcmworld.com/kyc/%' } },
    { photo_url: { [Op.like]: '%ecomapi.rcmworld.com/kyc/%' } }
  ];
  const [count] = await RcmIdentity.update(
    { profile_photo_url: null, photo_url: null },
    { where: { [Op.or]: badWhere } }
  );
  return count;
}

module.exports = {
  isGarbagePhotoUrl,
  isS3SignedExpired,
  sanitizePhotoUrl,
  isPermanentPhotoUrl,
  pickBestPhoto,
  mirrorAvatarToCloudinary,
  resolveAvatarUrl,
  serveAvatar,
  cleanupGarbageAvatars
};
