import { Injectable, Logger } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { DatabaseService } from '../../database/database.service.js';
import { isUniqueViolation } from '../../database/prisma-errors.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { SettingsService } from '../settings/settings.service.js';
import { compactChassisKey } from '../vehicles/chassis-key.js';
import { currentProgrammeYear, nextStockIds, stockIdPrefix } from '../vehicles/nps-fields.js';
import { VehiclesRepository } from '../vehicles/vehicles.repository.js';
import { checkUploadedPhoto } from './nfs-photo-check.js';
import { planBatchPhotos, type PlannedVehiclePhotos, type ZipPhotoSource } from './nfs-photos.js';
import { validateNfsVehicleCsv, type NfsVehicleRow } from './nfs-vehicle-csv.js';
import {
  VehicleImportRepository,
  type BatchCounts,
  type ImportTarget,
  type NewImportIssue,
} from './vehicle-import.repository.js';

/** Section 1: upload date, underscore, B + two-digit batch number. */
export const BATCH_NAME = /^\d{4}-\d{2}-\d{2}_B\d{2}$/;
const IMPORT_FLAG_MAX = 200;
const AUDIT_LIST_LIMIT = 50;

/** One batch folder, as the admin's browser read it: the vehicle file, and the zip entries it uploaded. */
export interface ImportBatchInput {
  readonly batchName: string;
  /** File name of the vehicle data file, for the report. */
  readonly csvName: string;
  readonly csv: Uint8Array;
  /** Every entry of the photo zip file(s), with the stored file id of each photo uploaded. */
  readonly entries: readonly ZipPhotoSource[];
}

export interface ImportedVehicleSummary {
  readonly chassisNumber: string;
  readonly vehicleId: string;
  readonly stockId: string;
  readonly action: 'CREATED' | 'UPDATED';
  readonly photos: number;
  readonly flags: readonly string[];
}

export type ImportBatchOutcome =
  | {
      readonly result: 'SKIPPED';
      readonly batchId: string | null;
      readonly reason: 'ALREADY_PROCESSED' | 'IN_PROGRESS';
    }
  | {
      readonly result: 'PROCESSED';
      readonly batchId: string;
      readonly status: 'COMPLETED' | 'REJECTED' | 'FAILED';
      readonly counts: BatchCounts;
      readonly vehicles: readonly ImportedVehicleSummary[];
      /** Everything the batch report lists, in order. */
      readonly issues: readonly NewImportIssue[];
    };

/** A photo that passed every check, waiting for its vehicle's transaction. */
interface CheckedPhoto {
  readonly sequence: number;
  readonly fileId: string;
}

/** A vehicle the import cannot save after all (sold meanwhile, chassis taken); not an unexpected error. */
class VehicleSkipped extends Error {}

/** Everything one run collects before it is written to the batch. */
class BatchRun {
  status: 'COMPLETED' | 'REJECTED' | 'FAILED' = 'COMPLETED';
  readonly issues: NewImportIssue[] = [];
  readonly vehicles: (ImportedVehicleSummary & { readonly fileIds: readonly string[] })[] = [];
  vehicleRows = 0;
  vehiclesRejected = 0;
  photosReceived = 0;
  photosRejected = 0;

  rejectVehicle(row: { line?: number | null; chassisNumber: string | null }, message: string, columnName?: string | null) {
    this.issues.push({ scope: 'VEHICLE', outcome: 'REJECTED', line: row.line ?? null, chassisNumber: row.chassisNumber, columnName, message });
  }

  rejectPhoto(fileName: string, chassisNumber: string | null, message: string) {
    this.photosRejected += 1;
    this.issues.push({ scope: 'PHOTO', outcome: 'REJECTED', fileName, chassisNumber, message });
  }

  counts(): BatchCounts {
    const created = this.vehicles.filter((v) => v.action === 'CREATED').length;
    return {
      vehicleRows: this.vehicleRows,
      vehiclesCreated: created,
      vehiclesUpdated: this.vehicles.length - created,
      vehiclesRejected: this.vehiclesRejected,
      vehiclesFlagged: this.vehicles.filter((v) => v.flags.length > 0).length,
      photosReceived: this.photosReceived,
      photosLoaded: this.vehicles.reduce((sum, v) => sum + v.photos, 0),
      photosRejected: this.photosRejected,
    };
  }
}

