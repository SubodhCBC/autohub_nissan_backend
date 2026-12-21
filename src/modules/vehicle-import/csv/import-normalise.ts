import { NPS_INSPECTION_DEREGISTERED, parseAuctionCondition } from '../../vehicles/nps-fields.js';
import { IMPORT_TRANSMISSIONS, type ImportFieldKey } from './import-fields.js';

/**
 * Turns a vehicle list cell into the table's format (§3 of the import contract) with rules and
 * dictionaries only. Identifiers and numbers are never translated, only normalised. A cell the
 * rules cannot handle comes back with `needsAi`: the caller translates the source text and runs
 * `fromEnglish` on the result.
 */

/** Hiragana, katakana (full and half width), CJK ideographs. */
const JAPANESE = /[\u3040-\u30ff\u3400-\u9fff\uff66-\uff9f]/;

export function hasJapanese(value: string): boolean {
  return JAPANESE.test(value);
}

/** NFKC (full width → half width, half-width katakana → full width), single spaces, trimmed. */
export function nfkc(value: string): string {
  return value.normalize('NFKC').replace(/\s+/g, ' ').trim();
}

export interface CellResult {
  readonly value: string | null;
  /** The value was translated from Japanese. */
  readonly translated: boolean;
  /** The rules could not handle it: translate the source text, then call `fromEnglish`. */
  readonly needsAi?: boolean;
  readonly warning?: string;
}

const done = (value: string | null, translated = false, warning?: string): CellResult =>
  warning ? { value, translated, warning } : { value, translated };

/** Unit multiplier a header implies: 走行(千km) → 1,000; 希望価格(万円) → 10,000. */
export function headerMultiplier(field: ImportFieldKey, header: string): number {
  const h = nfkc(header).toLowerCase().replace(/[\s,]/g, '');
  if (field === 'odometerKm') {
    if (/万(km|キロ)|10000km|x10000/.test(h)) return 10_000;
    if (/千(km|キロ)|1000km|x1000|\(1000\)|000km\)/.test(h)) return 1_000;
  }
  if (field === 'carCostJPY') {
    if (/万円|¥10000|10000円|x10000/.test(h)) return 10_000;
    if (/千円|¥1000\b|¥1000\)|1000円|x1000|\(1000\)|千/.test(h)) return 1_000;
  }
  return 1;
}

/** "84" with ×1,000 → "84000"; "8.4万" → "84000"; null when not a whole number after scaling. */
function scaledWholeNumber(raw: string, multiplier: number): string | null {
  let s = nfkc(raw).replace(/[,\s¥円]|km|キロ/gi, '');
  let factor = multiplier;
  if (s.endsWith('万')) {
    factor = 10_000;
    s = s.slice(0, -1);
  } else if (s.endsWith('千')) {
    factor = 1_000;
    s = s.slice(0, -1);
  }
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  const scaled = Number(s) * factor;
  const rounded = Math.round(scaled);
  if (Math.abs(scaled - rounded) > 1e-6 || !Number.isSafeInteger(rounded)) return null;
  return String(rounded);
}

// --- Dates --------------------------------------------------------------------------------

const ERAS: readonly [RegExp, number][] = [
  [/^(?:令和|R)/i, 2018],
  [/^(?:平成|H)/i, 1988],
  [/^(?:昭和|S)/i, 1925],
];

/** "R4.11", "令和4年11月", "H30/03", "2018年11月", "2018-11", "201811" → "2022.11" etc.; null otherwise. */
export function toYearMonth(raw: string): string | null {
  let s = nfkc(raw).replace(/\s/g, '');
  let base = 0;
  for (const [era, offset] of ERAS) {
    if (era.test(s)) {
      base = offset;
      s = s.replace(era, '').replace(/^元/, '1');
      break;
    }
  }
  const m = base
    ? /^(\d{1,2})[./年-](\d{1,2})月?(?:[./-]?\d{1,2}日?)?$/.exec(s)
    : (/^(\d{4})[./年-](\d{1,2})月?(?:[./-]?\d{1,2}日?)?$/.exec(s) ?? /^(\d{4})(\d{2})$/.exec(s));
  if (!m) return null;
  const year = base + Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12) return null;
  return `${year}.${String(month).padStart(2, '0')}`;
}

// --- Dictionaries -------------------------------------------------------------------------

