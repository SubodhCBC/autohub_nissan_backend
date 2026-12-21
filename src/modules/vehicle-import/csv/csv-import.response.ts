import type { FieldProblem, ImportFieldKey, ImportValues } from './import-fields.js';

export interface ExtractColumnResponse {
  /** Position in the file, from 0. */
  readonly index: number;
  readonly header: string;
  /** Null only when the header is already English. */
  readonly headerEn: string | null;
  readonly field: ImportFieldKey | null;
  readonly confidence: number;
}

export interface ExtractRowResponse {
  readonly line: number;
  /** UPDATE: the chassis matches an unsold vehicle (`existingVehicleId`). */
  readonly mode: 'CREATE' | 'UPDATE';
  readonly existingVehicleId: string | null;
  readonly values: ImportValues;
  /** The cell as written, for each field whose value was translated, converted or re-formatted. */
  readonly original: Partial<Record<ImportFieldKey, string>>;
  readonly translated: readonly ImportFieldKey[];
  readonly errors: readonly FieldProblem[];
  readonly warnings: readonly FieldProblem[];
}

export interface ExtractStatsResponse {
  readonly rowCount: number;
  readonly validCount: number;
  readonly issueCount: number;
  readonly newCount: number;
  readonly updateCount: number;
  readonly translatedCells: number;
  readonly missing: readonly { readonly field: ImportFieldKey; readonly count: number }[];
  readonly unmatchedColumns: readonly string[];
  readonly duplicateChassis: readonly string[];
}

/** POST /vehicle-imports/extract. */
export interface ExtractResponse {
  readonly columns: readonly ExtractColumnResponse[];
  readonly rows: readonly ExtractRowResponse[];
  readonly stats: ExtractStatsResponse;
}

/** POST /vehicle-imports/commit (201). */
export interface CommitResponse {
  readonly importBatchId: string;
  readonly publish: boolean;
  readonly createdCount: number;
  readonly updatedCount: number;
  /** Sum of the vehicles' totalBuyPriceNZD, priced with the current settings. */
  readonly totalNZD: number;
  readonly vehicles: readonly {
    readonly line: number;
    readonly vehicleId: string;
    readonly stockId: string;
    readonly action: 'CREATED' | 'UPDATED';
    /** e.g. "2018 Nissan NV100 Clipper". */
    readonly title: string;
    readonly totalBuyPriceNZD: number;
  }[];
}
