import { describe, expect, it } from 'vitest';
import { englishHeader, matchByName, normaliseHeader, resolveClaims } from './column-matcher.js';
import { FIELD_BY_KEY, checkValue, checkValues, duplicateChassisProblems, emptyValues } from './import-fields.js';
import { fromEnglish, headerMultiplier, normaliseCell, toYearMonth, transmissionCode } from './import-normalise.js';

const ctx = (multiplier = 1) => ({ multiplier, locations: ['Yokohama', 'Osaka'] });

describe('vehicle list import: column matching', () => {
  const headers = ['ロットNo.', '車台番号', '車名', '型式', 'グレード', 'ドア', 'シフト', '色', '燃料', '走行(千km)', '初度登録', '車検', '評価点', '備考', '希望価格(千円)', '社内コード'];

  it('matches the NPS headers by synonym and leaves unknown ones unmatched', () => {
    const matches = resolveClaims(matchByName(headers, new Map()));
    expect(matches.map((m) => m.field)).toEqual([
      'lotNo', 'vinChassis', 'model', 'modelCode', 'grade', 'doors', 'transmission', 'color', 'fuelType',
      'odometerKm', 'firstRegistration', 'inspectionExpiry', 'auctionCondition', 'remarks', 'carCostJPY', null,
    ]);
    expect(matches[1]!.confidence).toBe(0.95);
  });

  it('matches English field names exactly and extra synonyms from the database', () => {
    const matches = matchByName(['Chassis No.', 'vinChassis', 'Kanri bango'], new Map([[normaliseHeader('Kanri bango'), 'lotNo' as const]]));
    expect(matches.map((m) => [m.field, m.confidence])).toEqual([['vinChassis', 1], ['vinChassis', 1], ['lotNo', 0.95]]);
    // Two columns claim one field: the earlier wins on a tie.
    expect(resolveClaims(matches).map((m) => m.field)).toEqual(['vinChassis', null, 'lotNo']);
  });

  it('gives English headers with the unit the header implies, null for English headers', () => {
    expect(englishHeader({ index: 9, header: '走行(千km)', field: 'odometerKm', confidence: 0.95 })).toBe('Mileage (1,000 km)');
    expect(englishHeader({ index: 14, header: '希望価格(千円)', field: 'carCostJPY', confidence: 0.95 })).toBe('Asking price (¥1,000)');
    expect(englishHeader({ index: 1, header: '車台番号', field: 'vinChassis', confidence: 0.95 })).toBe('Chassis No.');
    expect(englishHeader({ index: 15, header: '社内コード', field: null, confidence: 0, headerEn: 'Internal code' })).toBe('Internal code');
    expect(englishHeader({ index: 0, header: 'Chassis', field: 'vinChassis', confidence: 0.95 })).toBeNull();
  });
});

