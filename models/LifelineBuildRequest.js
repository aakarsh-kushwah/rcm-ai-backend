'use strict';

module.exports = (sequelize, DataTypes) => {
  const LifelineBuildRequest = sequelize.define(
    'LifelineBuildRequest',
    {
      id: {
        type: DataTypes.BIGINT.UNSIGNED,
        autoIncrement: true,
        primaryKey: true,
        allowNull: false
      },
      buyer_id: {
        type: DataTypes.BIGINT.UNSIGNED,
        allowNull: false
      },
      associate_name: {
        type: DataTypes.STRING(120),
        allowNull: true
      },
      user_id: {
        type: DataTypes.BIGINT.UNSIGNED,
        allowNull: true
      },
      user_email: {
        type: DataTypes.STRING(150),
        allowNull: false
      },
      encrypted_password: {
        type: DataTypes.TEXT,
        allowNull: true,
        comment: 'AES-256-GCM encrypted RCM password; wiped to NULL once READY'
      },
      status: {
        type: DataTypes.ENUM('PENDING_BUILD', 'BUILDING', 'READY', 'FAILED'),
        allowNull: false,
        defaultValue: 'PENDING_BUILD'
      },
      notes: {
        type: DataTypes.TEXT,
        allowNull: true
      },
      requested_at: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW
      },
      completed_at: {
        type: DataTypes.DATE,
        allowNull: true
      },
      notified_at: {
        type: DataTypes.DATE,
        allowNull: true
      }
    },
    {
      tableName: process.env.LIFELINE_BUILD_REQUESTS_TABLE || 'lifeline_build_requests',
      timestamps: false,
      charset: 'utf8mb4',
      collate: 'utf8mb4_unicode_ci',
      indexes: [
        { unique: true, name: 'uniq_lifeline_req_buyer', fields: ['buyer_id'] },
        { name: 'idx_lifeline_req_status_requested', fields: ['status', 'requested_at'] },
        { name: 'idx_lifeline_req_user_id', fields: ['user_id'] }
      ]
    }
  );

  LifelineBuildRequest.prototype.toJSON = function toJSON() {
    const values = { ...this.get() };
    delete values.encrypted_password;
    return values;
  };

  LifelineBuildRequest.stripSecrets = (row) => {
    if (!row || typeof row !== 'object') return row;
    const copy = { ...row };
    delete copy.encrypted_password;
    return copy;
  };

  return LifelineBuildRequest;
};