import { z } from 'zod';
import { csvListParam, pageQuerySchema, sortDirSchema } from '../../common/http/pagination.js';
import { VehicleStatus } from '../../generated/prisma/enums.js';
import { compactChassisKey, MAX_VEHICLE_IMAGES, MAX_ZIPS_PER_UPLOAD_BATCH } from './chassis-key.js';
import {
  BODY_TYPES,
  FUEL_TYPES,
  MIN_REG_YEAR,
  NPS_HISTORY,
  NPS_WELFARE,
  currentProgrammeYear,
  makeForModel,
  parseAuctionCondition,
  parseAuctionGrade,
  parseInspectionExpiry,
  parseTransmission,
  parseYearMonth,
} from './nps-fields.js';

export { FUEL_TYPES } from './nps-fields.js';
export const DRIVE_TYPES = ['2WD', '4WD', 'e-4ORCE AWD'] as const;
export const LETTER_GRADES = ['A', 'B', 'C', 'D'] as const;
export const ODOMETER_UNITS = ['km', 'mi'] as const;

export const MIN_YEAR = MIN_REG_YEAR;
/** Upper bound for year filters; a vehicle's own year is bounded by the current year. */
export const MAX_FILTER_YEAR = 2100;

const IMAGE_PAGE_HOSTS =
  /(^|\.)(pinterest\.[a-z.]+|pin\.it|instagram\.com|facebook\.com|fb\.com|drive\.google\.com|photos\.google\.com|photos\.app\.goo\.gl|dropbox\.com|onedrive\.live\.com|1drv\.ms|imgur\.com)$/i;
const GOOGLE_RESULT = /^(www\.)?google\.[a-z.]+$/i;

function matchOption<T extends string>(options: readonly T[], label: string) {
  return z
    .string()
    .trim()
    .transform((input, ctx): T => {
      const hit = options.find((opt) => opt.toLowerCase() === input.toLowerCase());
      if (!hit) {
        ctx.addIssue({ code: 'custom', message: `${label} must be one of: ${options.join(', ')}` });
        return z.NEVER;
      }
      return hit;
    });
}

function isSafeHttpsUrl(value: string): boolean {
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && u.hostname.includes('.');
  } catch {
    return false;
  }
}

export const httpsUrlSchema = z
  .string()
  .trim()
  .max(500)
  .refine(isSafeHttpsUrl, { message: 'Must be a valid https:// URL' });

export const safeImageUrlSchema = z
  .string()
  .trim()
  .max(1000)
  .superRefine((value, ctx) => {
    if (value.startsWith('/images/')) return;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      ctx.addIssue({ code: 'custom', message: 'Image link must be an https:// URL or /images/ path' });
      return;
    }
    if (url.protocol !== 'https:' || !url.hostname.includes('.')) {
      ctx.addIssue({ code: 'custom', message: 'Image link must start with https://' });
      return;
    }
    const host = url.hostname.replace(/^www\./, '');
    const isImgurFile = /^i\.imgur\.com$/i.test(url.hostname);
    if (!isImgurFile && (IMAGE_PAGE_HOSTS.test(host) || (GOOGLE_RESULT.test(url.hostname) && /\/(imgres|search)/.test(url.pathname)))) {
      ctx.addIssue({
        code: 'custom',
        message: 'Image link points to a web page instead of a direct image file',
      });
    }
  });

export const vehicleImageInputSchema = z
  .strictObject({
    storedFileId: z.uuid().optional(),
    url: safeImageUrlSchema.optional(),
  })
  .refine((img) => Boolean(img.storedFileId) !== Boolean(img.url), {
    message: 'Provide exactly one of storedFileId or url for each image',
  });

export type VehicleImageInput = z.infer<typeof vehicleImageInputSchema>;

export const vehicleChargeInputSchema = z.strictObject({
  label: z.string().trim().min(1).max(160),
  amountNZD: z.number().finite().positive().max(1_000_000),
});

export type VehicleChargeInput = z.infer<typeof vehicleChargeInputSchema>;

export const vehicleDocumentInputSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(255),
    type: z.string().trim().min(1).max(64),
    storedFileId: z.uuid().optional(),
    url: httpsUrlSchema.optional(),
    size: z.string().trim().min(1).max(32).optional(),
  })
  .refine((doc) => Boolean(doc.storedFileId) !== Boolean(doc.url), {
    message: 'Provide exactly one of storedFileId or url for each document',
  });

