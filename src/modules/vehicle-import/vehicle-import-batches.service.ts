import { BadRequestException, Injectable, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { toCsv } from '../../common/csv/csv.js';
import { offsetArgs, toNumberedPage, type Page } from '../../common/http/pagination.js';
import { DatabaseService } from '../../database/database.service.js';
import { validateNfsVehicleCsv } from './nfs-vehicle-csv.js';
import { VehicleImportRepository } from './vehicle-import.repository.js';
import {
  toImportBatchResponse,
  type CheckVehicleFileResponse,
  type ImportBatchDetailResponse,
  type ImportBatchResponse,
  type RunImportResponse,
} from './vehicle-import.response.js';
import { photoManifestSchema, type ListImportBatchesQuery } from './vehicle-import.schemas.js';
import { VehicleImportService } from './vehicle-import.service.js';

/** A 500-vehicle file is well under 1 MB; anything this large is not a vehicle file. */
export const MAX_VEHICLE_FILE_BYTES = 5 * 1024 * 1024;
/** 20,000 entries of a few hundred bytes each, with room to spare. */
export const MAX_PHOTO_MANIFEST_BYTES = 8 * 1024 * 1024;

export interface UploadedPart {
  readonly originalname: string;
  readonly buffer: Buffer;
}

const REPORT_COLUMNS = ['batch', 'scope', 'outcome', 'line', 'chassis_number', 'file_name', 'column', 'message'];

/** The portal side of NFS Japan imports: run a batch, list batches, read and download reports. */
@Injectable()
export class VehicleImportBatchesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly repo: VehicleImportRepository,
    private readonly importer: VehicleImportService,
  ) {}

  /** Checks a vehicle file on its own, so the browser uploads photos only for rows that will load. */
  check(vehicles: UploadedPart | undefined): CheckVehicleFileResponse {
    const file = requirePart(vehicles, 'vehicles');
    const result = validateNfsVehicleCsv(file.buffer);
    if (result.batchRejected) return { batchRejected: true, batchErrors: result.batchErrors, accepted: [], rejected: [] };
    return {
      batchRejected: false,
      batchErrors: [],
      accepted: result.accepted.map((row) => ({ line: row.line, chassisNumber: row.chassisNumber, photoCount: row.photoCount })),
      rejected: result.rejected,
    };
  }

  /**
   * Runs one batch. File names are checked first (section 1): a wrong file picked in the browser is
   * a 400 and does not use up the batch name, which a rejected batch does for good.
   */
  async run(batchName: string, vehicles: UploadedPart | undefined, photos: UploadedPart | undefined): Promise<RunImportResponse> {
    const csv = requirePart(vehicles, 'vehicles');
    // The upload limit is set for the larger photo list; the vehicle file has its own.
    if (csv.buffer.length > MAX_VEHICLE_FILE_BYTES) throw new PayloadTooLargeException('The vehicle file is larger than 5 MB');
    const manifest = parseManifest(requirePart(photos, 'photos'));
    const expectedCsv = `vehicles_${batchName}.csv`;
    if (csv.originalname !== expectedCsv) {
      throw new BadRequestException(`The vehicle file for batch ${batchName} must be named ${expectedCsv}, not ${csv.originalname}`);
    }
    const zipName = new RegExp(`^photos_${batchName}(?:_part[1-9]\\d?)?\\.zip$`);
    const wrongZip = manifest.entries.find((e) => !zipName.test(e.zipName));
    if (wrongZip) {
      throw new BadRequestException(
        `The photo zip files for batch ${batchName} must be named photos_${batchName}.zip (or _part1, _part2 …), not ${wrongZip.zipName}`,
      );
    }

    const outcome = await this.importer.importBatch({ batchName, csvName: csv.originalname, csv: csv.buffer, entries: manifest.entries });
    if (outcome.result === 'SKIPPED') {
      const batch = outcome.batchId ? await this.findBatch(outcome.batchId) : null;
      return { result: 'SKIPPED', reason: outcome.reason, batch };
    }
    return { result: 'PROCESSED', batch: await this.findOne(outcome.batchId), vehicles: outcome.vehicles };
  }

  async list(query: ListImportBatchesQuery): Promise<Page<ImportBatchResponse>> {
    const page = query.page ?? 1;
    const { rows, total } = await this.db.asCurrentUser((tx) => this.repo.listBatches(tx, offsetArgs({ page, limit: query.limit })));
    return toNumberedPage(rows.map(toImportBatchResponse), total, page);
  }

  async findOne(id: string): Promise<ImportBatchDetailResponse> {
    const { batch, issues } = await this.db.asCurrentUser(async (tx) => ({
      batch: await this.repo.findBatch(tx, id),
      issues: await this.repo.listIssues(tx, id),
    }));
    if (!batch) throw new NotFoundException('Import batch not found');
    return { ...toImportBatchResponse(batch), issues };
  }

  /** The batch report as CSV, for Autohub to place in the shared drive's Errors folder (section 5). */
  async report(id: string): Promise<{ filename: string; csv: string }> {
    const batch = await this.findOne(id);
    const rows = batch.issues.map((i) => [batch.batchName, i.scope, i.outcome, i.line, i.chassisNumber, i.fileName, i.columnName, i.message]);
    if (rows.length === 0) rows.push([batch.batchName, 'BATCH', batch.status, null, null, null, null, 'Every vehicle and photo was loaded.']);
    return { filename: `report_${batch.batchName}.csv`, csv: toCsv(REPORT_COLUMNS, rows) };
  }

  private async findBatch(id: string): Promise<ImportBatchResponse | null> {
    const row = await this.db.asCurrentUser((tx) => this.repo.findBatch(tx, id));
    return row ? toImportBatchResponse(row) : null;
  }
}

function requirePart(part: UploadedPart | undefined, field: string): UploadedPart {
  if (!part?.buffer?.length) throw new BadRequestException(`A file is required (multipart field "${field}")`);
  return part;
}

function parseManifest(part: UploadedPart) {
  let json: unknown;
  try {
    json = JSON.parse(part.buffer.toString('utf8'));
  } catch {
    throw new BadRequestException('The "photos" part must be a JSON file');
  }
  const parsed = photoManifestSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new BadRequestException(`The "photos" list is not valid: ${issue ? `${issue.path.join('.')} ${issue.message}` : 'unknown error'}`);
  }
  return parsed.data;
}
