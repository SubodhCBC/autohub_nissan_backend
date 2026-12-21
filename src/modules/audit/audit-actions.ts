/**
 * Every auditable event in one place, so the audit trail stays queryable and
 * reviewers can see at a glance what is (and is not) recorded.
 */
export const AuditAction = {
  LoginSucceeded: 'auth.login.succeeded',
  LoginFailed: 'auth.login.failed',
  LoginCodeSent: 'auth.login_code.sent',
  /** A wrong sign-in code (the emailed second factor). */
  MfaFailed: 'auth.mfa.failed',
  /** Legacy (TOTP era, no longer recorded): kept so older audit rows stay filterable. */
  MfaEnrolled: 'auth.mfa.enrolled',
  /** Legacy (TOTP era, no longer recorded). */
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
  /** Legacy (TOTP era, no longer recorded). */
  UserMfaReset: 'users.mfa_reset',
  UserUpdated: 'users.updated',
  UserDeleted: 'users.deleted',
  FileUploaded: 'files.uploaded',
  FileRejected: 'files.rejected',
  FileUploadUrlsIssued: 'files.upload_urls_issued',
  FileDownloadIssued: 'files.download_url_issued',
  FileScanCompleted: 'files.scan_completed',
  FileScanRejected: 'files.scan_event_rejected',
  SettingsUpdated: 'settings.updated',
  SettingsReset: 'settings.reset',
  DealerRegistered: 'dealers.registered',
  TermsAccepted: 'dealers.terms_accepted',
  /** One Nissan organisation approved; the dealership still waits for the other. */
  DealerApprovalRecorded: 'dealers.approval_recorded',
  DealerApproved: 'dealers.approved',
  DealerPurchasingStopped: 'dealers.purchasing_stopped',
  DealerPurchasingResumed: 'dealers.purchasing_resumed',
  /** Nissan suspended the dealership: its users are signed out and cannot sign in. */
  DealerSuspended: 'dealers.suspended',
  DealerReinstated: 'dealers.reinstated',
  /** Nissan stopped one dealer user (by email) from buying. */
  DealerUserRestricted: 'dealers.user_restricted',
  DealerUserRestrictionLifted: 'dealers.user_restriction_lifted',
  DealerReturned: 'dealers.returned',
  DealerRejected: 'dealers.rejected',
  DealerResubmitted: 'dealers.resubmitted',
  DealerUpdated: 'dealers.updated',
  DealerContactUpdated: 'dealers.contact_updated',
  DealerUserInvited: 'dealers.user_invited',
  DealerUserStatusChanged: 'dealers.user_status_changed',
  DealerUserRemoved: 'dealers.user_removed',
  VehicleCreated: 'vehicles.created',
  VehicleBatchCreated: 'vehicles.batch_created',
  VehicleUpdated: 'vehicles.updated',
  VehiclePublished: 'vehicles.published',
  VehicleRepublished: 'vehicles.republished',
  VehicleWithdrawn: 'vehicles.withdrawn',
  VehicleAutoWithdrawn: 'vehicles.auto_withdrawn',
  VehicleBatchUpserted: 'vehicles.batch_upserted',
  VehiclePhotosAttached: 'vehicles.photos_attached',
  VehiclePhotosQueued: 'vehicles.photos_queued',
  VehiclePhotosAutoMatched: 'vehicles.photos_auto_matched',
  VehiclePhotoUploadBatchCompleted: 'vehicles.photo_upload_batch_completed',
  VehicleImported: 'vehicles.imported',
  VehicleImportBatchFinished: 'vehicles.import_batch_finished',
  /** A vehicle list (/admin/upload) was matched, translated and checked; nothing saved. */
  VehicleListExtracted: 'vehicles.import_extracted',
  /** A vehicle list's verified rows were saved as one import batch. */
  VehicleListCommitted: 'vehicles.import_committed',
  VehiclePhotoQueueRemoved: 'vehicles.photo_queue_removed',
  BuyNowPurchased: 'purchases.buy_now',
  PurchaseEmailsQueued: 'purchases.confirmation_emails_queued',
  PurchaseStatusUpdated: 'purchases.status_updated',
  PurchaseShippingUpdated: 'purchases.shipping_updated',
  PurchaseDocumentAdded: 'purchases.document_added',
  PurchaseDocumentRemoved: 'purchases.document_removed',
  AuditExported: 'audit.exported',
  ReportsExported: 'reports.exported',
} as const;

export type AuditAction = (typeof AuditAction)[keyof typeof AuditAction];