/**
 * Loads one NFS Japan batch folder (vehicles_<batch>.csv + photos_<batch>.zip) into the portal as
 * DRAFT vehicles for Autohub to review and publish, following the file specification. An admin
 * runs it from the portal: the browser opens the zip file(s), uploads the photos straight to storage
 * (DirectUploadService) and sends the vehicle file with the list of zip entries.
 *
 *  1. The vehicle file is checked; a file-level problem rejects the whole batch.
 *  2. The zip entry names are matched to the accepted rows by chassis number.
 *  3. Each matched photo's upload is checked (the importer's own, JPEG or PNG, at most 10 MB, not
 *     infected); a small or portrait photo flags its vehicle.
 *  4. Each vehicle is saved in its own transaction with its photos: a new chassis number becomes a
 *     DRAFT vehicle; an unsold one is updated and its photos replaced; a sold one is rejected.
 *  5. Uploads the batch did not use are released for the maintenance purge, and the batch's counts
 *     and every rejected or flagged item are recorded for the report.
 *
 * Runs as the signed-in admin (RLS applies), who is recorded as `startedByUserId`.
 */
@Injectable()
export class VehicleImportService {
  private readonly logger = new Logger(VehicleImportService.name);

  constructor(
    private readonly db: DatabaseService,
    private readonly repo: VehicleImportRepository,
    private readonly vehicles: VehiclesRepository,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
  ) {}

  async importBatch(input: ImportBatchInput): Promise<ImportBatchOutcome> {
    if (!BATCH_NAME.test(input.batchName)) {
      throw new Error(`"${input.batchName}" is not a batch folder name (YYYY-MM-DD_BNN)`);
    }
    const userId = this.requirePrincipal().userId;
    const claim = await this.db.asCurrentUser((tx) => this.repo.claimBatch(tx, input.batchName, userId, new Date()));
    if (!claim.claimed) return { result: 'SKIPPED', batchId: claim.batchId, reason: claim.reason };

    const run = new BatchRun();
    try {
      await this.process(claim.batchId, input, userId, run);
    } catch (error) {
      // Logged in full on the server; the batch report only says that the run stopped.
      this.logger.error(`Import of batch ${input.batchName} stopped`, error instanceof Error ? error.stack : String(error));
      run.status = 'FAILED';
      run.issues.push({
        scope: 'BATCH',
        outcome: 'REJECTED',
        message: 'Processing stopped on an unexpected error. Run the batch again; if it fails again, contact support.',
      });
    }

    const counts = run.counts();
    const used = new Set(run.vehicles.flatMap((v) => v.fileIds));
    const unused = [...new Set(input.entries.flatMap((e) => (e.fileId ? [e.fileId] : [])))].filter((id) => !used.has(id));
    await this.db.asCurrentUser(async (tx) => {
      await this.repo.addIssues(tx, claim.batchId, run.issues);
      await this.repo.finishBatch(tx, claim.batchId, run.status, counts, new Date());
      // A FAILED batch is run again with the same uploads: keep them until then.
      if (run.status !== 'FAILED') await this.repo.releaseUnusedUploads(tx, unused, userId);
      await this.audit.record(tx, {
        action: AuditAction.VehicleImportBatchFinished,
        outcome: run.status === 'COMPLETED' ? 'SUCCESS' : 'FAILURE',
        target: { type: 'vehicle_import_batch', id: claim.batchId },
        metadata: {
          batchName: input.batchName,
          status: run.status,
          ...counts,
          stockIds: run.vehicles.map((v) => v.stockId).slice(0, AUDIT_LIST_LIMIT),
        },
      });
    });

    return {
      result: 'PROCESSED',
      batchId: claim.batchId,
      status: run.status,
      counts,
      vehicles: run.vehicles.map(({ fileIds: _fileIds, ...vehicle }) => vehicle),
      issues: run.issues,
    };
  }

