'use strict';

/**
 * @file src/models/User.js
 * @description Titan User Model (High-Scale Edition)
 */

const { DataTypes } = require('sequelize');

module.exports = (sequelize) => {
  const User = sequelize.define(
    'User',
    {
      id: {
        type: DataTypes.BIGINT.UNSIGNED,
        autoIncrement: true,
        primaryKey: true,
      },

      fullName: {
        type: DataTypes.STRING(200),
        allowNull: false,
        field: 'full_name',
      },

      googleId: {
        type: DataTypes.STRING(200),
        allowNull: true,
        unique: true,
        field: 'google_id',
      },

      avatar: {
        type: DataTypes.TEXT,
        allowNull: true,
        field: 'avatar',
      },

      email: {
        type: DataTypes.STRING(200),
        allowNull: false,
        validate: {
          isEmail: true,
        },
      },

      phone: {
        type: DataTypes.STRING(20),
        allowNull: true,
      },

      role: {
        type: DataTypes.ENUM('USER', 'ADMIN'),
        allowNull: false,
        defaultValue: 'USER',
      },

      // Payment & Status Management
      autoPayStatus: {
        type: DataTypes.BOOLEAN,
        allowNull: false,
        defaultValue: false,
        field: 'auto_pay_status',
      },

      nextBillingDate: {
        type: DataTypes.DATE,
        allowNull: true,
        field: 'next_billing_date',
      },

      razorpayCustomerId: {
        type: DataTypes.STRING(200),
        allowNull: true,
        field: 'razorpay_customer_id',
      },

      razorpaySubscriptionId: {
        type: DataTypes.STRING(200),
        allowNull: true,
        field: 'razorpay_subscription_id',
      },

      status: {
        type: DataTypes.ENUM('pending', 'active', 'inactive', 'premium', 'banned'),
        allowNull: false,
        defaultValue: 'pending',
      },

      // Timestamps
      createdAt: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
        field: 'created_at',
      },
      updatedAt: {
        type: DataTypes.DATE,
        allowNull: false,
        defaultValue: DataTypes.NOW,
        field: 'updated_at',
      },
    },
    {
      tableName: process.env.USERS_TABLE || 'users',
      timestamps: true,
      underscored: true,

      hooks: {
        beforeValidate(user) {
          if (typeof user.email === 'string') {
            user.email = user.email.trim().toLowerCase();
          }
          if (typeof user.phone === 'string') {
            user.phone = user.phone.trim();
          }
          if (typeof user.fullName === 'string') {
            user.fullName = user.fullName.trim();
          }
        },
      },

      indexes: [
        {
          name: 'idx_user_email',
          unique: true,
          fields: ['email'],
        },
        {
          name: 'idx_user_phone',
          fields: ['phone'],
        },
        {
          name: 'idx_user_status',
          fields: ['status'],
        },
        {
          name: 'idx_user_role',
          fields: ['role'],
        },
        {
          name: 'idx_user_razorpay_sub',
          fields: ['razorpay_subscription_id'],
        },
      ],
    }
  );

  return User;
};