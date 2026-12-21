import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { RequestContext } from '../../common/context/request-context.js';
import { toNumberedPage, type Page } from '../../common/http/pagination.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { isUniqueViolation } from '../../database/prisma-errors.js';
import type { ComplianceCentreId } from '../../generated/prisma/enums.js';
import { AuditAction } from '../audit/audit-actions.js';
import { changesMetadata, fieldChanges } from '../audit/audit-changes.js';
import { AuditService } from '../audit/audit.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import type { ChargeLine } from '../pricing/pricing.types.js';
import type { ProgrammeSettingsRecord } from '../settings/settings.repository.js';
import { SettingsService } from '../settings/settings.service.js';
import { BlobStorageService } from '../storage/blob-storage.service.js';
import {
  toVehicleResponse,
  type DealerComponentCPreview,
  type VehicleDocumentResponse,
  type VehicleImageResponse,
  type VehicleResponse,
} from './vehicle.response.js';
import { VehiclesRepository, type VehicleWithRelations } from './vehicles.repository.js';
import { VehiclePhotosService } from './vehicle-photos.service.js';
import { currentProgrammeYear, nextStockIds, stockIdPrefix } from './nps-fields.js';
import type {
  BatchCreateVehiclesInput,
  BatchVehicleItemInput,
  CreateVehicleInput,
  ListVehiclesQuery,
  UpdateVehicleInput,
  VehicleFilterQuery,
  WithdrawVehicleInput,
} from './vehicles.schemas.js';

const IMAGE_URL_TTL_SECONDS = 300;

/** One saved row of a batch, in row order. */
export interface SavedBatchRow {
  readonly id: string;
  readonly action: 'CREATED' | 'UPDATED';
}
/** Roles that may read a vehicle's internal memo (Autohub staff; never dealers or Heiwa Auto). */
const MEMO_ROLES = new Set(['AUTOHUB_ADMIN', 'READONLY_AUDITOR']);
/** Update fields that are lists of related rows, not values on the vehicle row: left out of audit changes. */
const VEHICLE_LIST_FIELDS = new Set(['images', 'vehicleCharges', 'supportingDocuments']);

