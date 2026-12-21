import { FIELD_BY_KEY, IMPORT_FIELDS, IMPORT_FIELD_KEYS, type ImportFieldKey } from './import-fields.js';
import { hasJapanese, headerMultiplier, nfkc } from './import-normalise.js';

/**
 * Header form used for matching: NFKC, lower case, bracketed units and every space and punctuation
 * mark removed. "走行(千km)" → "走行", "Chassis No." → "chassisno". The synonyms table stores this form.
 */
export function normaliseHeader(header: string): string {
  return nfkc(header)
    .toLowerCase()
    .replace(/[([{【［][^)\]}】］]*[)\]}】］]/g, '')
    .replace(/[\s\p{P}\p{S}]/gu, '');
}

/** Built-in headers per field (§3), in raw form; normalised when compared. */
const BUILT_IN_SYNONYMS: Record<ImportFieldKey, readonly string[]> = {
  lotNo: ['ロットNo.', 'ロット番号', '出品番号', '出品No.', 'Lot', 'Lot number'],
  vinChassis: ['車台番号', 'シャシーNo.', 'シャーシNo.', '車体番号', 'フレーム番号', 'VIN', 'Chassis', 'Chassis number', 'Frame No.', 'Frame number'],
  model: ['車名', '車種名', 'モデル', '車種', 'Car name', 'Model name'],
  modelCode: ['型式', 'Katashiki'],
  grade: ['グレード', 'Trim'],
  doors: ['ドア', 'ドア数', 'Door'],
  transmission: ['シフト', 'ミッション', '変速機', 'Shift', 'Trans', 'Mission', 'Gearbox'],
  color: ['色', '車体色', 'カラー', '外装色', 'Color', 'Body colour', 'Body color'],
  fuelType: ['燃料', '燃料種別', 'Fuel type'],
  odometerKm: ['走行', '走行距離', 'Mileage', 'Odometer', 'Km', 'Kilometres', 'Kilometers'],
  meter: ['メーター', 'メーター状態'],
  firstRegistration: ['初度登録', '初度登録年月', '初年度', '年式', 'Registration', 'First reg', 'Reg date'],
  inspectionExpiry: ['車検', '車検満了', '車検期限', '車検有効期限', 'Inspection', 'Shaken'],
  welfareVehicle: ['福祉車両', '福祉', 'Welfare'],
  vehicleHistory: ['使用歴', '用途', '車歴', 'History', 'Usage'],
  auctionCondition: [
    '評価点',
    '評価',
    '評価点/車両状態',
    '車両状態',
    'Auction grade',
    'Auction grade / condition',
    'Score',
    'Condition',
  ],
  carCostJPY: ['希望価格', '価格', '金額', 'Price', 'Asking price', 'Cost', 'Price (yen)'],
  japanLocation: ['保管場所', 'ヤード', '保管', 'Location', 'Yard', 'Storage'],
  remarks: ['備考', '特記', '特記事項', 'コメント', 'Remark', 'Comments', 'Comment', 'Notes', 'Note'],
  memo: ['メモ', '社内メモ', 'Internal memo'],
};

const EXACT = new Map<string, ImportFieldKey>();
for (const field of IMPORT_FIELDS) {
  EXACT.set(normaliseHeader(field.key), field.key);
  EXACT.set(normaliseHeader(field.header), field.key);
}
const SYNONYMS = new Map<string, ImportFieldKey>();
for (const key of IMPORT_FIELD_KEYS) {
  for (const synonym of BUILT_IN_SYNONYMS[key]) SYNONYMS.set(normaliseHeader(synonym), key);
}

export const EXACT_CONFIDENCE = 1;
export const SYNONYM_CONFIDENCE = 0.95;
/** AI matches below this are no match. */
export const MIN_AI_CONFIDENCE = 0.6;

export interface ColumnMatch {
  readonly index: number;
  readonly header: string;
  readonly field: ImportFieldKey | null;
  readonly confidence: number;
  /** English header from the AI matcher, for headers that filled no field. */
  readonly headerEn?: string | null;
}

/** Exact names, then synonyms (built-in and `extra` from the database, both normalised). */
export function matchByName(headers: readonly string[], extra: ReadonlyMap<string, ImportFieldKey>): ColumnMatch[] {
  return headers.map((header, index) => {
    const h = normaliseHeader(header);
    const exact = EXACT.get(h);
    if (exact) return { index, header, field: exact, confidence: EXACT_CONFIDENCE };
    const synonym = SYNONYMS.get(h) ?? extra.get(h);
    if (synonym) return { index, header, field: synonym, confidence: SYNONYM_CONFIDENCE };
    return { index, header, field: null, confidence: 0 };
  });
}

/**
 * Each field comes from one column: when two claim it, the higher confidence wins (the earlier
 * column on a tie); the others become unmatched.
 */
export function resolveClaims(matches: readonly ColumnMatch[]): ColumnMatch[] {
  const winner = new Map<ImportFieldKey, ColumnMatch>();
  for (const match of matches) {
    if (!match.field) continue;
    const current = winner.get(match.field);
    if (!current || match.confidence > current.confidence) winner.set(match.field, match);
  }
  return matches.map((m) => (m.field && winner.get(m.field) !== m ? { ...m, field: null, confidence: 0 } : m));
}

/** The English header: the field's (with the unit the header implies), else the AI's, else null when already English. */
export function englishHeader(match: ColumnMatch): string | null {
  if (!hasJapanese(match.header)) return null;
  if (match.field) {
    const field = FIELD_BY_KEY.get(match.field)!;
    const multiplier = headerMultiplier(match.field, match.header);
    if (multiplier === 1) return field.header;
    const unit = multiplier.toLocaleString('en-NZ');
    return match.field === 'odometerKm' ? `Mileage (${unit} km)` : `Asking price (¥${unit})`;
  }
  return match.headerEn?.trim() || match.header;
}
