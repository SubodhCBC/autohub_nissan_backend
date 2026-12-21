// NPS vehicle sheet (the Nissan vehicle list) rules, shared by single create / update and batch upload.
// They mirror the frontend's `lib/nps-vehicle.ts` so a row the browser accepts is accepted here too.

export const MIN_REG_YEAR = 1990;

/** Sheet transmission codes; any `^\d{0,2}[FDC](AT|MT)$` code (4FAT, 6FMT …) is accepted as well. */
export const NPS_TRANSMISSIONS = ['FAT', 'DAT', 'CAT', '5FMT', '5DMT', 'CVT'] as const;
/** Values written by vehicles created before the NPS sheet; still valid. */
export const LEGACY_TRANSMISSIONS = ['Automatic', 'CVT', 'e-Power Drive', 'Manual'] as const;
const TRANSMISSION_CODE = /^\d{0,2}[FDC](AT|MT)$/;

export const NPS_FUELS = ['Gasoline', 'Diesel', 'Hybrid', 'Electric'] as const;
export const LEGACY_FUELS = ['Petrol', 'e-Power', '100% Electric'] as const;
export const FUEL_TYPES = [...NPS_FUELS, ...LEGACY_FUELS] as const;

export const NPS_WELFARE = ['Taxable', 'Non-taxable'] as const;
export const NPS_HISTORY = ['General', 'Rental', 'Lease (business use)'] as const;
/** Body types of the NFS Japan vehicle file; vehicles entered by hand use the same list. */
export const BODY_TYPES = ['Hatchback', 'Sedan', 'SUV', 'Wagon', 'MPV', 'Van', 'Ute', 'Kei'] as const;
export const NPS_INSPECTION_DEREGISTERED = 'Deregistered';

/** Auction grade: R, RA, S or 1–6 in half steps. */
const AUCTION_GRADE = /^(R|RA|S|[1-6](?:\.5)?)$/;
/** Auction grade / condition as the sheet writes it: grade plus up to two condition letters, e.g. "3.5 CC". */
const AUCTION_CONDITION = /^(R|RA|S|[1-6](?:\.5)?)\s?([A-E]{0,2})$/;

const OTHER_MAKES: readonly [RegExp, string][] = [
  [/^(corolla|probox|prius|hiace|townace)/i, 'Toyota'],
  [/^(every|carry|alto|wagon r)/i, 'Suzuki'],
  [/^(mira|hijet|move|tanto)/i, 'Daihatsu'],
];

/** The sheet's models are Nissan, apart from a few other makes' vans and cars. */
export function makeForModel(model: string): string {
  return OTHER_MAKES.find(([re]) => re.test(model.trim()))?.[1] ?? 'Nissan';
}

/** "dat" → "DAT", "5 fmt" → "5FMT", "automatic" → "Automatic"; null when not a known value or code. */
export function parseTransmission(input: string): string | null {
  const trimmed = input.trim();
  const legacy = LEGACY_TRANSMISSIONS.find((t) => t.toLowerCase() === trimmed.toLowerCase());
  if (legacy) return legacy;
  const code = trimmed.toUpperCase().replace(/\s+/g, '');
  if (!code) return null;
  if ((NPS_TRANSMISSIONS as readonly string[]).includes(code)) return code;
  return TRANSMISSION_CODE.test(code) ? code : null;
}

export function parseAuctionGrade(input: string): string | null {
  const v = input.trim().toUpperCase();
  return AUCTION_GRADE.test(v) ? v : null;
}

/** "3.5 cc" → { value: "3.5 CC", grade: "3.5" }. */
export function parseAuctionCondition(input: string): { value: string; grade: string } | null {
  const v = input.trim().toUpperCase().replace(/\s+/g, ' ');
  const m = AUCTION_CONDITION.exec(v);
  if (!m) return null;
  const grade = m[1]!;
  return { value: m[2] ? `${grade} ${m[2]}` : grade, grade };
}

/** "2021.11" / "2021/11" / "2021-11" / "2021" → { value: "2021.11", year: 2021 }. */
export function parseYearMonth(input: string): { value: string; year: number } | null {
  const m = /^(\d{4})(?:[./-](\d{1,2}))?(?:[./-]\d{1,2})?$/.exec(input.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = m[2] ? Number(m[2]) : null;
  if (month !== null && (month < 1 || month > 12)) return null;
  return { value: month ? `${year}.${String(month).padStart(2, '0')}` : String(year), year };
}

/** Inspection Expiry: "Deregistered" or a year and month. */
export function parseInspectionExpiry(input: string): string | null {
  const v = input.trim();
  if (v.toLowerCase() === NPS_INSPECTION_DEREGISTERED.toLowerCase()) return NPS_INSPECTION_DEREGISTERED;
  return parseYearMonth(v)?.value ?? null;
}

/** The year used for new stock IDs and the First Registration upper bound (New Zealand calendar). */
export function currentProgrammeYear(now = new Date()): number {
  return Number(new Intl.DateTimeFormat('en-NZ', { year: 'numeric', timeZone: 'Pacific/Auckland' }).format(now));
}

export const STOCK_ID_BASE = 9000;

/** Stock ID prefix for vehicles created this year, e.g. "NIS-2026-". */
export function stockIdPrefix(year: number): string {
  return `NIS-${year}-`;
}

/** The next `count` free stock IDs after `highest` (at least {@link STOCK_ID_BASE}), e.g. NIS-2026-9001. */
export function nextStockIds(prefix: string, highest: number, count: number): string[] {
  const start = Math.max(highest, STOCK_ID_BASE);
  return Array.from({ length: count }, (_, i) => `${prefix}${String(start + 1 + i).padStart(4, '0')}`);
}