export type VehicleDocumentInput = z.infer<typeof vehicleDocumentInputSchema>;

const inspectionDateSchema = z.iso.date().refine((value) => value <= new Date().toISOString().slice(0, 10), {
  message: 'Inspection date cannot be in the future',
});

/** An empty or blank string counts as "not given" (the sheet leaves optional cells empty). */
const blankAsUndefined = (value: unknown) => (typeof value === 'string' && value.trim() === '' ? undefined : value);

/** A trimmed string normalised by `parse`; `problem` explains a value `parse` rejects. */
function parsedString(parse: (input: string) => string | null, problem: string, max: number) {
  return z
    .string()
    .trim()
    .min(1)
    .max(max)
    .transform((input, ctx): string => {
      const value = parse(input);
      if (value === null) {
        ctx.addIssue({ code: 'custom', message: `"${input}" ${problem}` });
        return z.NEVER;
      }
      return value;
    });
}

function optional<T extends z.ZodType>(schema: T) {
  return z.preprocess(blankAsUndefined, schema.optional());
}

/** Optional on update: `null` (or an empty string) clears the value. */
function clearable<T extends z.ZodType>(schema: T) {
  return z.preprocess((v) => (blankAsUndefined(v) === undefined && v !== undefined ? null : v), schema.nullable().optional());
}

const text = (max: number) => z.string().trim().min(1).max(max);

const transmissionSchema = parsedString(
  parseTransmission,
  'is not a transmission code, e.g. FAT, DAT, CAT, 5FMT, 5DMT or CVT',
  32,
);
const fuelTypeSchema = matchOption(FUEL_TYPES, 'Fuel type');
const auctionGradeSchema = parsedString(parseAuctionGrade, 'is not an auction grade (R, RA, S or 1 to 6)', 8);
const auctionConditionSchema = parsedString(
  (input) => parseAuctionCondition(input)?.value ?? null,
  'is not an auction grade / condition, e.g. 3.5 CC or R CB',
  16,
);
const firstRegistrationSchema = parsedString(
  (input) => {
    const parsed = parseYearMonth(input);
    return parsed && parsed.year >= MIN_REG_YEAR && parsed.year <= currentProgrammeYear() ? parsed.value : null;
  },
  `must be a year and month (YYYY.MM) between ${MIN_REG_YEAR} and this year`,
  10,
);
const inspectionExpirySchema = parsedString(
  parseInspectionExpiry,
  'must be Deregistered or a year and month (YYYY.MM)',
  16,
);
const yearSchema = z
  .number()
  .int()
  .min(MIN_YEAR)
  .refine((year) => year <= currentProgrammeYear() + 1, { message: 'Year cannot be later than next year' });
const doorsSchema = z.number().int().min(1).max(6);

const vehicleFieldsObject = z.strictObject({
  /** Left out: the server assigns the next NIS-<year>-<number> ID. */
  stockId: optional(text(64)),
  vinChassis: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .transform((s) => s.toUpperCase()),
  /** Left out: worked out from the model (Nissan unless a known Toyota / Suzuki / Daihatsu model). */
  make: optional(text(64)),
  model: text(120),
  grade: text(120),
  /** Required unless `firstRegistration` is given, which sets it. */
  year: yearSchema.optional(),
  odometerKm: z.number().int().min(0).max(5_000_000),
  odometerUnit: z.enum(ODOMETER_UNITS).default('km'),
  transmission: optional(transmissionSchema),
  color: text(64),
  fuelType: fuelTypeSchema,
  driveType: optional(matchOption(DRIVE_TYPES, 'Drive type')),
  engineCc: z.number().int().min(0).max(20_000).optional(),
  fuelEconomy: optional(text(64)),
  /** Hatchback, Sedan, SUV, Wagon, MPV, Van, Ute or Kei (any case). */
  bodyType: optional(matchOption(BODY_TYPES, 'Body type')),
  /** Required unless `auctionCondition` is given, whose first part sets it. */
  auctionGrade: optional(auctionGradeSchema),
  interiorGrade: optional(matchOption(LETTER_GRADES, 'Interior grade')),
  exteriorGrade: optional(matchOption(LETTER_GRADES, 'Exterior grade')),
  lotNo: optional(text(32)),
  modelCode: optional(text(64)),
  doors: doorsSchema.optional(),
  meter: optional(text(64)),
  firstRegistration: optional(firstRegistrationSchema),
  inspectionExpiry: optional(inspectionExpirySchema),
  welfareVehicle: optional(matchOption(NPS_WELFARE, 'Welfare vehicle')),
  vehicleHistory: optional(matchOption(NPS_HISTORY, 'Vehicle history')),
  auctionCondition: optional(auctionConditionSchema),
  remarks: optional(text(1000)),
  /** Internal Autohub note; never shown to dealers or Heiwa Auto. */
  memo: optional(text(2000)),
  overallCondition: optional(text(120)),
  conditionSummary: optional(text(1000)),
  inspectionDate: inspectionDateSchema.optional(),
  conditionReportUrl: httpsUrlSchema.optional(),
  location: optional(text(200)),
  /** A Settings location; left out, the vehicle has none yet and its location charge is 0. */
  japanLocation: optional(text(100)),
  knownDefects: z.array(z.string().trim().min(1).max(200)).max(50).default([]),
  carCostJPY: z.number().int().positive().max(1_000_000_000),
  stockReference: optional(text(64)),
  images: z.array(vehicleImageInputSchema).max(MAX_VEHICLE_IMAGES).default([]),
  /** Left out on a batch update: the vehicle keeps its charges. */
  vehicleCharges: z.array(vehicleChargeInputSchema).max(20).optional(),
  supportingDocuments: z.array(vehicleDocumentInputSchema).max(20).default([]),
});