  private async process(batchId: string, input: ImportBatchInput, userId: string, run: BatchRun): Promise<void> {
    // 1. Vehicle data file -------------------------------------------------------------
    const csv = validateNfsVehicleCsv(input.csv);
    if (csv.batchRejected) {
      run.status = 'REJECTED';
      for (const error of csv.batchErrors) {
        run.issues.push({ scope: 'BATCH', outcome: 'REJECTED', fileName: input.csvName, line: error.line, message: error.message });
      }
      return;
    }
    run.vehicleRows = csv.accepted.length + csv.rejected.length;
    for (const row of csv.rejected) {
      run.vehiclesRejected += 1;
      for (const error of row.errors) run.rejectVehicle(row, error.column ? `${error.column} ${error.message}` : error.message, error.column);
    }

    // 2. Match photo file names to vehicles ----------------------------------------------
    const plan = planBatchPhotos({
      vehicles: csv.accepted,
      rejectedChassisNumbers: csv.rejected.flatMap((r) => (r.chassisNumber ? [r.chassisNumber] : [])),
      entries: input.entries,
    });
    run.photosReceived = input.entries.length - plan.ignored;
    run.photosRejected += plan.photosOfRejectedVehicles;
    for (const issue of plan.issues) run.rejectPhoto(issue.fileName, issue.chassisNumber, issue.message);

    const rowsByChassis = new Map(csv.accepted.map((row) => [row.chassisNumber, row]));
    for (const chassisNumber of plan.vehiclesWithoutPhotos) {
      run.vehiclesRejected += 1;
      run.rejectVehicle(rowsByChassis.get(chassisNumber)!, 'has no photos in the zip; every vehicle needs at least one');
    }

    // 3. Vehicles the portal cannot take (sold, unknown Japan location) -------------------
    const eligible = await this.checkAgainstPortal(plan.vehicles, rowsByChassis, run);

    // 4. The uploaded photos ----------------------------------------------------------
    const { photos, notes } = await this.checkPhotos(eligible.map((e) => e.planned), userId, run);

    // 5. Vehicles: one transaction each ------------------------------------------------
    for (const { planned, japanLocation } of eligible) {
      const row = rowsByChassis.get(planned.chassisNumber)!;
      const checked = photos.get(planned.chassisNumber) ?? [];
      if (checked.length === 0) {
        run.vehiclesRejected += 1;
        run.rejectVehicle(row, 'has no usable photos; every photo supplied for it was rejected');
        continue;
      }
      const flags = [...planned.flags, ...(notes.get(planned.chassisNumber) ?? [])];
      await this.saveVehicle(batchId, row, japanLocation, checked, flags, run);
    }
  }

  /** Drops vehicles that are sold, or whose Japan location has no charge in Settings; keeps CSV order. */
  private async checkAgainstPortal(
    planned: readonly PlannedVehiclePhotos[],
    rows: ReadonlyMap<string, NfsVehicleRow>,
    run: BatchRun,
  ): Promise<{ planned: PlannedVehiclePhotos; japanLocation: string }[]> {
    const { targets, locations } = await this.db.asCurrentUser(async (tx) => ({
      targets: await this.repo.findTargets(tx, planned.map((p) => compactChassisKey(p.chassisNumber))),
      locations: (await this.settings.getSnapshot(tx)).pricing.locationCharges.map((l) => l.location),
    }));

    const eligible: { planned: PlannedVehiclePhotos; japanLocation: string }[] = [];
    for (const vehicle of planned) {
      const row = rows.get(vehicle.chassisNumber)!;
      const target = targets.get(compactChassisKey(vehicle.chassisNumber));
      const japanLocation = locations.find((l) => l.trim().toLowerCase() === row.japanLocation.toLowerCase());
      if (target?.status === 'SOLD') {
        run.vehiclesRejected += 1;
        run.rejectVehicle(row, `is already sold (stock ID ${target.stockId}); a sold vehicle cannot be updated`);
      } else if (!japanLocation) {
        run.vehiclesRejected += 1;
        run.rejectVehicle(
          row,
          `japan_location ${row.japanLocation} has no location charge in the portal settings; Autohub must add it before this vehicle can be loaded`,
          'japan_location',
        );
      } else {
        eligible.push({ planned: vehicle, japanLocation });
      }
    }
    return eligible;
  }