/** Official English names of Nissan models (Japanese market), longest first when applied. */
const MODELS: Record<string, string> = {
  ノートオーラ: 'Note Aura',
  オーラ: 'Aura',
  ノート: 'Note',
  サクラ: 'Sakura',
  クリッパーリオ: 'Clipper Rio',
  クリッパー: 'Clipper',
  セレナ: 'Serena',
  デイズルークス: 'Dayz Roox',
  ルークス: 'Roox',
  デイズ: 'Dayz',
  エクストレイル: 'X-Trail',
  リーフ: 'Leaf',
  キックス: 'Kicks',
  マーチ: 'March',
  キューブ: 'Cube',
  ジューク: 'Juke',
  スカイライン: 'Skyline',
  フェアレディ: 'Fairlady',
  エルグランド: 'Elgrand',
  バネット: 'Vanette',
  キャラバン: 'Caravan',
  ティーダ: 'Tiida',
  ラフェスタ: 'Lafesta',
  ムラーノ: 'Murano',
  デュアリス: 'Dualis',
  モコ: 'Moco',
  オッティ: 'Otti',
  アリア: 'Ariya',
  シルフィ: 'Sylphy',
  ブルーバードシルフィ: 'Bluebird Sylphy',
  ウイングロード: 'Wingroad',
  フーガ: 'Fuga',
  ティアナ: 'Teana',
  シーマ: 'Cima',
  プレサージュ: 'Presage',
  'ノートe-POWER': 'Note e-Power',
  アトラス: 'Atlas',
  パトロール: 'Patrol',
  サファリ: 'Safari',
  ダットサン: 'Datsun',
  ピノ: 'Pino',
  ラシーン: 'Rasheen',
  ステージア: 'Stagea',
  ハイブリッド: 'Hybrid',
  トラック: 'Truck',
  ワゴン: 'Wagon',
  バン: 'Van',
  // Other makes NPS lists (OEM vans and trade-ins).
  エブリイ: 'Every',
  プロボックス: 'Probox',
  カローラアクシオ: 'Corolla Axio',
  ミライース: 'Mira e:S',
};

/** Trim words used in Nissan grades. */
const GRADES: Record<string, string> = {
  ハイウェイスター: 'Highway Star',
  ハイウェイ: 'Highway',
  スター: 'Star',
  オーテック: 'Autech',
  ニスモ: 'Nismo',
  ライダー: 'Rider',
  ボレロ: 'Bolero',
  プレミアム: 'Premium',
  メダリスト: 'Medalist',
  エクストロニック: 'Xtronic',
  ブラック: 'Black',
  ホワイト: 'White',
  エディション: 'Edition',
  リミテッド: 'Limited',
  スペシャル: 'Special',
  セレクション: 'Selection',
  ツーリング: 'Touring',
  スポーツ: 'Sport',
  プロパイロット: 'ProPILOT',
  エマージェンシーブレーキレス: 'Without Emergency Brake',
  エマージェンシーブレーキ: 'Emergency Brake',
  セーフティ: 'Safety',
  プラス: 'Plus',
  標準: 'Standard',
  ベースグレード: 'Base Grade',
  コンフォート: 'Comfort',
  エキスパート: 'Expert',
  シリーズ: 'Series',
  レザー: 'Leather',
  シート: 'Seats',
  幌付: 'With Canopy',
  平床: 'Flat Floor',
  アルミバン: 'Aluminum Van',
  チェアキャブ: 'Chair Cab',
  オススメ: 'Recommended',
  パッケージ: 'Package',
  ベース: 'Base',
  ルート: 'Route',
  クロスオーバー: 'Crossover',
  アーバン: 'Urban',
  クロム: 'Chrome',
  インテリジェント: 'Intelligent',
  ナビ: 'Navi',
  ターボ: 'Turbo',
  ハイブリッド: 'Hybrid',
  ディーゼル: 'Diesel',
  ロング: 'Long',
  ワイド: 'Wide',
  ロー: 'Low',
  ルーフ: 'Roof',
  スーパー: 'Super',
  プレミアムGX: 'Premium GX',
  ワゴン: 'Wagon',
  バン: 'Van',
  'e-パワー': 'e-Power',
  四駆: '4WD',
};