type VehicleFieldsParsed = z.infer<typeof vehicleFieldsObject>;

/**
 * Fills the fields the NPS sheet implies: `year` from First Registration, `auctionGrade` from the
 * auction grade / condition, `make` from the model. Fails when neither source of a required value is given.
 */
function deriveNpsFields<T extends VehicleFieldsParsed>(input: T, ctx: z.RefinementCtx) {
  const registrationYear = input.firstRegistration ? Number(input.firstRegistration.slice(0, 4)) : undefined;
  const year = registrationYear ?? input.year;
  if (year === undefined) {
    ctx.addIssue({ code: 'custom', path: ['firstRegistration'], message: 'Provide First Registration (YYYY.MM) or year' });
  }
  const auctionGrade = input.auctionCondition ? parseAuctionCondition(input.auctionCondition)!.grade : input.auctionGrade;
  if (auctionGrade === undefined) {
    ctx.addIssue({ code: 'custom', path: ['auctionCondition'], message: 'Provide Auction Grade / Condition (e.g. 3.5 CC)' });
  }
  if (year === undefined || auctionGrade === undefined) return z.NEVER;
  return { ...input, year, auctionGrade, make: input.make ?? makeForModel(input.model) };
}

export const createVehicleSchema = vehicleFieldsObject
  .extend({ publish: z.boolean().default(false) })
  .transform((input, ctx) => deriveNpsFields(input, ctx));

export type CreateVehicleInput = z.infer<typeof createVehicleSchema>;

export const batchVehicleItemSchema = vehicleFieldsObject.transform((input, ctx) => deriveNpsFields(input, ctx));
export type BatchVehicleItemInput = z.infer<typeof batchVehicleItemSchema>;

export const batchCreateVehiclesSchema = z
  .strictObject({
    publish: z.boolean().default(false),
    /**
     * When true, rows that match an existing vehicle update it instead of failing the batch with 409.
     * With a Stock ID, the Stock ID and chassis must both belong to the same unsold vehicle (active,
     * or withdrawn when no active vehicle uses either). Without one (the NPS sheet), the chassis
     * decides: the active vehicle with that chassis, else the latest withdrawn one.
     */
    upsert: z.boolean().default(false),
    vehicles: z.array(batchVehicleItemSchema).min(1).max(100),
  })
  .superRefine((batch, ctx) => {
    const seenStock = new Set<string>();
    const seenVin = new Set<string>();
    for (const [i, item] of batch.vehicles.entries()) {
      if (item.stockId) {
        const stockKey = item.stockId.toLowerCase();
        if (seenStock.has(stockKey)) {
          ctx.addIssue({
            code: 'custom',
            path: ['vehicles', i, 'stockId'],
            message: `Duplicate Stock ID "${item.stockId}" in batch`,
          });
        }
        seenStock.add(stockKey);
      }

      const vinKey = item.vinChassis.trim().toUpperCase();
      if (seenVin.has(vinKey)) {
        ctx.addIssue({
          code: 'custom',
          path: ['vehicles', i, 'vinChassis'],
          message: `Duplicate Chassis No. "${item.vinChassis}" in batch`,
        });
      }
      seenVin.add(vinKey);
    }
  });

