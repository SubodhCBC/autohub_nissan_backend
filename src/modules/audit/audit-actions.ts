/**
 * Every auditable event in one place, so the audit trail stays queryable and
 * reviewers can see at a glance what is (and is not) recorded.
 */
export const AuditAction = {
  LoginSucceeded: 'auth.login.succeeded',
  LoginFailed: 'auth.login.failed',
  MfaEnrolled: 'auth.mfa.enrolled',
  MfaFailed: 'auth.mfa.failed',
  RecoveryCodeUsed: 'auth.mfa.recovery_code_used',
  AccountLocked: 'auth.account.locked',
  SignInClientBlocked: 'auth.signin.client_blocked',
  RefreshTokenReused: 'auth.refresh_token.reused',
  Logout: 'auth.logout',
  LogoutAll: 'auth.logout_all',
  PasswordResetRequested: 'auth.password_reset.requested',
  PasswordResetCompleted: 'auth.password_reset.completed',
  PasswordResetLocked: 'auth.password_reset.locked',
  PasswordChanged: 'auth.password.changed',
  AccessDenied: 'authz.access_denied',
  UserCreated: 'users.created',
  UserStatusChanged: 'users.status_changed',
  UserMfaReset: 'users.mfa_reset',
  FileUploaded: 'files.uploaded',
  FileRejected: 'files.rejected',
  FileDownloadIssued: 'files.download_url_issued',
  FileScanCompleted: 'files.scan_completed',
  FileScanRejected: 'files.scan_event_rejected',
} as const;

export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];