  /**
   * Checks the upload behind each matched photo. Returns, per chassis number, the photos that pass
   * and the ways they fall short of the standard (they still load, and flag the vehicle).
   */
  private async checkPhotos(
    planned: readonly PlannedVehiclePhotos[],
    userId: string,
    run: BatchRun,
  ): Promise<{ photos: Map<string, CheckedPhoto[]>; notes: Map<string, string[]> }> {
    const fileIds = [...new Set(planned.flatMap((v) => v.photos.map((p) => p.fileId)))];
    const files = await this.db.asCurrentUser((tx) => this.repo.findUploadedPhotos(tx, fileIds));
    const photos = new Map<string, CheckedPhoto[]>();
    const notes = new Map<string, string[]>();
    const firstUseOf = new Map<string, string>();

    for (const vehicle of planned) {
      for (const photo of vehicle.photos) {
        const earlier = firstUseOf.get(photo.fileId);
        if (earlier) {
          run.rejectPhoto(photo.entryName, vehicle.chassisNumber, `was sent as the same upload as ${earlier}`);
          continue;
        }
        firstUseOf.set(photo.fileId, photo.entryName);
        const check = checkUploadedPhoto(files.get(photo.fileId), userId);
        if (!check.ok) {
          run.rejectPhoto(photo.entryName, vehicle.chassisNumber, check.reason);
          continue;
        }
        photos.set(vehicle.chassisNumber, [...(photos.get(vehicle.chassisNumber) ?? []), { sequence: photo.sequence, fileId: photo.fileId }]);
        if (check.notes.length > 0) {
          notes.set(vehicle.chassisNumber, [
            ...(notes.get(vehicle.chassisNumber) ?? []),
            ...check.notes.map((note) => `photo ${photo.entryName} ${note}`),
          ]);
        }
      }
    }
    return { photos, notes };
  }

  private async saveVehicle(
    batchId: string,
    row: NfsVehicleRow,
    japanLocation: string,
    photos: readonly CheckedPhoto[],
    flags: readonly string[],
    run: BatchRun,
  ): Promise<void> {
    const fileIds = [...photos].sort((a, b) => a.sequence - b.sequence).map((p) => p.fileId);
    const importFlag = flags.length > 0 ? clip(flags.join('; '), IMPORT_FLAG_MAX) : null;
    try {
      const saved = await this.db.asCurrentUser(async (tx) => {
        const target: ImportTarget | undefined = (await this.repo.findTargets(tx, [compactChassisKey(row.chassisNumber)])).values().next().value;
        if (target?.status === 'SOLD') throw new VehicleSkipped(`is already sold (stock ID ${target.stockId}); a sold vehicle cannot be updated`);

        const data = { row, japanLocation, batchId, importFlag, storedFileIds: fileIds };
        let vehicleId: string;
        let stockId: string;
        let action: 'CREATED' | 'UPDATED';
        if (target) {
          if (!(await this.repo.updateVehicle(tx, target.id, data))) {
            throw new VehicleSkipped('was sold or withdrawn while the batch was being loaded; it was not updated');
          }
          ({ id: vehicleId, stockId } = target);
          action = 'UPDATED';
        } else {
          const prefix = stockIdPrefix(currentProgrammeYear());
          stockId = nextStockIds(prefix, await this.vehicles.highestStockNumber(tx, prefix), 1)[0]!;
          vehicleId = (await this.repo.createVehicle(tx, stockId, data)).id;
          action = 'CREATED';
        }

        await this.audit.record(tx, {
          action: AuditAction.VehicleImported,
          outcome: 'SUCCESS',
          target: { type: 'vehicle', id: vehicleId },
          metadata: { batchId, stockId, action, photos: fileIds.length, flagged: flags.length > 0 },
        });
        return { vehicleId, stockId, action };
      });

      run.vehicles.push({ chassisNumber: row.chassisNumber, ...saved, photos: fileIds.length, flags, fileIds });
      for (const flag of flags) {
        run.issues.push({
          scope: 'VEHICLE',
          outcome: 'FLAGGED',
          line: row.line,
          chassisNumber: row.chassisNumber,
          vehicleId: saved.vehicleId,
          message: flag,
        });
      }
    } catch (error) {
      const known = error instanceof VehicleSkipped || isUniqueViolation(error);
      if (!known) throw error;
      run.vehiclesRejected += 1;
      run.rejectVehicle(
        row,
        error instanceof VehicleSkipped ? error.message : 'could not be saved: its chassis number is already used by another vehicle in the portal',
      );
    }
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('VehicleImportService requires an authenticated principal');
    return principal;
  }
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}