@Injectable()
export class VehiclesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly vehicles: VehiclesRepository,
    private readonly settings: SettingsService,
    private readonly pricing: PricingService,
    private readonly storage: BlobStorageService,
    private readonly audit: AuditService,
    private readonly photos: VehiclePhotosService,
  ) {}

  async list(query: ListVehiclesQuery): Promise<Page<VehicleResponse>> {
    const principal = this.requirePrincipal();
    const isDealer = principal.role === 'DEALER';

    const { found, currentSettings, dealerLocationContext } = await this.db.asCurrentUser(async (tx) => {
      const snapshot = await this.settings.getSnapshot(tx);
      const result = await this.vehicles.list(tx, query, { dealerView: isDealer, pricing: snapshot.pricing });
      const dealerRow = isDealer ? await this.findDealerLocation(tx, principal.dealerId) : null;
      return { found: result, currentSettings: snapshot, dealerLocationContext: dealerRow };
    });

    const includeInternalPricing = !isDealer;
    const includeMemo = MEMO_ROLES.has(principal.role);
    const map = (rows: VehicleWithRelations[]) =>
      Promise.all(
        rows.map((row) =>
          this.mapVehicle(row, currentSettings, { includeInternalPricing, includeMemo, dealer: dealerLocationContext }),
        ),
      );

    if (found.total !== undefined) {
      return toNumberedPage(await map(found.rows), found.total, found.page!);
    }
    const hasMore = found.rows.length > query.limit;
    const pageRows = hasMore ? found.rows.slice(0, query.limit) : found.rows;
    return { items: await map(pageRows), nextCursor: hasMore ? (pageRows.at(-1)?.id ?? null) : null };
  }

  /** Counts per shown status (live AVAILABLE; ended listings count as WITHDRAWN) and missing photos. */
  counts(query: VehicleFilterQuery) {
    const principal = this.requirePrincipal();
    const dealerView = principal.role === 'DEALER';
    return this.db.asCurrentUser((tx) => this.vehicles.counts(tx, query, { dealerView }));
  }

  /** Values (with counts) for the advanced filter options, faceted over the other filters. */
  facets(query: VehicleFilterQuery) {
    const principal = this.requirePrincipal();
    const dealerView = principal.role === 'DEALER';
    return this.db.asCurrentUser((tx) => this.vehicles.facets(tx, query, { dealerView }));
  }

  async findOne(id: string): Promise<VehicleResponse> {
    const principal = this.requirePrincipal();
    const isDealer = principal.role === 'DEALER';

    const { vehicle, currentSettings, dealerLocationContext } = await this.db.asCurrentUser(async (tx) => {
      const found = await this.vehicles.findById(tx, id);
      const snapshot = await this.settings.getSnapshot(tx);
      const dealerRow = isDealer ? await this.findDealerLocation(tx, principal.dealerId) : null;
      if (!found) throw new NotFoundException('Vehicle not found');
      return {
        vehicle: found,
        currentSettings: snapshot,
        dealerLocationContext: dealerRow,
      };
    });

    return this.mapVehicle(vehicle, currentSettings, {
      includeInternalPricing: !isDealer,
      includeMemo: MEMO_ROLES.has(principal.role),
      dealer: dealerLocationContext,
    });
  }

  async create(input: CreateVehicleInput): Promise<VehicleResponse> {
    const { publish, ...fields } = input;
    try {
      const { created, currentSettings } = await this.db.asCurrentUser(async (tx) => {
        const snapshot = await this.settings.getSnapshot(tx);
        const japanLocation = this.resolveOptionalLocation(fields.japanLocation, snapshot) ?? null;
        const stockId = fields.stockId ?? (await this.assignStockIds(tx, 1, []))[0]!;
        const item = { ...fields, stockId };
        await this.assertNoConflicts(tx, [{ stockId, vinChassis: item.vinChassis }]);
        await this.assertValidStoredFiles(tx, [item]);

        const now = new Date();
        const listingExpiresAt = publish ? new Date(now.getTime() + snapshot.listingHours * 3_600_000) : undefined;
        const inserted = await this.vehicles.create(tx, {
          input: item,
          japanLocation,
          publish,
          publishedAt: now,
          listingExpiresAt,
        });
        const autoMatched = await this.photos.autoAttachFromQueue(tx, inserted);
        const row = autoMatched?.added ? ((await this.vehicles.findById(tx, inserted.id)) ?? inserted) : inserted;

        await this.audit.record(tx, {
          action: AuditAction.VehicleCreated,
          outcome: 'SUCCESS',
          target: { type: 'vehicle', id: row.id },
          metadata: {
            stockId: row.stockId,
            status: row.status,
            japanLocation,
            carCostJPY: row.carCostJPY,
          },
        });

        if (publish) {
          await tx.notification.create({
            data: {
              id: randomUUID(),
              type: 'STOCK_NEW',
              title: 'New vehicle listed',
              description: `${row.year} ${row.make} ${row.model} is available on Buy Now for ${snapshot.listingHours} hours.`,
              targetRole: 'DEALER',
              linkUrl: `/dealer/vehicles/${row.id}`,
            },
          });
        }

        return { created: row, currentSettings: snapshot };
      });

      return this.mapVehicle(created, currentSettings, {
        includeInternalPricing: true,
        includeMemo: true,
        dealer: null,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('A non-withdrawn vehicle with this Stock ID or VIN / chassis already exists.');
      }
      throw error;
    }
  }

  /**
   * `options.afterSave` runs in the same transaction once every row is saved, with each row's
   * vehicle and whether it was created or updated (in row order); the vehicle list import uses it
   * to record its batch. `options.timeoutMs` raises the transaction's time limit for large batches.
   */
  async batchCreate(
    input: BatchCreateVehiclesInput,
    options: {
      readonly timeoutMs?: number;
      readonly afterSave?: (tx: Tx, saved: readonly SavedBatchRow[]) => Promise<void>;
    } = {},
  ): Promise<BatchVehiclesResponse> {
    try {
      const { createdList, summary, currentSettings } = await this.db.asCurrentUser(async (tx) => {
        const snapshot = await this.settings.getSnapshot(tx);
        // A row without a Japan location: a new vehicle gets none (NULL), an updated one keeps its own.
        const resolvedLocations = input.vehicles.map((item) => this.resolveOptionalLocation(item.japanLocation, snapshot));
        const updateTargets = input.upsert
          ? await this.planUpsertTargets(tx, input.vehicles)
          : input.vehicles.map(() => null);
        // New vehicles without a Stock ID get the next free ones, in row order; an updated vehicle
        // without one keeps its own.
        const needIds = input.vehicles.filter((item, i) => !item.stockId && !updateTargets[i]).length;
        const freshIds = await this.assignStockIds(
          tx,
          needIds,
          input.vehicles.flatMap((item) => (item.stockId ? [item.stockId] : [])),
        );
        const stockIds = input.vehicles.map((item, i) =>
          item.stockId ?? (updateTargets[i] ? undefined : freshIds.shift()),
        );
        if (!input.upsert) {
          await this.assertNoConflicts(
            tx,
            input.vehicles.map((item, i) => ({ stockId: stockIds[i]!, vinChassis: item.vinChassis })),
          );
        }
        await this.assertValidStoredFiles(tx, input.vehicles);
        const updateImageHashes = await this.photos.loadImageHashes(
          tx,
          input.vehicles.flatMap((item, i) =>
            updateTargets[i] ? item.images.flatMap((img) => (img.storedFileId ? [img.storedFileId] : [])) : [],
          ),
        );

        const now = new Date();
        const listingExpiresAt = new Date(now.getTime() + snapshot.listingHours * 3_600_000);
        const savedIds: string[] = [];
        const saved: SavedBatchRow[] = [];
        const counts = { created: 0, updated: 0, autoMatchedVehicles: 0, autoMatchedPhotos: 0 };

        for (const [index, item] of input.vehicles.entries()) {
          const existingId = updateTargets[index];
          let vehicleId: string;
          if (existingId) {
            await this.vehicles.update(tx, existingId, toBatchUpdate(item), resolvedLocations[index]);
            await this.photos.appendImages(
              tx,
              existingId,
              item.images.map((img) =>
                img.storedFileId
                  ? { storedFileId: img.storedFileId, sha256: updateImageHashes.get(img.storedFileId)! }
                  : { url: img.url! },
              ),
            );
            if (input.publish) await this.vehicles.publish(tx, existingId, now, listingExpiresAt);
            vehicleId = existingId;
            counts.updated += 1;
          } else {
            const created = await this.vehicles.create(tx, {
              input: { ...item, stockId: stockIds[index]! },
              japanLocation: resolvedLocations[index] ?? null,
              publish: input.publish,
              publishedAt: now,
              listingExpiresAt: input.publish ? listingExpiresAt : undefined,
            });
            vehicleId = created.id;
            counts.created += 1;
          }
          const autoMatched = await this.photos.autoAttachFromQueue(tx, {
            id: vehicleId,
            stockId: stockIds[index] ?? '',
            vinChassis: item.vinChassis,
          });
          if (autoMatched) {
            counts.autoMatchedVehicles += 1;
            counts.autoMatchedPhotos += autoMatched.added;
          }
          savedIds.push(vehicleId);
          saved.push({ id: vehicleId, action: existingId ? 'UPDATED' : 'CREATED' });
        }
        if (options.afterSave) await options.afterSave(tx, saved);

        const rows: VehicleWithRelations[] = [];
        for (const id of savedIds) {
          const row = await this.vehicles.findById(tx, id);
          if (row) rows.push(row);
        }

        await this.audit.record(tx, {
          action: input.upsert ? AuditAction.VehicleBatchUpserted : AuditAction.VehicleBatchCreated,
          outcome: 'SUCCESS',
          target: { type: 'vehicle_batch', id: `${rows.length}` },
          metadata: {
            count: rows.length,
            ...counts,
            publish: input.publish,
            stockIds: rows.map((r) => r.stockId).slice(0, 50),
          },
        });

        if (input.publish && rows.length > 0) {
          await tx.notification.create({
            data: {
              id: randomUUID(),
              type: 'STOCK_NEW',
              title: `${rows.length} new ${rows.length === 1 ? 'vehicle' : 'vehicles'} listed`,
              description: `A new batch is available on Buy Now for ${snapshot.listingHours} hours.`,
              targetRole: 'DEALER',
              linkUrl: '/dealer/stocks',
            },
          });
        }

        return { createdList: rows, summary: counts, currentSettings: snapshot };
      }, options.timeoutMs ? { timeoutMs: options.timeoutMs } : undefined);

      const items = await Promise.all(
        createdList.map((row) =>
          this.mapVehicle(row, currentSettings, {
            includeInternalPricing: true,
            includeMemo: true,
            dealer: null,
          }),
        ),
      );
      return { items, summary };
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('One or more vehicles conflict with an active Stock ID or VIN / chassis.');
      }
      throw error;
    }
  }

  async update(id: string, input: UpdateVehicleInput): Promise<VehicleResponse> {
    try {
      const { updated, currentSettings } = await this.db.asCurrentUser(async (tx) => {
        const existing = await this.vehicles.findById(tx, id);
        if (!existing) throw new NotFoundException('Vehicle not found');
        if (existing.status === 'SOLD') {
          throw new BadRequestException('Sold vehicles cannot be modified');
        }

        const snapshot = await this.settings.getSnapshot(tx);
        const nextLocation = this.resolveOptionalLocation(input.japanLocation, snapshot);

        if (input.stockId !== undefined || input.vinChassis !== undefined) {
          await this.assertNoConflicts(
            tx,
            [
              {
                stockId: input.stockId ?? existing.stockId,
                vinChassis: input.vinChassis ?? existing.vinChassis,
              },
            ],
            id,
          );
        }

        await this.assertValidStoredFiles(tx, [
          {
            images: input.images ?? [],
            supportingDocuments: input.supportingDocuments ?? [],
          },
        ]);

        const saved = await this.vehicles.update(tx, id, input, nextLocation);
        const updatedFields = Object.entries(input)
          .filter(([, v]) => v !== undefined)
          .map(([k]) => k);
        await this.audit.record(tx, {
          action: AuditAction.VehicleUpdated,
          outcome: 'SUCCESS',
          target: { type: 'vehicle', id },
          metadata: {
            stockId: saved.stockId,
            updatedFields,
            // Images, charges and documents are lists of their own; updatedFields names them.
            ...changesMetadata(
              fieldChanges(
                existing,
                saved,
                updatedFields.filter((f) => !VEHICLE_LIST_FIELDS.has(f)),
              ),
            ),
          },
        });
        return { updated: saved, currentSettings: snapshot };
      });

      return this.mapVehicle(updated, currentSettings, {
        includeInternalPricing: true,
        includeMemo: true,
        dealer: null,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('Another active vehicle already uses this Stock ID or VIN / chassis.');
      }
      throw error;
    }
  }

  async publish(id: string): Promise<VehicleResponse> {
    try {
      const { published, currentSettings } = await this.db.asCurrentUser(async (tx) => {
        const existing = await this.vehicles.findById(tx, id);
        if (!existing) throw new NotFoundException('Vehicle not found');
        if (existing.status === 'SOLD') {
          throw new BadRequestException('A sold vehicle cannot be published again');
        }

        const snapshot = await this.settings.getSnapshot(tx);
        // No Japan location is allowed (the location charge is 0); a set one must still be configured.
        this.resolveOptionalLocation(existing.japanLocation, snapshot);
        await this.assertNoConflicts(tx, [{ stockId: existing.stockId, vinChassis: existing.vinChassis }], id);

        if (existing.images.some((img) => img.storedFile?.status === 'INFECTED')) {
          throw new BadRequestException('Vehicles with infected files cannot be published');
        }

        const now = new Date();
        const listingExpiresAt = new Date(now.getTime() + snapshot.listingHours * 3_600_000);
        const saved = await this.vehicles.publish(tx, id, now, listingExpiresAt);

        await this.audit.record(tx, {
          action: existing.status === 'DRAFT' ? AuditAction.VehiclePublished : AuditAction.VehicleRepublished,
          outcome: 'SUCCESS',
          target: { type: 'vehicle', id },
          metadata: {
            stockId: saved.stockId,
            listingExpiresAt: listingExpiresAt.toISOString(),
          },
        });

        await tx.notification.create({
          data: {
            id: randomUUID(),
            type: 'STOCK_NEW',
            title: 'Vehicle listed',
            description: `${saved.year} ${saved.make} ${saved.model} is available on Buy Now for ${snapshot.listingHours} hours.`,
            targetRole: 'DEALER',
            linkUrl: `/dealer/vehicles/${saved.id}`,
          },
        });

        return { published: saved, currentSettings: snapshot };
      });

      return this.mapVehicle(published, currentSettings, {
        includeInternalPricing: true,
        includeMemo: true,
        dealer: null,
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('Another active vehicle already uses this Stock ID or VIN / chassis.');
      }
      throw error;
    }
  }

  async withdraw(id: string, input: WithdrawVehicleInput): Promise<VehicleResponse> {
    const principal = this.requirePrincipal();
    const { withdrawn, currentSettings } = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.vehicles.findById(tx, id);
      if (!existing) throw new NotFoundException('Vehicle not found');
      if (existing.status === 'SOLD') {
        throw new BadRequestException('A sold vehicle cannot be withdrawn');
      }

      const actor = await tx.user.findUnique({
        where: { id: principal.userId },
        select: { fullName: true },
      });
      const saved = await this.vehicles.withdraw(tx, id, {
        automatic: false,
        reason: input.reason,
        at: new Date(),
        by: actor?.fullName ?? principal.email,
      });
      const snapshot = await this.settings.getSnapshot(tx);

      await this.audit.record(tx, {
        action: AuditAction.VehicleWithdrawn,
        outcome: 'SUCCESS',
        target: { type: 'vehicle', id },
        metadata: {
          stockId: saved.stockId,
          fromStatus: existing.status,
          reason: input.reason,
        },
      });

      return { withdrawn: saved, currentSettings: snapshot };
    });

    return this.mapVehicle(withdrawn, currentSettings, {
      includeInternalPricing: true,
      includeMemo: true,
      dealer: null,
    });
  }

  // --- helpers ---------------------------------------------------------------

  /**
   * For an upsert batch: the vehicle each row updates, or null to create one. Same rules as the
   * frontend's batch engine:
   * - with a Stock ID, the Stock ID and chassis must both belong to the same unsold active vehicle,
   *   or (when no active vehicle uses either) to the same withdrawn one;
   * - without a Stock ID (the NPS sheet), the chassis decides: the active vehicle with that chassis,
   *   else the most recently updated withdrawn one.
   * A SOLD match, or a Stock ID and chassis pointing at different vehicles, fails the batch with 409.
   */
  private async planUpsertTargets(
    tx: Tx,
    rows: readonly { readonly stockId?: string; readonly vinChassis: string }[],
  ): Promise<(string | null)[]> {
    const known = await this.vehicles.findByIdentity(
      tx,
      rows.flatMap((r) => (r.stockId ? [r.stockId] : [])),
      rows.map((r) => r.vinChassis),
    );
    const norm = (value: string) => value.trim().toLowerCase();
    const active = known.filter((v) => v.status !== 'WITHDRAWN');
    const withdrawn = known.filter((v) => v.status === 'WITHDRAWN');

    return rows.map(({ stockId, vinChassis }, index) => {
      const row = `Row ${index + 1}`;
      const vin = norm(vinChassis);
      const activeByVin = active.find((v) => norm(v.vinChassis) === vin);

      if (!stockId) {
        const match = activeByVin ?? withdrawn.find((v) => norm(v.vinChassis) === vin);
        if (!match) return null;
        if (match.status === 'SOLD') {
          throw new ConflictException(`${row}: Chassis No. ${vinChassis} is already sold and cannot be updated.`);
        }
        return match.id;
      }

      const stock = norm(stockId);
      const activeByStock = active.find((v) => norm(v.stockId) === stock);
      if (activeByStock && activeByVin) {
        if (activeByStock.id !== activeByVin.id) {
          throw new ConflictException(
            `${row}: Stock ID ${stockId} belongs to chassis ${activeByStock.vinChassis}, while chassis ${vinChassis} belongs to stock ID ${activeByVin.stockId}.`,
          );
        }
        if (activeByStock.status === 'SOLD') {
          throw new ConflictException(`${row}: Stock ID ${stockId} (${vinChassis}) is already sold and cannot be updated.`);
        }
        return activeByStock.id;
      }
      if (activeByStock) {
        throw new ConflictException(
          `${row}: Stock ID ${stockId} is already used by another vehicle (chassis ${activeByStock.vinChassis}).`,
        );
      }
      if (activeByVin) {
        throw new ConflictException(
          `${row}: Chassis No. ${vinChassis} is already in the programme under stock ID ${activeByVin.stockId}.`,
        );
      }
      const withdrawnExact = withdrawn.find((v) => norm(v.stockId) === stock && norm(v.vinChassis) === vin);
      return withdrawnExact?.id ?? null;
    });
  }

  /**
   * The next `count` free stock IDs for this year (NIS-<year>-<number>), after the highest in use by
   * any vehicle or by `alsoTaken` (Stock IDs given in the same request). Holds a transaction-scoped
   * advisory lock, so concurrent requests queue instead of handing out the same ID.
   */
  private async assignStockIds(tx: Tx, count: number, alsoTaken: readonly string[]): Promise<string[]> {
    if (count === 0) return [];
    const prefix = stockIdPrefix(currentProgrammeYear());
    let highest = await this.vehicles.highestStockNumber(tx, prefix);
    for (const id of alsoTaken) {
      if (!id.toUpperCase().startsWith(prefix)) continue;
      const n = Number(id.slice(prefix.length));
      if (Number.isInteger(n) && n > highest) highest = n;
    }
    return nextStockIds(prefix, highest, count);
  }

  private resolveJapanLocation(inputLocation: string, snapshot: ProgrammeSettingsRecord): string {
    const needle = inputLocation.trim().toLowerCase();
    const match = snapshot.pricing.locationCharges.find((l) => l.location.trim().toLowerCase() === needle);
    if (!match) {
      const valid = snapshot.pricing.locationCharges.map((l) => l.location).join(', ');
      throw new BadRequestException(`Japan location "${inputLocation}" has no configured location charge (${valid})`);
    }
    return match.location;
  }

  /** undefined → leave as is, null → no location, text → the configured location it names. */
  private resolveOptionalLocation(
    inputLocation: string | null | undefined,
    snapshot: ProgrammeSettingsRecord,
  ): string | null | undefined {
    return inputLocation == null ? inputLocation : this.resolveJapanLocation(inputLocation, snapshot);
  }

  private async assertNoConflicts(
    tx: Tx,
    candidates: readonly {
      readonly stockId: string;
      readonly vinChassis: string;
    }[],
    excludeId?: string,
  ): Promise<void> {
    const conflicts = await this.vehicles.findActiveConflicts(tx, candidates, excludeId);
    if (conflicts.length === 0) return;

    const first = conflicts[0]!;
    const matchingCandidate = candidates.find(
      (c) =>
        c.stockId.trim().toLowerCase() === first.stockId.toLowerCase() ||
        c.vinChassis.trim().toUpperCase() === first.vinChassis.toUpperCase(),
    );
    if (matchingCandidate && matchingCandidate.stockId.trim().toLowerCase() === first.stockId.toLowerCase()) {
      throw new ConflictException(`Stock ID ${first.stockId} is already used by an active vehicle`);
    }
    throw new ConflictException(`VIN / chassis ${first.vinChassis} is already in the programme`);
  }

  private async assertValidStoredFiles(
    tx: Tx,
    items: readonly {
      readonly images: readonly { readonly storedFileId?: string }[];
      readonly supportingDocuments: readonly {
        readonly storedFileId?: string;
      }[];
    }[],
  ): Promise<void> {
    const imageFileIds = new Set<string>();
    const docFileIds = new Set<string>();
    for (const item of items) {
      for (const img of item.images) {
        if (img.storedFileId) imageFileIds.add(img.storedFileId);
      }
      for (const doc of item.supportingDocuments) {
        if (doc.storedFileId) docFileIds.add(doc.storedFileId);
      }
    }
    const allIds = [...new Set([...imageFileIds, ...docFileIds])];
    if (allIds.length === 0) return;

    const files = await tx.storedFile.findMany({
      where: { id: { in: allIds } },
      select: { id: true, status: true, contentType: true },
    });
    const byId = new Map(files.map((f) => [f.id, f]));

    for (const id of allIds) {
      const file = byId.get(id);
      if (!file) throw new BadRequestException(`Referenced file ${id} does not exist`);
      if (file.status === 'INFECTED') throw new BadRequestException(`Referenced file ${id} failed malware scanning`);
      if (imageFileIds.has(id) && !file.contentType.startsWith('image/')) {
        throw new BadRequestException(`File ${id} is not an image (${file.contentType})`);
      }
    }
  }

  private findDealerLocation(tx: Tx, dealerId: string | null | undefined) {
    if (!dealerId) return Promise.resolve(null);
    return tx.dealer.findUnique({
      where: { id: dealerId },
      select: { location: true, complianceCentreId: true },
    });
  }

  private async mapVehicle(
    vehicle: VehicleWithRelations,
    snapshot: ProgrammeSettingsRecord,
    context: {
      readonly includeInternalPricing: boolean;
      readonly includeMemo: boolean;
      readonly dealer: {
        readonly location: string;
        readonly complianceCentreId: ComplianceCentreId | null;
      } | null;
    },
  ): Promise<VehicleResponse> {
    const priceBreakdown = this.pricing.calculateLandedPrice(
      vehicle.carCostJPY,
      vehicle.japanLocation,
      snapshot.pricing,
      vehicle.updatedAt,
    );

    const images: VehicleImageResponse[] = await Promise.all(
      vehicle.images.map(async (img) => {
        if (img.externalUrl) {
          return {
            id: img.id,
            sortOrder: img.sortOrder,
            storedFileId: null,
            status: null,
            url: img.externalUrl,
          };
        }
        const file = img.storedFile;
        const signed =
          file && file.status === 'CLEAN'
            ? (
                await this.storage.createReadUrl(file.container, file.blobName, {
                  ttlSeconds: IMAGE_URL_TTL_SECONDS,
                  downloadName: file.originalName,
                })
              ).url
            : null;
        return {
          id: img.id,
          sortOrder: img.sortOrder,
          storedFileId: img.storedFileId,
          status: file?.status ?? null,
          url: signed,
        };
      }),
    );

    const supportingDocuments: VehicleDocumentResponse[] = await Promise.all(
      vehicle.documents.map(async (doc) => {
        if (doc.externalUrl) {
          return {
            id: doc.id,
            name: doc.name,
            type: doc.docType,
            storedFileId: null,
            status: null,
            url: doc.externalUrl,
            size: doc.sizeLabel,
            uploadedAt: doc.uploadedAt,
          };
        }
        const file = doc.storedFile;
        const signed =
          file && file.status === 'CLEAN'
            ? (
                await this.storage.createReadUrl(file.container, file.blobName, {
                  ttlSeconds: IMAGE_URL_TTL_SECONDS,
                  downloadName: file.originalName,
                })
              ).url
            : null;
        return {
          id: doc.id,
          name: doc.name,
          type: doc.docType,
          storedFileId: doc.storedFileId,
          status: file?.status ?? null,
          url: signed,
          size: doc.sizeLabel,
          uploadedAt: doc.uploadedAt,
        };
      }),
    );

    const charges: ChargeLine[] = vehicle.charges.map((c) => ({
      id: c.id,
      label: c.label,
      amountNZD: Number(c.amountNzd),
    }));

    let componentCPreview: DealerComponentCPreview | null = null;
    if (context.dealer) {
      componentCPreview = {
        selfCollection: this.pricing.calculateComponentC(
          charges,
          context.dealer,
          'SELF_COLLECTION',
          snapshot.componentC,
        ),
        autohubDelivery: this.pricing.calculateComponentC(
          charges,
          context.dealer,
          'AUTOHUB_DELIVERY',
          snapshot.componentC,
        ),
      };
    }

    return toVehicleResponse(vehicle, {
      includeInternalPricing: context.includeInternalPricing,
      includeMemo: context.includeMemo,
      priceBreakdown,
      images,
      supportingDocuments,
      componentCPreview,
    });
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('VehiclesService requires an authenticated principal');
    return principal;
  }
}

export interface BatchVehiclesResponse {
  readonly items: VehicleResponse[];
  readonly summary: {
    readonly created: number;
    readonly updated: number;
    /** Vehicles that received photos from the saved auto-match queue. */
    readonly autoMatchedVehicles: number;
    readonly autoMatchedPhotos: number;
  };
}

/**
 * The fields a batch row overwrites on an existing vehicle. Photos are appended separately;
 * optional fields left empty (Stock ID, memo, remarks …) keep their current value; vehicle charges
 * are replaced only when the row sends them (an empty list clears them); supporting documents are
 * replaced only when the row has some.
 */
function toBatchUpdate(item: BatchVehicleItemInput): UpdateVehicleInput {
  const { images: _images, japanLocation: _japanLocation, supportingDocuments, ...fields } = item;
  const kept = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  return { ...kept, ...(supportingDocuments.length > 0 ? { supportingDocuments } : {}) } as UpdateVehicleInput;
}
