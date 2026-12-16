import { AuditAction } from './audit-actions.js';

/** The audit page's category filter (the frontend's AuditCategory), mapped onto audit actions. */
export const AUDIT_CATEGORIES = [
  'AUTHENTICATION',
  'DEALER',
  'TERMS',
  'PRICING',
  'INVENTORY',
  'PURCHASE',
  'STATUS',
  'DOCUMENT',
  'EMAIL',
] as const;
export type AuditCategory = (typeof AUDIT_CATEGORIES)[number];

/** The category of one action; null for actions outside every category (e.g. exports). */
export function auditCategoryOf(action: string): AuditCategory | null {
  if (action === 'dealers.terms_accepted') return 'TERMS';
  if (action === 'purchases.status_updated') return 'STATUS';
  if (action === 'purchases.confirmation_emails_queued') return 'EMAIL';
  if (action.startsWith('purchases.document_') || action.startsWith('files.')) return 'DOCUMENT';
  if (action.startsWith('auth.') || action.startsWith('authz.') || action.startsWith('users.')) return 'AUTHENTICATION';
  if (action.startsWith('dealers.')) return 'DEALER';
  if (action.startsWith('settings.')) return 'PRICING';
  if (action.startsWith('vehicles.')) return 'INVENTORY';
  if (action.startsWith('purchases.')) return 'PURCHASE';
  return null;
}

/** Every known action in `category`. */
export function auditActionsIn(category: AuditCategory): string[] {
  return Object.values(AuditAction).filter((action) => auditCategoryOf(action) === category);
}