export type BatchCreateVehiclesInput = z.infer<typeof batchCreateVehiclesSchema>;

export const updateVehicleSchema = z
  .strictObject({
    stockId: text(64).optional(),
    vinChassis: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .transform((s) => s.toUpperCase())
      .optional(),
    make: text(64).optional(),
    model: text(120).optional(),
    grade: text(120).optional(),
    year: yearSchema.optional(),
    odometerKm: z.number().int().min(0).max(5_000_000).optional(),
    odometerUnit: z.enum(ODOMETER_UNITS).optional(),
    transmission: clearable(transmissionSchema),
    color: text(64).optional(),
    fuelType: fuelTypeSchema.optional(),
    driveType: clearable(matchOption(DRIVE_TYPES, 'Drive type')),
    engineCc: z.number().int().min(0).max(20_000).nullable().optional(),
    fuelEconomy: clearable(text(64)),
    bodyType: clearable(matchOption(BODY_TYPES, 'Body type')),
    auctionGrade: auctionGradeSchema.optional(),
    interiorGrade: clearable(matchOption(LETTER_GRADES, 'Interior grade')),
    exteriorGrade: clearable(matchOption(LETTER_GRADES, 'Exterior grade')),
    lotNo: clearable(text(32)),
    modelCode: clearable(text(64)),
    doors: doorsSchema.nullable().optional(),
    meter: clearable(text(64)),
    firstRegistration: clearable(firstRegistrationSchema),
    inspectionExpiry: clearable(inspectionExpirySchema),
    welfareVehicle: clearable(matchOption(NPS_WELFARE, 'Welfare vehicle')),
    vehicleHistory: clearable(matchOption(NPS_HISTORY, 'Vehicle history')),
    auctionCondition: clearable(auctionConditionSchema),
    remarks: clearable(text(1000)),
    memo: clearable(text(2000)),
    overallCondition: clearable(text(120)),
    conditionSummary: clearable(text(1000)),
    inspectionDate: inspectionDateSchema.nullable().optional(),
    conditionReportUrl: httpsUrlSchema.nullable().optional(),
    location: text(200).optional(),
    /** null or '' clears it: the location charge is then 0. */
    japanLocation: clearable(text(100)),
    knownDefects: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    carCostJPY: z.number().int().positive().max(1_000_000_000).optional(),
    stockReference: clearable(text(64)),
    images: z.array(vehicleImageInputSchema).max(MAX_VEHICLE_IMAGES).optional(),
    vehicleCharges: z.array(vehicleChargeInputSchema).max(20).optional(),
    supportingDocuments: z.array(vehicleDocumentInputSchema).max(20).optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'Provide at least one field to update',
  })
  .transform((input) => ({
    ...input,
    // First Registration sets the year; the auction grade / condition sets the grade.
    ...(input.firstRegistration ? { year: Number(input.firstRegistration.slice(0, 4)) } : {}),
    ...(input.auctionCondition ? { auctionGrade: parseAuctionCondition(input.auctionCondition)!.grade } : {}),
  }));

export type UpdateVehicleInput = z.infer<typeof updateVehicleSchema>;

export const withdrawVehicleSchema = z.strictObject({
  reason: z.string().trim().min(1).max(500),
});

export type WithdrawVehicleInput = z.infer<typeof withdrawVehicleSchema>;

export const vehicleIdParamSchema = z.uuid();

/** Sort keys of the admin catalogue (column heads) and the dealer stock (sort dropdown). */
export const VEHICLE_SORT_KEYS = ['default', 'vehicle', 'status', 'km', 'updated', 'price', 'newest', 'endingSoon'] as const;
export type VehicleSortKey = (typeof VEHICLE_SORT_KEYS)[number];

const isoDateTime = z.iso.datetime({ offset: true });

/**
 * Vehicle list filters, shared by the list, its counts and its facets. Multi-value filters take a
 * comma-separated list (any of). Ranges are inclusive. `status` uses the status a person sees: an
 * AVAILABLE vehicle whose listing has ended counts as WITHDRAWN, and AVAILABLE means live.
 */
