'use strict';

function toFiniteNumber(val) {
  if (val === null || val === undefined) return 0;
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

function numericField(defaultValue = 0.0) {
  return {
    type: DataTypes.DECIMAL(14, 2),
    allowNull: false,
    defaultValue,
    get() {
      const raw = this.getDataValue(this.fieldRaw || '');
      return raw === undefined ? toFiniteNumber(defaultValue) : toFiniteNumber(raw);
    }
  };
}

module.exports = (sequelize, DataTypes) => {
  const numericCols = [
    'self_pv',
    'pv',
    'total_group_pv',
    'purchase_amt',
    'self_repurchase_amt',
    'repurchase_amt'
  ];

  const attributes = {
    buyer_id: {
      type: DataTypes.BIGINT.UNSIGNED,
      allowNull: false,
      primaryKey: true
    },
    month_key: {
      type: DataTypes.STRING(7),
      allowNull: false,
      primaryKey: true
    },
    parent_id: {
      type: DataTypes.BIGINT.UNSIGNED,
      allowNull: true
    },
    upline_id: {
      type: DataTypes.BIGINT.UNSIGNED,
      allowNull: true
    },
    name: {
      type: DataTypes.STRING(100),
      allowNull: true
    },
    level: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 1
    },
    self_pv: {
      type: DataTypes.DECIMAL(14, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    pv: {
      type: DataTypes.DECIMAL(14, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    total_group_pv: {
      type: DataTypes.DECIMAL(14, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    purchase_amt: {
      type: DataTypes.DECIMAL(14, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    self_repurchase_amt: {
      type: DataTypes.DECIMAL(14, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    repurchase_amt: {
      type: DataTypes.DECIMAL(14, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    leg_type: {
      type: DataTypes.STRING(10),
      allowNull: true,
      defaultValue: 'A'
    },
    kyc_status: {
      type: DataTypes.STRING(50),
      allowNull: true,
      defaultValue: 'KYC OK'
    },
    curr_pin: {
      type: DataTypes.STRING(60),
      allowNull: true
    },
    highest_pin: {
      type: DataTypes.STRING(60),
      allowNull: true
    },
    status: {
      type: DataTypes.TINYINT(1),
      allowNull: false,
      defaultValue: 1
    },
    is_new_joining: {
      type: DataTypes.TINYINT(1),
      allowNull: false,
      defaultValue: 0
    },
    snapshotted_at: {
      type: DataTypes.DATE,
      allowNull: true
    }
  };

  for (const col of numericCols) {
    attributes[col].get = function getDecimalAsNumber() {
      return toFiniteNumber(this.getDataValue(col));
    };
  }

  const MemberMonthlySnapshot = sequelize.define(
    'MemberMonthlySnapshot',
    attributes,
    {
      tableName: process.env.MEMBER_SNAPSHOT_TABLE || 'rcm_member_monthly_snapshots',
      timestamps: false,
      charset: 'utf8mb4',
      collate: 'utf8mb4_unicode_ci',
      indexes: [
        { name: 'idx_member_snapshot_parent_month', fields: ['month_key', 'parent_id'] },
        { name: 'idx_member_snapshot_upline_month', fields: ['month_key', 'upline_id'] },
        { name: 'idx_member_snapshot_leg', fields: ['month_key', 'leg_type'] },
        { name: 'idx_member_snapshot_joining', fields: ['month_key', 'is_new_joining'] }
      ]
    }
  );

  return MemberMonthlySnapshot;
};