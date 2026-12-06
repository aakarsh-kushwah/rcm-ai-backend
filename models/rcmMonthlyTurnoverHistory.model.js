'use strict';

function toFiniteNumber(val) {
  if (val === null || val === undefined) return 0;
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

module.exports = (sequelize, DataTypes) => {
  const numericCols = [
    'self_pv',
    'leg_a_pv',
    'leg_b_pv',
    'total_group_pv',
    'self_repurchase_amt',
    'total_repurchase_amt',
    'growth_percentage'
  ];

  const attributes = {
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
    year_month: {
      type: DataTypes.STRING(7),
      allowNull: false
    },
    self_pv: {
      type: DataTypes.DECIMAL(16, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    leg_a_pv: {
      type: DataTypes.DECIMAL(16, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    leg_b_pv: {
      type: DataTypes.DECIMAL(16, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    total_group_pv: {
      type: DataTypes.DECIMAL(16, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    self_repurchase_amt: {
      type: DataTypes.DECIMAL(16, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    total_repurchase_amt: {
      type: DataTypes.DECIMAL(16, 2),
      allowNull: false,
      defaultValue: 0.00
    },
    total_members: {
      type: DataTypes.INTEGER.UNSIGNED,
      allowNull: false,
      defaultValue: 0
    },
    active_members: {
      type: DataTypes.INTEGER.UNSIGNED,
      allowNull: false,
      defaultValue: 0
    },
    inactive_members: {
      type: DataTypes.INTEGER.UNSIGNED,
      allowNull: false,
      defaultValue: 0
    },
    new_joinings_count: {
      type: DataTypes.INTEGER.UNSIGNED,
      allowNull: false,
      defaultValue: 0
    },
    growth_percentage: {
      type: DataTypes.DECIMAL(10, 2),
      allowNull: true,
      defaultValue: 0.00
    },
    created_at: {
      type: DataTypes.DATE,
      allowNull: false,
      defaultValue: DataTypes.NOW
    },
    updated_at: {
      type: DataTypes.DATE,
      allowNull: true
    }
  };

  for (const col of numericCols) {
    attributes[col].get = function getDecimalAsNumber() {
      const raw = this.getDataValue(col);
      if (raw === null || raw === undefined) return null;
      return toFiniteNumber(raw);
    };
  }

  const RcmMonthlyTurnoverHistory = sequelize.define(
    'RcmMonthlyTurnoverHistory',
    attributes,
    {
      tableName: process.env.RCM_MONTHLY_TURNOVER_TABLE || 'rcm_monthly_turnover_history',
      timestamps: false,
      charset: 'utf8mb4',
      collate: 'utf8mb4_unicode_ci',
      indexes: [
        {
          unique: true,
          name: 'uniq_buyer_year_month',
          fields: ['buyer_id', 'year_month']
        },
        {
          name: 'idx_year_month',
          fields: ['year_month']
        },
        {
          name: 'idx_month_group_pv',
          fields: ['year_month', 'total_group_pv']
        }
      ],
      hooks: {
        beforeUpdate(instance) {
          instance.setDataValue('updated_at', new Date());
        }
      }
    }
  );

  return RcmMonthlyTurnoverHistory;
};