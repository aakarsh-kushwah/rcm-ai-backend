'use strict';

module.exports = (sequelize, DataTypes) => {
  const SyncIncidentLog = sequelize.define(
    'SyncIncidentLog',
    {
      id: {
        type: DataTypes.UUID,
        defaultValue: DataTypes.UUIDV4,
        primaryKey: true,
        allowNull: false
      },
      buyer_id: {
        type: DataTypes.BIGINT.UNSIGNED,
        allowNull: true
      },
      error_type: {
        type: DataTypes.STRING(50),
        allowNull: false
      },
      message: {
        type: DataTypes.TEXT,
        allowNull: true
      },
      created_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW
      }
    },
    {
      tableName: process.env.SYNC_INCIDENT_LOGS_TABLE || 'sync_incident_logs',
      timestamps: false,
      charset: 'utf8mb4',
      collate: 'utf8mb4_unicode_ci',
      indexes: [
        { name: 'idx_incident_buyer', fields: ['buyer_id'] },
        { name: 'idx_incident_type_created', fields: ['error_type', 'created_at'] },
        { name: 'idx_incident_created_at', fields: ['created_at'] }
      ]
    }
  );

  SyncIncidentLog.sanitizeMessage = (raw, maxLen = 4000) => {
    if (raw === null || raw === undefined) return null;
    const text = typeof raw === 'string' ? raw : raw?.message || JSON.stringify(raw);
    return String(text).slice(0, maxLen);
  };

  return SyncIncidentLog;
};