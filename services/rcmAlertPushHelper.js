const pushService = require('./pushService');
const { sequelize } = require('../config/db');

const SEP = ' \u2022 ';
const PROFILE_CACHE_TTL_MS = 5 * 60 * 1000;
const BURST_WINDOW_MS = 60 * 1000;
const BURST_MAX_PUSHES = 10;

// RCM Chart thresholds: Star Emerald = 48L/48L, Ruby = 1Cr/1Cr
const STAR_EMERALD_LEG_PV = 4800000;
const RUBY_LEG_PV = 10000000;

const profileCache = new Map();
const burstTracker = new Map();

// Club / PV tag formatter (1500 PV bina kisi club name ke)
const CLUB_PUSH_TIERS = [50000, 25000, 10000, 5000, 2500, 1500];

function getCrossedClubTier(prevPv, newPv) {
  const prev = Math.max(0, Number(prevPv || 0));
  const curr = Math.max(0, Number(newPv || 0));
  if (curr < 1500) return null;
  for (const tier of CLUB_PUSH_TIERS) {
    if (curr >= tier && prev < tier) return tier;
  }
  return null;
}

const CLUB_ICON_MAP = {
  50000: 'https://www.teamdekho.in/crown-club.webp',
  25000: 'https://www.teamdekho.in/star-diamond-club.webp',
  10000: 'https://www.teamdekho.in/super-diamond-club.webp',
  5000: 'https://www.teamdekho.in/diamond-club.webp',
};

const CLUB_IMAGE_MAP = {
  50000: 'https://www.teamdekho.in/rcm_logo.png',
  25000: 'https://www.teamdekho.in/rcm_logo.png',
  10000: 'https://www.teamdekho.in/rcm_logo.png',
  5000:  'https://www.teamdekho.in/rcm_logo.png',
};

function getPvClubTag(pv) {
  const n = Number(pv || 0);
  if (n >= 50000) return { label: 'Crown Club', minTier: 50000, priority: 'HIGH', icon: CLUB_ICON_MAP[50000] };
  if (n >= 25000) return { label: 'Star Diamond Club', minTier: 25000, priority: 'HIGH', icon: CLUB_ICON_MAP[25000] };
  if (n >= 10000) return { label: 'Super Diamond Club', minTier: 10000, priority: 'HIGH', icon: CLUB_ICON_MAP[10000] };
  if (n >= 5000)  return { label: 'Diamond Club', minTier: 5000, priority: 'HIGH', icon: CLUB_ICON_MAP[5000] };
  if (n >= 2500)  return { label: 'Pre-Diamond Club', minTier: 2500, priority: 'MEDIUM', icon: CLUB_ICON_MAP[2500] };
  if (n >= 1500)  return { label: '1500+ PV Club', minTier: 1500, priority: 'MEDIUM', icon: CLUB_ICON_MAP[1500] };
  if (n >= 500)   return { label: '500+ PV', minTier: 500, priority: 'NORMAL', icon: 'https://www.teamdekho.in/icons/maskable-192.png' };
  return null;
}

const ABOVE_STAR_EMERALD_PINS = new Set([
  'RUBY',
  'STAR RUBY',
  'SAPPHIRE',
  'STAR SAPPHIRE',
  'DIAMOND',
  'STAR DIAMOND',
]);

function isEligiblePinForPush(pinLevel) {
  const norm = String(pinLevel || '').trim().toUpperCase();
  if (!norm) return true;
  return !ABOVE_STAR_EMERALD_PINS.has(norm);
}

function evaluateLegsPolicy(legAPv, legBPv) {
  const a = Math.max(0, Number(legAPv || 0));
  const b = Math.max(0, Number(legBPv || 0));
  const minLeg = Math.min(a, b);
  const maxLeg = Math.max(a, b);

  // Ruby or higher (1Cr+ in both legs) => above Star Emerald => mute individual pushes
  if (minLeg >= RUBY_LEG_PV) {
    return { aboveStarEmerald: true, autoFocusLeg: 'NONE' };
  }

  // Unbalanced case: one leg >= 48L (Star Emerald+ power leg) and other leg < 48L
  if (maxLeg >= STAR_EMERALD_LEG_PV && minLeg < STAR_EMERALD_LEG_PV) {
    return { aboveStarEmerald: false, autoFocusLeg: a > b ? 'LEG B' : 'LEG A' };
  }

  return { aboveStarEmerald: false, autoFocusLeg: 'ALL' };
}