const vehicleFilterShape = {
  status: z.enum(VehicleStatus).optional(),
  model: csvListParam(120),
  make: csvListParam(64),
  fuelType: csvListParam(32),
  transmission: csvListParam(32),
  driveType: csvListParam(32),
  color: csvListParam(64),
  japanLocation: csvListParam(100),
  /** e.g. `4,4.5,R`. */
  auctionGrade: csvListParam(8),
  /** e.g. `General,Rental`. */
  vehicleHistory: csvListParam(32),
  minYear: z.coerce.number().int().min(MIN_YEAR).max(MAX_FILTER_YEAR).optional(),
  maxYear: z.coerce.number().int().min(MIN_YEAR).max(MAX_FILTER_YEAR).optional(),
  minKm: z.coerce.number().int().min(0).optional(),
  maxKm: z.coerce.number().int().min(0).optional(),
  /** Total Buy Price in NZD (for SOLD vehicles, the price they sold for). */
  minPrice: z.coerce.number().min(0).optional(),
  maxPrice: z.coerce.number().min(0).optional(),
  /** Live listings ending within this many hours. */
  maxHoursLeft: z.coerce.number().min(0).max(10_000).optional(),
  /** Period on `publishedAt` (default) or `soldAt`; `from` inclusive, `to` exclusive. */
  periodBy: z.enum(['published', 'sold']).default('published'),
  from: isoDateTime.optional(),
  to: isoDateTime.optional(),
  /** Stock ID, chassis, lot no., model code, make, model, grade, colour, auction condition and more. */
  search: z.string().trim().max(120).optional(),
  /** `false` lists vehicles with no photo yet (the "Missing images" toggle). */
  hasImages: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional(),
};

type RangeCheckable = {
  minYear?: number;
  maxYear?: number;
  minKm?: number;
  maxKm?: number;
  minPrice?: number;
  maxPrice?: number;
  from?: string;
  to?: string;
};

function checkRanges(q: RangeCheckable, ctx: z.RefinementCtx) {
  const pairs: [keyof RangeCheckable, keyof RangeCheckable][] = [
    ['minYear', 'maxYear'],
    ['minKm', 'maxKm'],
    ['minPrice', 'maxPrice'],
  ];
  for (const [min, max] of pairs) {
    const lo = q[min];
    const hi = q[max];
    if (lo !== undefined && hi !== undefined && Number(lo) > Number(hi)) {
      ctx.addIssue({ code: 'custom', path: [max], message: `${max} must not be less than ${min}` });
    }
  }
  if (q.from && q.to && Date.parse(q.from) > Date.parse(q.to)) {
    ctx.addIssue({ code: 'custom', path: ['to'], message: 'to must not be before from' });
  }
}

export const listVehiclesQuerySchema = pageQuerySchema
  .extend(vehicleFilterShape)
  .extend({
    /** Needs numbered pages (`page`) unless `default`. */
    sort: z.enum(VEHICLE_SORT_KEYS).default('default'),
    /** Defaults per key, as the frontend: vehicle/status/km/endingSoon asc, the others desc. */
    dir: sortDirSchema,
  })
  .superRefine(checkRanges);

export type ListVehiclesQuery = z.infer<typeof listVehiclesQuerySchema>;

/** Filters without status, paging or sort: for GET /vehicles/counts and /vehicles/facets. */
export const vehicleFacetsQuerySchema = z.strictObject(vehicleFilterShape).superRefine(checkRanges);

export type VehicleFilterQuery = z.infer<typeof vehicleFacetsQuerySchema>;

// --- Bulk photos & saved auto-match queue -------------------------------------

/** A chassis / VIN as the admin's archive or folder named it; must hold at least one letter or digit. */
const chassisKeyInputSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((s) => /[A-Za-z0-9]/.test(s), { message: 'Chassis / VIN must contain letters or digits' });

export const matchVehiclePhotosSchema = z.strictObject({
  keys: z.array(chassisKeyInputSchema).min(1).max(500),
});

export type MatchVehiclePhotosInput = z.infer<typeof matchVehiclePhotosSchema>;

export const submitVehiclePhotosSchema = z
  .strictObject({
    groups: z
      .array(
        z.strictObject({
          key: chassisKeyInputSchema,
          archiveName: z.string().trim().min(1).max(255),
          storedFileIds: z.array(z.uuid()).min(1).max(50),
        }),
      )
      .min(1)
      .max(200),
    /** Save groups that match no vehicle to the auto-match queue (default) instead of skipping them. */
    queueUnmatched: z.boolean().default(true),
  })
  .superRefine((input, ctx) => {
    const seen = new Set<string>();
    for (const [i, group] of input.groups.entries()) {
      const key = compactChassisKey(group.key);
      if (seen.has(key)) {
        ctx.addIssue({ code: 'custom', path: ['groups', i, 'key'], message: `Chassis / VIN "${group.key}" appears twice` });
      }
      seen.add(key);
    }
  });

