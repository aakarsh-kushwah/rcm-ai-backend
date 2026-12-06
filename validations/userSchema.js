'use strict';

const { z } = require('zod');

const rcmIdSchema = z
  .string()
  .trim()
  .regex(/^\d{6,10}$/, 'RCM Buyer ID must be 6 to 10 digits')
  .optional()
  .or(z.literal('').transform(() => undefined));

const phoneSchema = z
  .string()
  .trim()
  .regex(/^[+]?[\d\s-]{8,16}$/, 'Invalid phone number')
  .optional()
  .or(z.literal('').transform(() => undefined));

const userRegisterSchema = z.object({
  body: z.object({
    fullName: z
      .string()
      .trim()
      .min(2, 'Full Name is required')
      .max(120, 'Full Name is too long'),
    email: z
      .string()
      .trim()
      .email('Invalid email address')
      .max(180, 'Email address is too long'),
    phone: phoneSchema,
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(128, 'Password is too long'),
    rcmId: rcmIdSchema
  })
});

module.exports = { userRegisterSchema };