function shouldSendForLeg({ leg, focusLeg, pv }) {
  if (!focusLeg || focusLeg === 'ALL') return true;
  if (focusLeg === 'NONE') return false;
  const normLeg = String(leg || '').toUpperCase();
  const normFocus = String(focusLeg || '').toUpperCase();
  if (normLeg && normLeg.includes(normFocus)) return true;
  return Number(pv || 0) >= 25000;
}

function buildShortPushMessage({ buyerName, buyerId, pv, alertType }) {
  const name = String(buyerName || 'Associate').trim();
  const id = String(buyerId || '').trim();
  const pvNum = Math.round(Number(pv || 0));
  const pvFormatted = pvNum.toLocaleString('en-IN');

  if (alertType === 'NEW_JOINING') {
    return {
      title: 'New Joining',
      body: id ? (name + ' - AB ID: ' + id) : name,
    };
  }

  const tag = getPvClubTag(pvNum);
  const title = tag ? tag.label : (pvFormatted + ' PV');
  const line1 = id ? (name + ' - AB ID: ' + id) : name;
  const line2 = pvFormatted + ' PV Done';
  return { title, body: line1 + '\n' + line2 };
}

function allowBurstForOwner(ownerKey) {
  const now = Date.now();
  const arr = (burstTracker.get(ownerKey) || []).filter((t) => now - t < BURST_WINDOW_MS);
  if (arr.length >= BURST_MAX_PUSHES) {
    burstTracker.set(ownerKey, arr);
    return false;
  }
  arr.push(now);
  burstTracker.set(ownerKey, arr);
  return true;
}

async function resolveOwnerPushProfile(ownerId) {
  const key = String(ownerId || '').trim();
  if (!key || !sequelize) return null;

  const cached = profileCache.get(key);
  if (cached && Date.now() - cached.at < PROFILE_CACHE_TTL_MS) {
    return cached.data;
  }

  try {
    let [users] = await sequelize.query(
      'SELECT id, fcm_token FROM users WHERE rcm_buyer_id = :id OR rcm_id = :id ORDER BY (rcm_buyer_id = :id) DESC, updated_at DESC LIMIT 1',
      { replacements: { id: key }, type: sequelize.QueryTypes.SELECT }
    ).then((rows) => [rows]).catch(() => [[]]);

    if (!users || !users.length) {
      const [credRows] = await sequelize.query(
        'SELECT user_email FROM rcm_lifeline_credentials WHERE buyer_id = :id AND user_email IS NOT NULL LIMIT 1',
        { replacements: { id: key }, type: sequelize.QueryTypes.SELECT }
      ).then((rows) => [rows]).catch(() => [[]]);
      const email = credRows && credRows[0] && credRows[0].user_email;
      if (email) {
        [users] = await sequelize.query(
          'SELECT id, fcm_token FROM users WHERE email = :email LIMIT 1',
          { replacements: { email }, type: sequelize.QueryTypes.SELECT }
        ).then((rows) => [rows]).catch(() => [[]]);
      }
    }

    const user = users && users[0] ? users[0] : null;
    const [turnRows] = await sequelize.query(
      'SELECT leg_a_pv, leg_b_pv, total_pv FROM rcm_monthly_turnover_history WHERE buyer_id = :id ORDER BY month_key DESC LIMIT 1',
      { replacements: { id: key }, type: sequelize.QueryTypes.SELECT }
    ).then((rows) => [rows]).catch(() => [[]]);

    const turn = turnRows && turnRows[0] ? turnRows[0] : null;
    const legAPv = Number(turn?.leg_a_pv || 0);
    const legBPv = Number(turn?.leg_b_pv || 0);
    const policy = evaluateLegsPolicy(legAPv, legBPv);

    const data = {
      userId: user ? user.id : null,
      fcmToken: user && user.fcm_token ? String(user.fcm_token).trim() : '',
      legAPv,
      legBPv,
      aboveStarEmerald: policy.aboveStarEmerald,
      focusLeg: policy.autoFocusLeg,
    };
    profileCache.set(key, { at: Date.now(), data });
    return data;
  } catch (err) {
    console.warn('[rcmAlertPushHelper] Profile lookup skipped:', err.message);
    return null;
  }
}