describe('vehicle list import: cell rules', () => {
  it('scales mileage and price by the header unit', () => {
    expect(headerMultiplier('odometerKm', '走行(千km)')).toBe(1000);
    expect(headerMultiplier('carCostJPY', '希望価格(千円)')).toBe(1000);
    expect(headerMultiplier('carCostJPY', 'Price (¥1,000)')).toBe(1000);
    expect(headerMultiplier('odometerKm', '走行距離')).toBe(1);
    expect(normaliseCell('odometerKm', '84', ctx(1000)).value).toBe('84000');
    expect(normaliseCell('carCostJPY', '380', ctx(1000)).value).toBe('380000');
    expect(normaliseCell('carCostJPY', '¥1,230,000円', ctx()).value).toBe('1230000');
    expect(normaliseCell('odometerKm', '8.4万km', ctx()).value).toBe('84000');
    expect(normaliseCell('odometerKm', '84k', ctx()).value).toBe('84k');
  });

  it('converts Japanese eras and dates to YYYY.MM', () => {
    expect(toYearMonth('R4.11')).toBe('2022.11');
    expect(toYearMonth('令和4年11月')).toBe('2022.11');
    expect(toYearMonth('令和元年5月')).toBe('2019.05');
    expect(toYearMonth('H30.03')).toBe('2018.03');
    expect(toYearMonth('2018.11')).toBe('2018.11');
    expect(toYearMonth('2018年11月')).toBe('2018.11');
    expect(toYearMonth('2018')).toBeNull();
    expect(normaliseCell('inspectionExpiry', '抹消', ctx())).toEqual({ value: 'Deregistered', translated: true });
  });

  it('translates with dictionaries and keeps identifiers as they are', () => {
    expect(normaliseCell('model', 'NV100クリッパー', ctx())).toEqual({ value: 'NV100 Clipper', translated: true });
    expect(normaliseCell('model', 'ノート', ctx()).value).toBe('Note');
    expect(normaliseCell('grade', 'ハイウェイスターX', ctx()).value).toBe('Highway Star X');
    expect(normaliseCell('color', '白', ctx()).value).toBe('White');
    expect(normaliseCell('color', 'パールホワイト', ctx()).value).toBe('Pearl White');
    expect(normaliseCell('fuelType', 'ガソリン', ctx()).value).toBe('Gasoline');
    expect(normaliseCell('vehicleHistory', 'レンタカー使用', ctx()).value).toBe('Rental');
    expect(normaliseCell('welfareVehicle', '課税', ctx()).value).toBe('Taxable');
    expect(normaliseCell('welfareVehicle', '非課税', ctx()).value).toBe('Non-taxable');
    expect(normaliseCell('meter', 'メーター交換', ctx()).value).toBe('replaced');
    expect(normaliseCell('remarks', '修復歴あり', ctx()).value).toBe('Repair history');
    expect(normaliseCell('vinChassis', 'ｄｒ１７ｖ－２９０６３１', ctx()).value).toBe('DR17V-290631');
    expect(normaliseCell('auctionCondition', 'r cc', ctx()).value).toBe('R CC');
  });

  // Values and headers from the NPS list of 8 Dec 2026 (half-width katakana, one-letter codes),
  // checked against the English sheet NPS sent with it.
  it('reads the NPS list: headers, one-letter codes, half-width katakana grades and two-date cells', () => {
    const nps = ['出品番号', '車種名', '車検期限', '福祉', '車歴', '評価点/車両状態', '特記', '走行距離(千km)', 'Auction Grade / Condition'];
    expect(matchByName(nps, new Map()).map((m) => m.field)).toEqual([
      'lotNo', 'model', 'inspectionExpiry', 'welfareVehicle', 'vehicleHistory', 'auctionCondition', 'remarks', 'odometerKm',
      'auctionCondition',
    ]);

    expect(['G', 'd', 'E', 'H'].map((v) => normaliseCell('fuelType', v, ctx()).value)).toEqual(['Gasoline', 'Diesel', 'Electric', 'Hybrid']);
    expect(normaliseCell('welfareVehicle', '非', ctx()).value).toBe('Non-taxable');
    expect(normaliseCell('welfareVehicle', '課', ctx()).value).toBe('Taxable');
    expect(normaliseCell('vehicleHistory', 'Ｒ', ctx()).value).toBe('Rental');
    expect(normaliseCell('vehicleHistory', '般', ctx()).value).toBe('General');
    expect(normaliseCell('vehicleHistory', 'Ｌ事', ctx()).value).toBe('Lease (business use)');

    expect(normaliseCell('model', 'ﾏｰﾁ', ctx()).value).toBe('March');
    expect(normaliseCell('model', 'NV200ﾊﾞﾈｯﾄﾊﾞﾝ5BF-VM20', ctx()).value).toBe('NV200 Vanette Van 5BF-VM20');
    expect(normaliseCell('model', 'ﾌｰｶﾞﾊｲﾌﾞﾘｯﾄﾞ', ctx()).value).toBe('Fuga Hybrid');
    expect(normaliseCell('modelCode', 'CBF-CS4E26改', ctx()).value).toBe('CBF-CS4E26 (modified)');
    expect(normaliseCell('grade', 'DX GL ｾｰﾌﾃｨﾊﾟｯｹｰｼﾞH/R', ctx()).value).toBe('DX GL Safety Package High Roof');
    expect(normaliseCell('grade', 'DX ｴﾏｰｼﾞｪﾝｼｰﾌﾞﾚｰｷ標準 2人乗', ctx()).value).toBe('DX Emergency Brake Standard 2-Seater');
    expect(normaliseCell('grade', '【ｵｽｽﾒ】DX GLﾊﾟｯｹｰｼﾞH/R', ctx()).value).toBe('[Recommended] DX GL Package High Roof');
    expect(normaliseCell('grade', 'VIP 3列車 ﾌﾞﾗｯｸﾚｻﾞｰｼｰﾄ', ctx()).value).toBe('VIP 3-Row Black Leather Seats');
    expect(normaliseCell('grade', 'J ｴﾏｰｼﾞｪﾝｼｰﾌﾞﾚｰｷﾚｽ', ctx()).value).toBe('J Without Emergency Brake');
    expect(normaliseCell('grade', 'DX H/R', ctx())).toEqual({ value: 'DX High Roof', translated: false });
    expect(normaliseCell('grade', 'AUTECH CROSSOVER FOUR 4WD', ctx()).value).toBe('AUTECH CROSSOVER FOUR 4WD');

    expect(normaliseCell('firstRegistration', 'R07.09 R10.09', ctx())).toEqual({
      value: '2025.09',
      translated: false,
      warning: 'The cell has two dates (R07.09 R10.09); the first is used. Check this value.',
    });
    expect(normaliseCell('firstRegistration', 'R03.11', ctx()).value).toBe('2021.11');
  });

  it('leaves unknown Japanese text to translation, then applies the value lists', () => {
    expect(normaliseCell('remarks', 'ナビ・バックカメラ付', ctx())).toMatchObject({ value: null, needsAi: true });
    expect(normaliseCell('model', 'ふしぎな車', ctx())).toMatchObject({ needsAi: true });
    expect(fromEnglish('fuelType', 'Petrol', 'ガス', ctx()).value).toBe('Gasoline');
    expect(fromEnglish('japanLocation', 'Yokohama yard', '横浜ヤード', ctx()).value).toBe('Yokohama');
    expect(fromEnglish('fuelType', 'Hydrogen', '水素', ctx())).toMatchObject({ value: null, warning: '"水素" isn\'t a known fuel. Choose one.' });
  });

  it('maps transmissions only when the code is exact; plain AT is a warning', () => {
    expect(transmissionCode('コラムAT')).toBe('CAT');
    expect(transmissionCode('フロアAT')).toBe('FAT');
    expect(transmissionCode('CVT')).toBe('CVT');
    expect(transmissionCode('5速フロアMT')).toBe('5FMT');
    expect(normaliseCell('transmission', 'AT', ctx())).toEqual({
      value: null,
      translated: false,
      warning: '"AT" isn\'t a known transmission code. Choose one.',
    });
  });
});

