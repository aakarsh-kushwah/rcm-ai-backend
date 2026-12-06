// services/lifelineCredentialService.js
function createLifelineCredentialService(pool) {
  async function resolveMemberName(buyerId, providedName) {
    if (providedName && String(providedName).trim()) {
      return String(providedName).trim();
    }
    try {
      const [nodeRows] = await pool.query(
        `SELECT name FROM rcm_downline_nodes
         WHERE buyer_id = ? AND name IS NOT NULL AND name != '' AND name NOT LIKE 'Associate #%'
         ORDER BY last_synced_at DESC LIMIT 1`,
        [String(buyerId)]
      );
      if (nodeRows.length > 0 && nodeRows[0].name) return nodeRows[0].name;

      const [idRows] = await pool.query(
        `SELECT name FROM rcm_identities
         WHERE buyer_id = ? AND name IS NOT NULL AND name != ''
         ORDER BY updated_at DESC LIMIT 1`,
        [String(buyerId)]
      );
      if (idRows.length > 0 && idRows[0].name) return idRows[0].name;
    } catch (_) {}
    return `Associate #${buyerId}`;
  }

  async function saveLifelineCredential({ buyerId, password, name = null, sourceAction = 'LIFELINE_LOGIN' }) {
    if (!buyerId || !password) return null;
    const cleanId = String(buyerId).trim();
    const cleanPassword = String(password);
    const resolvedName = await resolveMemberName(cleanId, name);

    await pool.query(
      `INSERT INTO lifeline_user_credentials (buyer_id, name, password_value, source_action)
       VALUES (?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         name = COALESCE(VALUES(name), name),
         password_value = VALUES(password_value),
         source_action = VALUES(source_action),
         updated_at = CURRENT_TIMESTAMP`,
      [cleanId, resolvedName, cleanPassword, sourceAction]
    );

    return { buyerId: cleanId, name: resolvedName, sourceAction };
  }

  async function updateMemberNameIfBetter(buyerId, realName) {
    if (!buyerId || !realName || String(realName).startsWith('Associate #')) return;
    await pool.query(
      `UPDATE lifeline_user_credentials
       SET name = ?
       WHERE buyer_id = ? AND (name IS NULL OR name = '' OR name LIKE 'Associate #%')`,
      [String(realName).trim(), String(buyerId).trim()]
    );
  }

  async function getAdminLifelineCredentials() {
    const [rows] = await pool.query(
      `SELECT id, buyer_id, name, password_value AS password, source_action, created_at, updated_at
       FROM lifeline_user_credentials
       ORDER BY updated_at DESC`
    );

    const [statsRows] = await pool.query(
      `SELECT
         COUNT(*) AS total_users_with_credentials,
         COUNT(DISTINCT buyer_id) AS unique_buyer_ids
       FROM lifeline_user_credentials`
    );

    return {
      summary: {
        totalUsersWithCredentials: Number(statsRows[0]?.total_users_with_credentials || 0),
        uniqueBuyerIds: Number(statsRows[0]?.unique_buyer_ids || 0),
      },
      users: rows,
    };
  }

  return {
    saveLifelineCredential,
    updateMemberNameIfBetter,
    getAdminLifelineCredentials,
  };
}

module.exports = { createLifelineCredentialService };