const COLOURS: Record<string, string> = {
  パールホワイト: 'Pearl White',
  ホワイトパール: 'White Pearl',
  ブリリアントホワイト: 'Brilliant White',
  ライトブルー: 'Light Blue',
  ダークブルー: 'Dark Blue',
  ガンメタ: 'Gunmetal',
  ガンメタリック: 'Gunmetal',
  ホワイト: 'White',
  ブラック: 'Black',
  シルバー: 'Silver',
  グレー: 'Grey',
  グレイ: 'Grey',
  レッド: 'Red',
  ブルー: 'Blue',
  グリーン: 'Green',
  ブラウン: 'Brown',
  イエロー: 'Yellow',
  オレンジ: 'Orange',
  パープル: 'Purple',
  ゴールド: 'Gold',
  ベージュ: 'Beige',
  ピンク: 'Pink',
  ワイン: 'Wine',
  パール: 'Pearl',
  メタリック: 'Metallic',
  ライト: 'Light',
  ダーク: 'Dark',
  ツートン: 'Two-tone',
  白: 'White',
  黒: 'Black',
  銀: 'Silver',
  灰: 'Grey',
  赤: 'Red',
  青: 'Blue',
  紺: 'Navy',
  緑: 'Green',
  茶: 'Brown',
  黄: 'Yellow',
  橙: 'Orange',
  紫: 'Purple',
  金: 'Gold',
  水色: 'Light Blue',
};

/** Whole remarks often written the same way. Anything else goes to translation. */
const PHRASES: Record<string, string> = {
  修復歴あり: 'Repair history',
  修復歴有: 'Repair history',
  修復歴有り: 'Repair history',
  修復歴なし: 'No repair history',
  修復歴無: 'No repair history',
  修復歴無し: 'No repair history',
  なし: 'None',
  無し: 'None',
  特になし: 'None',
};

const byLength = (dict: Record<string, string>) => Object.entries(dict).sort(([a], [b]) => b.length - a.length);
const MODEL_TOKENS = byLength(MODELS);
const GRADE_TOKENS = byLength(GRADES);
const COLOUR_TOKENS = byLength(COLOURS);

/** Replaces dictionary words, spacing them from their neighbours; null if Japanese is left. */
function replaceTokens(value: string, tokens: readonly [string, string][]): string | null {
  let out = value;
  for (const [ja, en] of tokens) out = out.split(ja).join(` ${en} `);
  out = out.replace(/\s+/g, ' ').replace(/\s*([/・,])\s*/g, (_m, sep: string) => (sep === '・' ? ' ' : sep)).trim();
  return hasJapanese(out) ? null : out;
}

/**
 * Grade patterns a dictionary can't express: 2人乗 → 2-Seater, 3列車 → 3-Row, H/R → High Roof,
 * 【オススメ】 → [オススメ] (the tag's word is then translated like the rest).
 */
