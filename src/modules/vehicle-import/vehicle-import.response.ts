import type {
  VehicleImportBatchStatus,
  VehicleImportIssueOutcome,
  VehicleImportIssueScope,
  VehicleImportSource,
} from '../../generated/prisma/enums.js';
import type { NfsVehicleCsvColumn } from './nfs-vehicle-csv.js';
import type { BatchCounts } from './vehicle-import.repository.js';
import type { ImportedVehicleSummary } from './vehicle-import.service.js';

export interface ImportBatchResponse {
  readonly id: string;
  readonly batchName: string;
  /** NFS_FOLDER: a batch folder. CSV_UPLOAD: a vehicle list from /admin/upload. */
  readonly source: VehicleImportSource;
  /** The uploaded file's name (CSV_UPLOAD only). */
  readonly fileName: string | null;
  readonly status: VehicleImportBatchStatus;
  readonly counts: BatchCounts;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
  /** Full name of the admin who ran it; null for rows from before imports ran from the portal. */
  readonly startedBy: string | null;
}

/** One line of a batch report: a rejected batch, vehicle or photo, or a flagged vehicle. */
export interface ImportIssueResponse {
  readonly scope: VehicleImportIssueScope;
  readonly outcome: VehicleImportIssueOutcome;
  /** Line of the vehicle file (the header is line 1). */
  readonly line: number | null;
  readonly chassisNumber: string | null;
  readonly fileName: string | null;
  readonly columnName: string | null;
  readonly message: string;
  /** The loaded vehicle a FLAGGED line is about. */
  readonly vehicleId: string | null;
}

export interface ImportBatchDetailResponse extends ImportBatchResponse {
  readonly issues: readonly ImportIssueResponse[];
}

export type RunImportResponse =
  | {
      readonly result: 'SKIPPED';
      /** ALREADY_PROCESSED: send corrections as a new batch. IN_PROGRESS: another run has it. */
      readonly reason: 'ALREADY_PROCESSED' | 'IN_PROGRESS';
      readonly batch: ImportBatchResponse | null;
    }
  | {
      readonly result: 'PROCESSED';
      readonly batch: ImportBatchDetailResponse;
      readonly vehicles: readonly ImportedVehicleSummary[];
    };

/** POST /vehicle-imports/check: the vehicle file checked on its own; nothing is written. */
export interface CheckVehicleFileResponse {
  readonly batchRejected: boolean;
  readonly batchErrors: readonly { readonly line: number | null; readonly message: string }[];
  /** Rows that would load: upload photos only for these chassis numbers. */
  readonly accepted: readonly { readonly line: number; readonly chassisNumber: string; readonly photoCount: number }[];
  readonly rejected: readonly {
    readonly line: number;
    readonly chassisNumber: string | null;
    readonly errors: readonly { readonly column: NfsVehicleCsvColumn | null; readonly message: string }[];
  }[];
}

type BatchRow = {
  readonly id: string;
  readonly batchName: string;
  readonly source: VehicleImportSource;
  readonly fileName: string | null;
  readonly status: VehicleImportBatchStatus;
  readonly startedAt: Date;
  readonly completedAt: Date | null;
  readonly startedBy: { readonly fullName: string } | null;
} & BatchCounts;

export function toImportBatchResponse(row: BatchRow): ImportBatchResponse {
  return {
    id: row.id,
    batchName: row.batchName,
    source: row.source,
    fileName: row.fileName,
    status: row.status,
    counts: {
      vehicleRows: row.vehicleRows,
      vehiclesCreated: row.vehiclesCreated,
      vehiclesUpdated: row.vehiclesUpdated,
      vehiclesRejected: row.vehiclesRejected,
      vehiclesFlagged: row.vehiclesFlagged,
      photosReceived: row.photosReceived,
      photosLoaded: row.photosLoaded,
      photosRejected: row.photosRejected,
    },
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    startedBy: row.startedBy?.fullName ?? null,
  };
}