describe('vehicle list import: checks', () => {
  const field = (key: Parameters<typeof FIELD_BY_KEY.get>[0]) => FIELD_BY_KEY.get(key)!;
  const locations = ['Yokohama'];

  it('uses the browser wording', () => {
    expect(checkValue(field('vinChassis'), null, locations)).toBe('Required');
    expect(checkValue(field('odometerKm'), '84k', locations)).toBe('Whole number');
    expect(checkValue(field('odometerKm'), '5000001', locations)).toBe('At most 5,000,000');
    expect(checkValue(field('carCostJPY'), '0', locations)).toBe('At least 1');
    expect(checkValue(field('firstRegistration'), '2018', locations)).toBe('YYYY.MM');
    expect(checkValue(field('inspectionExpiry'), 'soon', locations)).toBe('Deregistered or YYYY.MM');
    expect(checkValue(field('fuelType'), 'Petrol', locations)).toBe('Choose a value');
    expect(checkValue(field('japanLocation'), 'Kobe', locations)).toBe('Choose a location');
    expect(checkValue(field('lotNo'), 'x'.repeat(33), locations)).toBe('At most 32 characters');
    expect(checkValue(field('remarks'), null, locations)).toBeNull();
  });

  it('accepts a complete row', () => {
    const values = {
      ...emptyValues(),
      vinChassis: 'DR17V-290631',
      model: 'NV100 Clipper',
      grade: 'DX',
      color: 'White',
      fuelType: 'Gasoline',
      odometerKm: '84000',
      firstRegistration: '2018.11',
      auctionCondition: 'R CC',
      carCostJPY: '230000',
      japanLocation: 'Yokohama',
    };
    expect(checkValues(values, locations)).toEqual([]);
    // Japan location is optional: without one the location charge is 0.
    expect(checkValues({ ...values, japanLocation: null }, locations)).toEqual([]);
    expect(checkValues({ ...values, grade: null }, locations)).toEqual([{ field: 'grade', message: 'Required' }]);
  });

  it('puts a row-level error on every row sharing a chassis', () => {
    const { problems, duplicates } = duplicateChassisProblems([
      { line: 2, vinChassis: 'AB-1' },
      { line: 3, vinChassis: 'ab-1' },
      { line: 4, vinChassis: 'CD-2' },
    ]);
    expect(duplicates).toEqual(['AB-1']);
    expect(problems.get(2)).toEqual([{ field: null, message: 'Same chassis No. as row 3' }]);
    expect(problems.get(3)).toEqual([{ field: null, message: 'Same chassis No. as row 2' }]);
    expect(problems.has(4)).toBe(false);
  });
});
