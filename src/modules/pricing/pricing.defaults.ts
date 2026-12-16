import type { ComplianceCentre, PricingConfig, ProgrammeSettingsSnapshot } from './pricing.types.js';

export const DEFAULT_COMPLIANCE_CENTRES: readonly ComplianceCentre[] = [
  { id: 'AKL', name: 'Auckland Compliance Centre', city: 'Auckland', address: '12 Port Access Road, Auckland' },
  { id: 'WLG', name: 'Wellington Compliance Centre', city: 'Wellington', address: '8 Aotea Quay, Wellington' },
  { id: 'NSN', name: 'Nelson Compliance Centre', city: 'Nelson', address: '21 Vickerman Street, Nelson' },
  { id: 'CHC', name: 'Christchurch Compliance Centre', city: 'Christchurch', address: '45 Chapmans Road, Christchurch' },
];

export const DEFAULT_PRICING_CONFIG: PricingConfig = {
  agentFeeBrackets: [
    { id: 'BR1', minCarCostJPY: 0, agentFeeJPY: 70_000 },
    { id: 'BR2', minCarCostJPY: 1_000_000, agentFeeJPY: 100_000 },
    { id: 'BR3', minCarCostJPY: 2_000_000, agentFeeJPY: 130_000 },
    { id: 'BR4', minCarCostJPY: 3_000_000, agentFeeJPY: 160_000 },
  ],
  locationCharges: [
    { id: 'LOC1', location: 'Yokohama', chargeJPY: 50_000 },
    { id: 'LOC2', location: 'Kobe', chargeJPY: 55_000 },
    { id: 'LOC3', location: 'Nagoya', chargeJPY: 45_000 },
    { id: 'LOC4', location: 'Osaka', chargeJPY: 52_000 },
  ],
  jpyPerNzd: 90,
  declaredFreightNZD: 1200,
  customsRate: 0.15,
  componentBItems: [
    { id: 'B1', label: 'Port & wharf charges', amountNZD: 420 },
    { id: 'B2', label: 'MPI biosecurity inspection', amountNZD: 350 },
    { id: 'B3', label: 'NZ Customs entry & clearance', amountNZD: 289 },
    { id: 'B4', label: 'Entry certification (MR2A)', amountNZD: 1190 },
    { id: 'B5', label: 'Marine insurance', amountNZD: 250 },
    { id: 'B6', label: 'Programme administration', amountNZD: 400 },
  ],
};

export const DEFAULT_PROGRAMME_SETTINGS: ProgrammeSettingsSnapshot = {
  pricing: DEFAULT_PRICING_CONFIG,
  componentC: {
    complianceCentres: DEFAULT_COMPLIANCE_CENTRES,
    deliveryRates: [
      { id: 'DR1', complianceCentreId: 'AKL', dealerLocation: 'Auckland', rateNZD: 180 },
      { id: 'DR2', complianceCentreId: 'AKL', dealerLocation: 'Hamilton', rateNZD: 380 },
      { id: 'DR3', complianceCentreId: 'AKL', dealerLocation: 'Tauranga', rateNZD: 520 },
      { id: 'DR4', complianceCentreId: 'WLG', dealerLocation: 'Wellington', rateNZD: 180 },
      { id: 'DR5', complianceCentreId: 'WLG', dealerLocation: 'Palmerston North', rateNZD: 420 },
      { id: 'DR6', complianceCentreId: 'WLG', dealerLocation: 'Hastings', rateNZD: 560 },
      { id: 'DR7', complianceCentreId: 'WLG', dealerLocation: 'New Plymouth', rateNZD: 640 },
      { id: 'DR8', complianceCentreId: 'NSN', dealerLocation: 'Nelson', rateNZD: 180 },
      { id: 'DR9', complianceCentreId: 'NSN', dealerLocation: 'Blenheim', rateNZD: 260 },
      { id: 'DR10', complianceCentreId: 'CHC', dealerLocation: 'Christchurch', rateNZD: 180 },
      { id: 'DR11', complianceCentreId: 'CHC', dealerLocation: 'Timaru', rateNZD: 480 },
      { id: 'DR12', complianceCentreId: 'CHC', dealerLocation: 'Dunedin', rateNZD: 690 },
    ],
  },
  email: {
    nissanJapan: { name: 'Nissan Motor Co. — Used Vehicle Export (Party A)', email: 'export-orders@nissan-japan.example' },
    heiwaAuto: { name: 'Heiwa Auto — Export Desk (Party B)', email: 'export@heiwa-auto.example' },
    autohubCc: { name: 'Autohub Programme Desk', email: 'programme@autohub.co.nz' },
    nissanFinancialServices: {
      name: 'Nissan Financial Services',
      email: 'dealer-approvals@nissan-financial-services.example',
    },
    nissanNz: { name: 'Nissan New Zealand', email: 'dealer-approvals@nissan-nz.example' },
  },
  listingHours: 72,
  termsVersion: 'v1.1 (Dec 2026)',
};
