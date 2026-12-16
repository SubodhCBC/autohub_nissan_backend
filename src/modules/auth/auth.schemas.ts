import { z } from 'zod';
import { emailSchema } from '../../common/validation/email.js';

/** Upper bound on any password input (argon2 work + request-size abuse). */
const passwordInput = z.string().min(1).max(256);
const opaqueToken = z.string().regex(/^[\w-]{20,128}$/, 'malformed token');
const sixDigitCode = z.string().trim().regex(/^\d{6}$/, 'must be a 6-digit code');

export const loginSchema = z.strictObject({
  email: emailSchema,
  password: passwordInput,
});
export type LoginInput = z.infer<typeof loginSchema>;

export const loginVerifySchema = z.strictObject({
  challengeToken: opaqueToken,
  /** The 6-digit code emailed at sign-in. */
  code: sixDigitCode,
});
export type LoginVerifyInput = z.infer<typeof loginVerifySchema>;

export const loginResendSchema = z.strictObject({
  challengeToken: opaqueToken,
});
export type LoginResendInput = z.infer<typeof loginResendSchema>;

export const forgotPasswordSchema = z.strictObject({
  email: emailSchema,
});
export type ForgotPasswordInput = z.infer<typeof forgotPasswordSchema>;

export const verifyResetCodeSchema = z.strictObject({
  email: emailSchema,
  code: sixDigitCode,
});
export type VerifyResetCodeInput = z.infer<typeof verifyResetCodeSchema>;

export const resetPasswordSchema = z.strictObject({
  resetToken: opaqueToken,
  newPassword: passwordInput,
});
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

export const changePasswordSchema = z.strictObject({
  currentPassword: passwordInput,
  newPassword: passwordInput,
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