async function sendAlertPushIfEligible({
  userId,
  fcmToken = '',
  ownerPinLevel = '',
  aboveStarEmerald = false,
  focusLeg = 'ALL',
  leg = '',
  buyerName = '',
  buyerId = '',
  pv = 0,
  prevPv = 0,
  alertType = 'NEW_BILL',
}) {
  try {
    if ((!userId && !fcmToken) || !pushService.isFirebaseReady()) {
      return { skipped: true, reason: 'FIREBASE_NOT_READY' };
    }
    if (aboveStarEmerald || !isEligiblePinForPush(ownerPinLevel)) {
      return { skipped: true, reason: 'PIN_ABOVE_STAR_EMERALD' };
    }
    if (!shouldSendForLeg({ leg, focusLeg, pv })) {
      return { skipped: true, reason: 'NON_FOCUS_LEG' };
    }
    if (alertType === 'NEW_JOINING' || alertType === 'REACTIVATED') {
      return { skipped: true, reason: 'IN_APP_ONLY_EVENT' };
    }
    const crossedTier = getCrossedClubTier(prevPv, pv);
    if (!crossedTier) {
      return { skipped: true, reason: 'NO_CLUB_CROSSING' };
    }

    const { title, body } = buildShortPushMessage({ buyerName, buyerId, pv, alertType });
    const clubIcon = (clubInfo && clubInfo.icon) || 'https://www.teamdekho.in/diamond-club.webp';
    const clubBadge = 'https://www.teamdekho.in/teamdekho-badge.png';
    const clubImage = (clubInfo && CLUB_IMAGE_MAP[clubInfo.minTier]) || 'https://www.teamdekho.in/rcm_logo.png';
    const content = {
      title,
      body,
      icon: clubIcon,
      badge: clubBadge,
      imageUrl: clubImage,
      data: {
        type: String(alertType || 'NEW_BILL'),
        buyerId: String(buyerId || ''),
        pv: String(Math.round(Number(pv || 0))),
        icon: clubIcon,
        badge: clubBadge,
        image: clubImage,
        leg: String(leg || ''),
        route: '/lifelines',
      },
    };

    let result = { successCount: 0, failureCount: 0 };
    if (userId) {
      result = await pushService.sendToUser(userId, content);
    }
    if ((!result || result.successCount === 0) && fcmToken) {
      result = await pushService.sendToTokens([fcmToken], content);
    }
    return result;
  } catch (err) {
    console.warn('[rcmAlertPushHelper] Push skipped:', err.message);
    return { skipped: true, error: err.message };
  }
}

async function dispatchAlertPushForRow(saved) {
  if (!saved || !saved.owner_id) return { skipped: true, reason: 'NO_OWNER' };
  if (!pushService.isFirebaseReady()) return { skipped: true, reason: 'FIREBASE_NOT_READY' };

  const ownerKey = String(saved.owner_id);
  const profile = await resolveOwnerPushProfile(ownerKey);
  if (!profile || (!profile.userId && !profile.fcmToken)) {
    return { skipped: true, reason: 'NO_LINKED_USER' };
  }
  if (profile.aboveStarEmerald) {
    return { skipped: true, reason: 'PIN_ABOVE_STAR_EMERALD' };
  }
  if (!shouldSendForLeg({ leg: saved.leg, focusLeg: profile.focusLeg, pv: saved.pv })) {
    return { skipped: true, reason: 'NON_FOCUS_LEG' };
  }
  if (saved.alert_type === 'NEW_JOINING' || saved.alert_type === 'REACTIVATED') {
    return { skipped: true, reason: 'IN_APP_ONLY_EVENT' };
  }
  const crossedTier = getCrossedClubTier(saved.prev_pv, saved.pv);
  if (!crossedTier) {
    return { skipped: true, reason: 'NO_CLUB_CROSSING' };
  }
  if (!allowBurstForOwner(ownerKey)) {
    return { skipped: true, reason: 'BURST_THROTTLED' };
  }

  return sendAlertPushIfEligible({
    userId: profile.userId,
    fcmToken: profile.fcmToken,
    aboveStarEmerald: profile.aboveStarEmerald,
    focusLeg: profile.focusLeg,
    leg: saved.leg,
    buyerName: saved.buyer_name,
    buyerId: saved.buyer_id,
    pv: saved.pv,
    prevPv: saved.prev_pv,
    alertType: saved.alert_type,
  });
}

module.exports = {
  getPvClubTag,
  isEligiblePinForPush,
  evaluateLegsPolicy,
  shouldSendForLeg,
  buildShortPushMessage,
  resolveOwnerPushProfile,
  sendAlertPushIfEligible,
  dispatchAlertPushForRow,
};
