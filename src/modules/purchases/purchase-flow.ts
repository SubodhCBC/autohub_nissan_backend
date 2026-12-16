import type { FulfilmentMethod, PurchaseStatus } from '../../generated/prisma/enums.js';

export interface PurchaseStepDefinition {
  readonly order: number;
  readonly status: PurchaseStatus;
  readonly label: string;
}

export const PURCHASE_STATUS_STEPS: readonly PurchaseStepDefinition[] = [
  { order: 1, status: 'PURCHASE_CONFIRMED', label: 'Purchase Confirmed' },
  { order: 2, status: 'EXPORT_PREPARATION', label: 'Payment & Export Preparation' },
  { order: 3, status: 'VESSEL_BOOKED', label: 'Vessel Booked' },
  { order: 4, status: 'ARRIVED_NZ', label: 'Arrived New Zealand' },
  { order: 5, status: 'AT_COMPLIANCE', label: 'At Compliance' },
  { order: 6, status: 'READY_FOR_COLLECTION_DELIVERY', label: 'Delivered' },
];

export function purchaseStatusLabel(status: PurchaseStatus): string {
  return PURCHASE_STATUS_STEPS.find((s) => s.status === status)?.label ?? status;
}

export function nextPurchaseStatus(status: PurchaseStatus): PurchaseStatus | null {
  const index = PURCHASE_STATUS_STEPS.findIndex((s) => s.status === status);
  return index >= 0 && index < PURCHASE_STATUS_STEPS.length - 1 ? PURCHASE_STATUS_STEPS[index + 1]!.status : null;
}

export function fulfilmentLabel(method: FulfilmentMethod): string {
  return method === 'SELF_COLLECTION' ? 'Self-collection from compliance centre' : 'Autohub delivery to dealership';
}
