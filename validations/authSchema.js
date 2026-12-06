'use strict';

const { z } = require('zod');

const loginSchema = z.object({
  body: z.object({
    loginId: z
      .string()
      .trim()
      .min(1, 'Login ID is required')
      .max(180, 'Login ID is too long'),
    password: z
      .string()
      .min(1, 'Password is required')
      .max(128, 'Password is too long')
  })
});

const otpVerificationSchema = z.object({
  body: z.object({
    email: z
      .string()
      .trim()
      .email('Invalid email address')
      .max(180, 'Email address is too long'),
    otp: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'OTP must be a 6-digit number')
  })
});

module.exports = { loginSchema, otpVerificationSchema };