export type SubmitVehiclePhotosInput = z.infer<typeof submitVehiclePhotosSchema>;

export const photoQueueEntryIdParamSchema = z.uuid();

// --- Bulk-image upload logs ------------------------------------------------------

export { MAX_ZIPS_PER_UPLOAD_BATCH } from './chassis-key.js';
export const PHOTO_UPLOAD_RESULTS = ['ATTACHED', 'WAITING', 'NO_NEW', 'EMPTY'] as const;
/** Clock skew allowed between the admin's browser and the server. */
const CLIENT_CLOCK_SKEW_MS = 5 * 60_000;

const notInFuture = (value: string) => Date.parse(value) <= Date.now() + CLIENT_CLOCK_SKEW_MS;

const photoUploadLogItemSchema = z
  .strictObject({
    fileName: z.string().trim().min(1).max(255),
    /** Chassis No. read from the .zip file name. */
    chassis: z.string().trim().min(1).max(64),
    result: z.enum(PHOTO_UPLOAD_RESULTS),
    /** Valid images found in the .zip. */
    photos: z.number().int().min(0).max(500),
    /** Photos newly attached to the vehicle (or kept for it when WAITING). */
    added: z.number().int().min(0).max(500),
    /** Files in the .zip that were not usable images. */
    ignored: z.number().int().min(0).max(10_000),
    /** The vehicle the photos went to (ATTACHED, or NO_NEW on a vehicle). */
    vehicleId: z.uuid().optional(),
    /** Why an EMPTY .zip had nothing to upload. */
    reason: z.string().trim().min(1).max(200).optional(),
    uploadedAt: z.iso.datetime({ offset: true }).refine(notInFuture, { message: 'uploadedAt is in the future' }).optional(),
    /** Every image extracted from the .zip; `storedFileId` is the uploaded file, when it was uploaded. */
    images: z
      .array(
        z.strictObject({
          name: z.string().trim().min(1).max(255),
          storedFileId: z.uuid().optional(),
          existing: z.boolean().optional(),
        }),
      )
      .max(500)
      .default([]),
  })
  .superRefine((item, ctx) => {
    const issue = (message: string, path: string) => ctx.addIssue({ code: 'custom', path: [path], message });
    if (item.added > item.photos) issue('added cannot exceed photos', 'added');
    switch (item.result) {
      case 'ATTACHED':
        if (!item.vehicleId) issue('ATTACHED needs the vehicleId the photos went to', 'vehicleId');
        if (item.added === 0) issue('ATTACHED means at least one photo was added', 'added');
        break;
      case 'WAITING':
        if (item.vehicleId) issue('WAITING photos have no vehicle yet', 'vehicleId');
        if (item.added === 0) issue('WAITING means at least one photo was kept', 'added');
        break;
      case 'NO_NEW':
        if (item.added !== 0) issue('NO_NEW means no photo was added', 'added');
        break;
      case 'EMPTY':
        if (item.photos !== 0 || item.added !== 0) issue('EMPTY means the .zip had no usable photos', 'photos');
        if (item.vehicleId) issue('EMPTY uploads have no vehicle', 'vehicleId');
        break;
    }
  });

export const recordPhotoUploadLogSchema = z
  .strictObject({
    startedAt: z.iso.datetime({ offset: true }).refine(notInFuture, { message: 'startedAt is in the future' }),
    completedAt: z.iso.datetime({ offset: true }).refine(notInFuture, { message: 'completedAt is in the future' }),
    items: z.array(photoUploadLogItemSchema).min(1).max(MAX_ZIPS_PER_UPLOAD_BATCH),
  })
  .refine((log) => Date.parse(log.completedAt) >= Date.parse(log.startedAt), {
    path: ['completedAt'],
    message: 'completedAt must not be before startedAt',
  });

export type RecordPhotoUploadLogInput = z.infer<typeof recordPhotoUploadLogSchema>;

export const listPhotoUploadLogsQuerySchema = pageQuerySchema.extend({
  /** Matches a .zip file name or chassis in the batch (case-insensitive). */
  search: z.string().trim().min(1).max(120).optional(),
  result: z.enum(PHOTO_UPLOAD_RESULTS).optional(),
});

export type ListPhotoUploadLogsQuery = z.infer<typeof listPhotoUploadLogsQuerySchema>;

export const photoUploadLogIdParamSchema = z.uuid();