function gradePatterns(value: string): string {
  return value
    .replace(/【([^】]*)】\s*/g, '[$1] ')
    .replace(/(\d+)人乗り?/g, ' $1-Seater ')
    .replace(/(\d+)列車?/g, ' $1-Row ')
    .replace(/\bH\/R\b/g, ' High Roof ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Tidies the spaces token replacement leaves inside brackets: "[ Recommended ]" → "[Recommended]". */
function tidyBrackets(value: string): string {
  return value.replace(/\[\s+/g, '[').replace(/\s+\]/g, ']');
}

/** "R07.09 R10.09": a cell with two dates. The first is the first registration. */
function firstOfTwoDates(value: string): string | null {
  const parts = value.split(/[\s、,/]+/).filter(Boolean);
  if (parts.length !== 2) return null;
  const dates = parts.map(toYearMonth);
  return dates[0] && dates[1] ? dates[0] : null;
}

// --- Value lists ---------------------------------------------------------------------------

/** Initials NPS uses for fuel (any case). */
const FUEL_INITIALS: Record<string, string> = { G: 'Gasoline', D: 'Diesel', H: 'Hybrid', E: 'Electric' };

function fuel(value: string): string | null {
  const v = value.toUpperCase();
  if (FUEL_INITIALS[v]) return FUEL_INITIALS[v];
  if (/ハイブリッド|HYBRID|\bHV\b|\bHEV\b|E-POWER|EPOWER/.test(v)) return 'Hybrid';
  if (/電気|\bEV\b|ELECTRIC|BEV/.test(v)) return 'Electric';
  if (/軽油|ディーゼル|DIESEL/.test(v)) return 'Diesel';
  if (/ガソリン|レギュラー|ハイオク|GASOLINE|PETROL|^GAS$/.test(v)) return 'Gasoline';
  return null;
}

function history(value: string): string | null {
  const v = value.toUpperCase().replace(/\s/g, '');
  // NPS abbreviations: R (rental), 般 (general), L事 / L (lease, business use).
  if (v === 'R') return 'Rental';
  if (v === '般') return 'General';
  if (v === 'L' || v === 'L事') return 'Lease (business use)';
  if (/レンタ|RENTAL/.test(v)) return 'Rental';
  if (/リース|LEASE/.test(v)) return 'Lease (business use)';
  if (/一般|自家用|GENERAL|PRIVATE/.test(v)) return 'General';
  return null;
}

/** Taxable, Non-taxable, or '' for "not a welfare vehicle"; null when unknown. */
function welfare(value: string): string | null {
  const v = value.toUpperCase().replace(/\s/g, '');
  if (/非課税|NON-?TAX|^非$/.test(v)) return 'Non-taxable';
  if (/課税|TAXABLE|^課$/.test(v)) return 'Taxable';
  if (/^(なし|無し?|-|―|NO|N\/A|NONE)$/.test(v)) return '';
  return null;
}

function meter(value: string): string | null {
  if (/改ざん|改竄/.test(value)) return 'tampered';
  if (/交換/.test(value)) return 'replaced';
  if (/不明/.test(value)) return 'unknown';
  return null;
}

function inspection(value: string): string | null {
  if (/抹消|DEREGISTERED/i.test(value)) return NPS_INSPECTION_DEREGISTERED;
  return toYearMonth(value);
}

/** Transmission code, or null when it cannot be mapped exactly (plain "AT"). */
export function transmissionCode(raw: string): string | null {
  const v = nfkc(raw).toUpperCase().replace(/\s/g, '');
  if ((IMPORT_TRANSMISSIONS as readonly string[]).includes(v)) return v;
  if (/CVT/.test(v)) return 'CVT';
  const position = /フロア|FLOOR/.test(v) ? 'F' : /コラム|COLUMN/.test(v) ? 'C' : /インパネ|ダッシュ|DASH/.test(v) ? 'D' : null;
  const automatic = /AT|オートマ|自動/.test(v);
  const manual = /MT|マニュアル|手動/.test(v);
  const gears = /(\d)速|(\d)[FDC]?MT/.exec(v);
  const gearCount = gears ? Number(gears[1] ?? gears[2]) : null;
  if (automatic && !manual && position) return `${position}AT`;
  if (manual && !automatic && (position === 'F' || position === 'D') && gearCount === 5) return `5${position}MT`;
  return null;
}

function unknownValue(label: string, raw: string): string {
  return `"${raw}" isn't a known ${label}. Choose one.`;
}

// --- The cell rules ----------------------------------------------------------------------

export interface CellContext {
  /** Unit multiplier from the column header (odometer and price). */
  readonly multiplier: number;
  /** Settings Japan locations. */
  readonly locations: readonly string[];
}

function matchLocation(value: string, locations: readonly string[]): string | null {
  const v = nfkc(value).toLowerCase();
  return (
    locations.find((l) => l.toLowerCase() === v) ??
    locations.find((l) => v.includes(l.toLowerCase()) || l.toLowerCase().includes(v)) ??
    null
  );
}

/** Chassis numbers and model codes: upper case, every dash a hyphen, no spaces. Never translated. */
function identifier(value: string): string {
  return value.toUpperCase().replace(/[‐‑‒–—―ー－]/g, '-').replace(/\s/g, '');
}

/** Applies the rules to one non-empty cell. */
export function normaliseCell(field: ImportFieldKey, raw: string, ctx: CellContext): CellResult {
  const value = nfkc(raw);
  const japanese = hasJapanese(value);
  switch (field) {
    case 'vinChassis':
      return done(identifier(value));
    case 'modelCode': {
      // 改 after a model code marks a modified vehicle: "CBF-CS4E26改" → "CBF-CS4E26 (modified)".
      const modified = value.endsWith('改');
      return done(modified ? `${identifier(value.slice(0, -1))} (modified)` : identifier(value), modified);
    }
    case 'lotNo':
      return done(value);
    case 'doors': {
      const m = /\d+/.exec(value);
      return done(m ? String(Number(m[0])) : value);
    }
    case 'odometerKm':
    case 'carCostJPY':
      return done(scaledWholeNumber(value, ctx.multiplier) ?? value);
    case 'firstRegistration': {
      const date = toYearMonth(value);
      if (date) return done(date, japanese);
      const first = firstOfTwoDates(value);
      return first
        ? done(first, japanese, `The cell has two dates (${value}); the first is used. Check this value.`)
        : done(value);
    }
    case 'inspectionExpiry': {
      const v = inspection(value);
      return v ? done(v, japanese) : japanese ? { value: null, translated: false, needsAi: true } : done(value);
    }
    case 'auctionCondition': {
      const v = value.toUpperCase().replace(/点/g, '').replace(/\s+/g, ' ').trim();
      return done(parseAuctionCondition(v)?.value ?? v);
    }
    case 'transmission': {
      const code = transmissionCode(value);
      return code ? done(code, japanese) : done(null, false, unknownValue('transmission code', value));
    }
    case 'fuelType': {
      const v = fuel(value);
      if (v) return done(v, japanese);
      return japanese ? { value: null, translated: false, needsAi: true } : done(null, false, unknownValue('fuel', value));
    }
    case 'vehicleHistory': {
      const v = history(value);
      if (v) return done(v, japanese);
      return japanese ? { value: null, translated: false, needsAi: true } : done(null, false, unknownValue('vehicle history', value));
    }
    case 'welfareVehicle': {
      const v = welfare(value);
      if (v !== null) return done(v || null, japanese && v !== '');
      return japanese ? { value: null, translated: false, needsAi: true } : done(null, false, unknownValue('welfare value', value));
    }
    case 'meter': {
      const v = meter(value);
      if (v) return done(v, true);
      return japanese ? { value: null, translated: false, needsAi: true } : done(value);
    }
    case 'japanLocation': {
      const v = matchLocation(value, ctx.locations);
      if (v) return done(v, japanese);
      return japanese
        ? { value: null, translated: false, needsAi: true }
        : done(null, false, `"${value}" isn't a Japan location in Settings. Choose one.`);
    }
    case 'grade': {
      const patterned = gradePatterns(value);
      if (!hasJapanese(patterned)) return done(patterned);
      const v = replaceTokens(patterned, GRADE_TOKENS);
      return v ? done(tidyBrackets(v), true) : { value: null, translated: false, needsAi: true };
    }
    case 'model':
    case 'color': {
      if (!japanese) return done(value);
      const v = replaceTokens(value, field === 'model' ? MODEL_TOKENS : COLOUR_TOKENS);
      return v ? done(v, true) : { value: null, translated: false, needsAi: true };
    }
    case 'remarks':
    case 'memo': {
      if (!japanese) return done(value);
      const phrase = PHRASES[value.replace(/\s/g, '')];
      return phrase ? done(phrase, true) : { value: null, translated: false, needsAi: true };
    }
  }
}

/** Fields whose Japanese text may go to translation. */
export const TRANSLATABLE_FIELDS = [
  'model',
  'grade',
  'color',
  'meter',
  'remarks',
  'memo',
  'japanLocation',
  'fuelType',
  'vehicleHistory',
  'welfareVehicle',
  'inspectionExpiry',
] as const satisfies readonly ImportFieldKey[];

export type TranslatableField = (typeof TRANSLATABLE_FIELDS)[number];

/** Runs a translation through the field's rules, so value lists still hold. */
export function fromEnglish(field: ImportFieldKey, english: string, raw: string, ctx: CellContext): CellResult {
  const value = nfkc(english);
  switch (field) {
    case 'fuelType': {
      const v = fuel(value);
      return v ? done(v, true) : done(null, false, unknownValue('fuel', raw));
    }
    case 'vehicleHistory': {
      const v = history(value);
      return v ? done(v, true) : done(null, false, unknownValue('vehicle history', raw));
    }
    case 'welfareVehicle': {
      const v = welfare(value);
      return v === null ? done(null, false, unknownValue('welfare value', raw)) : done(v || null, true);
    }
    case 'inspectionExpiry': {
      const v = inspection(value);
      return v ? done(v, true) : done(raw, false);
    }
    case 'japanLocation': {
      const v = matchLocation(value, ctx.locations);
      return v ? done(v, true) : done(null, false, `"${raw}" isn't a Japan location in Settings. Choose one.`);
    }
    case 'meter':
      return done(value.toLowerCase(), true);
    default:
      return done(value, true);
  }
}
