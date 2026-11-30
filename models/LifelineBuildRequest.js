'use strict';

module.exports = (sequelize, DataTypes) => {
  const LifelineBuildRequest = sequelize.define(
    'LifelineBuildRequest',
    {
      id: {
        type: DataTypes.BIGINT,
        autoIncrement: true,
        primaryKey: true,
        allowNull: false
      },
      buyer_id: {
        type: DataTypes.BIGINT,
        allowNull: false,
        unique: true
      },
      associate_name: {
        type: DataTypes.STRING(120),
        allowNull: true
      },
      user_id: {
        type: DataTypes.BIGINT,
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
      tableName: 'lifeline_build_requests',
      timestamps: false,
      charset: 'utf8mb4',
      collate: 'utf8mb4_unicode_ci',
      indexes: [
        { unique: true, name: 'uniq_lifeline_req_buyer', fields: ['buyer_id'] },
        { name: 'idx_lifeline_req_status', fields: ['status'] },
        { name: 'idx_lifeline_req_requested_at', fields: ['requested_at'] }
      ]
    }
  );

  return LifelineBuildRequest;
};