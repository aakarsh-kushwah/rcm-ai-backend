'use strict';

module.exports = (sequelize, DataTypes) => {
  const DownlineNode = sequelize.define(
    'DownlineNode',
    {
      buyer_id: {
        type: DataTypes.BIGINT,
        primaryKey: true,
        allowNull: false
      },
      root_buyer_id: {
        type: DataTypes.BIGINT,
        allowNull: true
      },
      upline_id: {
        type: DataTypes.BIGINT,
        allowNull: true
      },
      parent_id: {
        type: DataTypes.BIGINT,
        allowNull: true
      },
      name: {
        type: DataTypes.STRING(100),
        allowNull: false
      },
      current_pv: {
        type: DataTypes.DECIMAL(14, 2),
        allowNull: false,
        defaultValue: 0.00
      },
      self_pv: {
        type: DataTypes.DECIMAL(14, 2),
        allowNull: true,
        defaultValue: 0.00
      },
      total_group_pv: {
        type: DataTypes.DECIMAL(14, 2),
        allowNull: true,
        defaultValue: 0.00
      },
      purchase_amt: {
        type: DataTypes.DECIMAL(10, 2),
        allowNull: false,
        defaultValue: 0.00
      },
      self_repurchase_amt: {
        type: DataTypes.DECIMAL(14, 2),
        allowNull: true,
        defaultValue: 0.00
      },
      repurchase_amt: {
        type: DataTypes.DECIMAL(14, 2),
        allowNull: true,
        defaultValue: 0.00
      },
      kyc_status: {
        type: DataTypes.STRING(50),
        allowNull: true,
        defaultValue: 'KYC OK'
      },
      leg_type: {
        type: DataTypes.STRING(10),
        allowNull: true
      },
      status: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1,
        comment: '1 = ACTIVE, 0 = TERMINATED'
      },
      level: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1
      },
      children_count: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 0
      },
      lft: {
        type: DataTypes.BIGINT,
        allowNull: true
      },
      rgt: {
        type: DataTypes.BIGINT,
        allowNull: true
      },
      lineage: {
        type: DataTypes.TEXT,
        allowNull: true
      },
      lineage_path: {
        type: DataTypes.TEXT,
        allowNull: true
      },
      is_baseline: {
        type: DataTypes.INTEGER,
        allowNull: false,
        defaultValue: 1
      },
      last_synced_at: {
        type: DataTypes.DATE,
        allowNull: true
      }
    },
    {
      tableName: 'rcm_downline_nodes',
      timestamps: false,
      charset: 'utf8mb4',
      collate: 'utf8mb4_unicode_ci',
      indexes: [
        { name: 'idx_parent_id', fields: ['parent_id'] },
        { name: 'idx_root_buyer_id', fields: ['root_buyer_id'] },
        { name: 'idx_lft_rgt', fields: ['lft', 'rgt'] },
        { name: 'idx_leg_type', fields: ['leg_type'] },
        { name: 'idx_name_status', fields: ['name', 'status'] },
        { name: 'idx_current_pv', fields: ['current_pv'] },
        { name: 'idx_status', fields: ['status'] },
        { name: 'idx_level', fields: ['level'] },
        { name: 'idx_last_synced_at', fields: ['last_synced_at'] }
      ]
    }
  );

  return DownlineNode;
};