import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { toNumberedPage, type Page } from '../../common/http/pagination.js';
import { AppConfig } from '../../config/app-config.js';
import { DatabaseService } from '../../database/database.service.js';
import { isUniqueViolation } from '../../database/prisma-errors.js';
import type { FileStatus } from '../../generated/prisma/enums.js';
import { AuditAction } from '../audit/audit-actions.js';
import { changesMetadata, fieldChanges, toAuditValue } from '../audit/audit-changes.js';
import { AuditService } from '../audit/audit.service.js';
import { hasPermission, Permission } from '../authorization/permissions.js';
import { MailService } from '../mail/mail.service.js';
import { PricingService } from '../pricing/pricing.service.js';
import type { ChargeLine, LandedPriceBreakdown } from '../pricing/pricing.types.js';
import { SettingsService } from '../settings/settings.service.js';
import { BlobStorageService } from '../storage/blob-storage.service.js';
import { VehiclesRepository } from '../vehicles/vehicles.repository.js';
import { buildPurchaseConfirmationEmails } from './purchase-email.template.js';
import { nextPurchaseStatus, purchaseStatusLabel } from './purchase-flow.js';
import { toPurchaseResponse, type PurchaseDocumentResponse, type PurchaseResponse } from './purchase.response.js';
import { PurchasesRepository, type PurchaseWithRelations } from './purchases.repository.js';
import type {
  AddPurchaseDocumentInput,
  AdvancePurchaseStatusInput,
  BuyNowInput,
  ListPurchasesQuery,
  PurchaseFilterQuery,
  UpdatePurchaseShippingInput,
} from './purchases.schemas.js';

const SIGNED_URL_TTL_SECONDS = 300;
/** Shown to a dealer whose Buy Now is refused, by dealership status. */
const NOT_APPROVED_MESSAGES: Partial<Record<string, string>> = {
  PENDING_APPROVAL:
    'Your dealership is awaiting approval from Nissan Financial Services and Nissan New Zealand. You can browse stock, but Buy Now is available once both have approved it.',
  RETURNED_FOR_INFO:
    'Your dealership application needs more information before it can be approved. Update and resubmit it from your profile; Buy Now is available once it is approved.',
};
const PURCHASING_STOPPED_MESSAGE =
  'Nissan has stopped purchases for your dealership. Please contact Nissan New Zealand or Nissan Financial Services.';
const USER_RESTRICTED_MESSAGE =
  'Nissan has restricted your account from purchasing. Please contact Nissan New Zealand or Nissan Financial Services.';

@Injectable()
export class PurchasesService {
  constructor(
    private readonly db: DatabaseService,
    private readonly purchases: PurchasesRepository,
    private readonly vehicles: VehiclesRepository,
    private readonly settings: SettingsService,
    private readonly pricing: PricingService,
    private readonly storage: BlobStorageService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
  ) {}

  async buyNow(input: BuyNowInput): Promise<PurchaseResponse> {
    const principal = this.requirePrincipal();
    if (principal.role !== 'DEALER' || !principal.dealerId) {
      throw new ForbiddenException('Only approved dealers can purchase vehicles');
    }
    const dealerId = principal.dealerId;

    let created: PurchaseWithRelations;
    let buyerFullName: string;

    try {
      const txResult = await this.db.asSystem(async (tx) => {
        const now = new Date();
        const buyer = await tx.user.findUnique({
          where: { id: principal.userId },
          select: {
            id: true,
            fullName: true,
            role: true,
            status: true,
            dealerId: true,
          },
        });
        const dealer = await tx.dealer.findUnique({
          where: { id: dealerId },
          select: {
            id: true,
            dealerCode: true,
            legalName: true,
            status: true,
            address: true,
            location: true,
            region: true,
            complianceCentreId: true,
            purchasingStoppedAt: true,
          },
        });

        if (!buyer || buyer.status !== 'ACTIVE' || buyer.role !== 'DEALER' || buyer.dealerId !== dealerId) {
          throw new ForbiddenException('Active dealer account required to purchase vehicles');
        }
        if (!dealer || dealer.status !== 'APPROVED') {
          throw new ForbiddenException(
            (dealer && NOT_APPROVED_MESSAGES[dealer.status]) ?? 'Only approved dealerships may purchase vehicles',
          );
        }
        if (dealer.purchasingStoppedAt) {
          throw new ForbiddenException(PURCHASING_STOPPED_MESSAGE);
        }
        if (!dealer.complianceCentreId) {
          throw new BadRequestException('Dealership compliance centre must be assigned before purchasing');
        }
        const restriction = await tx.dealerUserRestriction.findUnique({
          where: { dealerId_email: { dealerId, email: principal.email } },
          select: { id: true },
        });
        if (restriction) {
          throw new ForbiddenException(USER_RESTRICTED_MESSAGE);
        }

        const locked = await this.purchases.lockVehicleRow(tx, input.vehicleId);
        if (!locked) throw new NotFoundException('Vehicle not found');

        const vehicle = await this.vehicles.findById(tx, input.vehicleId);
        const snapshot = await this.settings.getSnapshot(tx);
        if (!vehicle) throw new NotFoundException('Vehicle not found');
        if (vehicle.status !== 'AVAILABLE') {
          throw new ConflictException('Vehicle is no longer available for purchase');
        }
        if (vehicle.listingExpiresAt && vehicle.listingExpiresAt <= now) {
          throw new ConflictException('Vehicle listing has expired');
        }

        const priceSnapshot: LandedPriceBreakdown = this.pricing.calculateLandedPrice(
          vehicle.carCostJPY,
          vehicle.japanLocation,
          snapshot.pricing,
          now,
        );
        const charges: ChargeLine[] = vehicle.charges.map((c) => ({
          id: c.id,
          label: c.label,
          amountNZD: Number(c.amountNzd),
        }));
        const componentC = this.pricing.calculateComponentC(charges, dealer, input.fulfilment, snapshot.componentC);

        const deliveryAddress =
          input.fulfilment === 'SELF_COLLECTION'
            ? (snapshot.componentC.complianceCentres.find((c) => c.id === dealer.complianceCentreId)?.address ??
              componentC.complianceCentreName ??
              dealer.address)
            : dealer.address;

        const markedSold = await this.purchases.markVehicleSold(tx, vehicle.id, dealer.id, now);
        if (!markedSold) {
          throw new ConflictException('Vehicle is no longer available for purchase');
        }

        const purchaseNumber = await this.purchases.nextPurchaseNumber(tx, now);
        const purchase = await this.purchases.createPurchase(tx, {
          purchaseNumber,
          vehicleId: vehicle.id,
          dealerId: dealer.id,
          purchasedByUserId: buyer.id,
          purchasedByUserName: buyer.fullName,
          purchasedAt: now,
          priceSnapshot,
          componentC,
          fulfilment: input.fulfilment,
          deliveryAddress,
          termsVersion: snapshot.termsVersion,
        });

        const emails = buildPurchaseConfirmationEmails(
          {
            purchaseNumber: purchase.purchaseNumber,
            purchasedAt: now,
            vehicle: {
              year: vehicle.year,
              make: vehicle.make,
              model: vehicle.model,
              grade: vehicle.grade,
              stockId: vehicle.stockId,
              vinChassis: vehicle.vinChassis,
              color: vehicle.color,
              odometerKm: vehicle.odometerKm,
              location: vehicle.location,
              japanLocation: vehicle.japanLocation,
              modelCode: vehicle.modelCode,
              firstRegistration: vehicle.firstRegistration,
              auctionGrade: vehicle.auctionGrade,
              auctionCondition: vehicle.auctionCondition,
            },
            priceSnapshot,
            dealerName: dealer.legalName,
            dealerCode: dealer.dealerCode,
            purchasedByUserName: buyer.fullName,
            fulfilment: input.fulfilment,
            termsVersion: snapshot.termsVersion,
            portalOrigin: this.config.http.corsAllowedOrigins[0],
          },
          snapshot.email,
        );
        await this.mail.enqueueMany(tx, emails);

        const vehicleLabel = `${vehicle.year} ${vehicle.make} ${vehicle.model} ${vehicle.grade}`.trim();
        const totalPriceFormatted = priceSnapshot.totalBuyPriceNZD.toLocaleString('en-NZ', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });

        await tx.notification.createMany({
          data: [
            {
              type: 'PURCHASE_CONFIRMED',
              title: `Purchase confirmed: ${vehicleLabel} (${purchase.purchaseNumber})`,
              description: `Total Buy Price $${totalPriceFormatted} NZD locked. Tracking reference ${purchase.purchaseNumber}.`,
              targetRole: 'DEALER',
              dealerId: dealer.id,
              linkUrl: `/purchases/${purchase.id}`,
            },
            {
              type: 'PURCHASE_CONFIRMED',
              title: `New Buy Now purchase: ${purchase.purchaseNumber}`,
              description: `${dealer.legalName} (${dealer.dealerCode}) purchased ${vehicleLabel} (${vehicle.stockId}). Confirmation emails queued for Nissan Japan & Heiwa Auto.`,
              targetRole: 'AUTOHUB_ADMIN',
              dealerId: null,
              linkUrl: `/purchases/${purchase.id}`,
            },
            {
              type: 'PURCHASE_CONFIRMED',
              title: `New export purchase: ${purchase.purchaseNumber}`,
              description: `${vehicleLabel} (${vehicle.stockId}) purchased by ${dealer.legalName} (${dealer.dealerCode}). Confirmation details emailed.`,
              targetRole: 'HEIWA_AUTO',
              dealerId: null,
              linkUrl: `/purchases/${purchase.id}`,
            },
          ],
        });

        await this.audit.record(tx, {
          action: AuditAction.BuyNowPurchased,
          outcome: 'SUCCESS',
          target: { type: 'purchase', id: purchase.id },
          metadata: {
            purchaseNumber: purchase.purchaseNumber,
            vehicleId: vehicle.id,
            stockId: vehicle.stockId,
            dealerId: dealer.id,
            totalBuyPriceNZD: priceSnapshot.totalBuyPriceNZD,
            componentCTotalNZD: componentC.totalNZD,
            fulfilment: input.fulfilment,
            termsVersion: snapshot.termsVersion,
          },
        });
        await this.audit.record(tx, {
          action: AuditAction.PurchaseEmailsQueued,
          outcome: 'SUCCESS',
          target: { type: 'purchase', id: purchase.id },
          metadata: {
            purchaseNumber: purchase.purchaseNumber,
            recipients: [snapshot.email.nissanJapan.email, snapshot.email.heiwaAuto.email],
            cc: snapshot.email.autohubCc.email,
          },
        });

        return { purchase, buyerFullName: buyer.fullName };
      });

      created = txResult.purchase;
      buyerFullName = txResult.buyerFullName;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('Vehicle is no longer available for purchase');
      }
      throw error;
    }

    return this.mapPurchase(created, principal.role, buyerFullName);
  }

  async list(query: ListPurchasesQuery): Promise<Page<PurchaseResponse>> {
    const principal = this.requirePrincipal();
    const options = this.listOptions(principal.role);

    const { found, userNames } = await this.db.asCurrentUser(async (tx) => {
      const result = await this.purchases.list(tx, query, options);
      const names = await this.purchases.findUserNames(
        tx,
        result.rows.map((p) => p.purchasedByUserId),
      );
      return { found: result, userNames: names };
    });

    const map = (rows: typeof found.rows) =>
      Promise.all(rows.map((row) => this.mapPurchase(row, principal.role, userNames.get(row.purchasedByUserId))));
    if (found.total !== undefined) {
      return toNumberedPage(await map(found.rows), found.total, found.page!);
    }
    const hasMore = found.rows.length > query.limit;
    const pageRows = hasMore ? found.rows.slice(0, query.limit) : found.rows;
    return { items: await map(pageRows), nextCursor: hasMore ? (pageRows.at(-1)?.id ?? null) : null };
  }

  /** Status selector and view tab counts for the caller's purchases (RLS decides which). */
  counts(query: PurchaseFilterQuery) {
    const principal = this.requirePrincipal();
    const options = this.listOptions(principal.role);
    return this.db.asCurrentUser((tx) => this.purchases.counts(tx, query, options));
  }

  /** Heiwa Auto's "Needs attention" rule differs; dealers do not search other dealers' names. */
  private listOptions(role: string) {
    return { heiwaRules: role === 'HEIWA_AUTO', showDealer: role !== 'DEALER' };
  }

  async findOne(id: string): Promise<PurchaseResponse> {
    const principal = this.requirePrincipal();

    const { purchase, userNames } = await this.db.asCurrentUser(async (tx) => {
      const found = await this.purchases.findById(tx, id);
      if (!found) throw new NotFoundException('Purchase not found');
      const names = await this.purchases.findUserNames(tx, [found.purchasedByUserId]);
      return { purchase: found, userNames: names };
    });

    return this.mapPurchase(purchase, principal.role, userNames.get(purchase.purchasedByUserId));
  }

  async advanceStatus(id: string, input: AdvancePurchaseStatusInput): Promise<PurchaseResponse> {
    const principal = this.requirePrincipal();

    const { purchase, userNames } = await this.db.asCurrentUser(async (tx) => {
      const current = await this.purchases.findById(tx, id);
      const actor = await tx.user.findUnique({
        where: { id: principal.userId },
        select: { fullName: true },
      });
      if (!current) throw new NotFoundException('Purchase not found');

      if (input.expectedStatus !== undefined && current.status !== input.expectedStatus) {
        throw new ConflictException('Purchase status has changed; refresh and retry');
      }

      const next = nextPurchaseStatus(current.status);
      if (!next) {
        throw new BadRequestException('Purchase is already at the final status');
      }

      if (next === 'EXPORT_PREPARATION' && current.documents.length === 0) {
        throw new BadRequestException(
          'Attach the Nissan Japan / Heiwa Auto invoice or export document before advancing to Payment & Export Preparation',
        );
      }

      const vesselName = input.vesselName === '' ? undefined : input.vesselName;
      const voyageNumber = input.voyageNumber === '' ? undefined : input.voyageNumber;

      if (next === 'VESSEL_BOOKED') {
        const effectiveVessel = (vesselName ?? current.vesselName ?? '').trim();
        if (!effectiveVessel) {
          throw new BadRequestException('Vessel name is required before advancing to Vessel Booked');
        }
      }

      const actorName = actor?.fullName ?? 'AutoHub Staff';
      const transitioned = await this.purchases.advanceStatus(tx, {
        purchaseId: id,
        expectedStatus: current.status,
        nextStatus: next,
        notes: input.notes,
        vesselName,
        voyageNumber,
        etaDate: input.etaDate,
        actorUserId: principal.userId,
        actorName,
        completedAt: new Date(),
      });
      if (!transitioned) {
        throw new ConflictException('Purchase status was modified concurrently');
      }

      const stepLabel = purchaseStatusLabel(next);
      const vehicleLabel =
        `${current.vehicle.year} ${current.vehicle.make} ${current.vehicle.model} ${current.vehicle.grade}`.trim();
      await tx.notification.createMany({
        data: [
          {
            type: 'STATUS_UPDATED',
            title: `${current.purchaseNumber} moved to ${stepLabel}`,
            description: `${vehicleLabel} (${current.vehicle.stockId}) status updated to ${stepLabel}.`,
            targetRole: 'DEALER',
            dealerId: current.dealerId,
            linkUrl: `/purchases/${current.id}`,
          },
          {
            type: 'STATUS_UPDATED',
            title: `${current.purchaseNumber} moved to ${stepLabel}`,
            description: `${vehicleLabel} (${current.vehicle.stockId}) status updated to ${stepLabel}.`,
            targetRole: 'HEIWA_AUTO',
            dealerId: null,
            linkUrl: `/purchases/${current.id}`,
          },
        ],
      });

      await this.audit.record(tx, {
        action: AuditAction.PurchaseStatusUpdated,
        outcome: 'SUCCESS',
        target: { type: 'purchase', id: current.id },
        metadata: {
          purchaseNumber: current.purchaseNumber,
          fromStatus: current.status,
          toStatus: next,
          ...(vesselName ? { vesselName } : {}),
          ...changesMetadata([
            { field: 'status', from: current.status, to: next },
            ...(vesselName && vesselName !== current.vesselName
              ? [{ field: 'vesselName', from: toAuditValue(current.vesselName), to: vesselName }]
              : []),
          ]),
        },
      });

      const refreshed = await this.purchases.findById(tx, id);
      if (!refreshed) throw new NotFoundException('Purchase not found');
      const names = await this.purchases.findUserNames(tx, [refreshed.purchasedByUserId]);
      return { purchase: refreshed, userNames: names };
    });

    return this.mapPurchase(purchase, principal.role, userNames.get(purchase.purchasedByUserId));
  }

  async updateShipping(id: string, input: UpdatePurchaseShippingInput): Promise<PurchaseResponse> {
    const principal = this.requirePrincipal();

    const normalized: UpdatePurchaseShippingInput = {
      ...(input.vesselName !== undefined ? { vesselName: input.vesselName === '' ? null : input.vesselName } : {}),
      ...(input.voyageNumber !== undefined
        ? {
            voyageNumber: input.voyageNumber === '' ? null : input.voyageNumber,
          }
        : {}),
      ...(input.etaDate !== undefined ? { etaDate: input.etaDate } : {}),
    };

    const { purchase, userNames } = await this.db.asCurrentUser(async (tx) => {
      const existing = await this.purchases.findById(tx, id);
      if (!existing) throw new NotFoundException('Purchase not found');

      if (existing.status === 'VESSEL_BOOKED' || isAfterVesselBooked(existing.status)) {
        if (normalized.vesselName === null) {
          throw new BadRequestException('Vessel name cannot be cleared once Vessel Booked has been reached');
        }
      }

      const updated = await this.purchases.updateShipping(tx, id, normalized);
      await this.audit.record(tx, {
        action: AuditAction.PurchaseShippingUpdated,
        outcome: 'SUCCESS',
        target: { type: 'purchase', id: updated.id },
        metadata: {
          purchaseNumber: updated.purchaseNumber,
          fields: Object.keys(normalized),
          ...changesMetadata(fieldChanges(existing, updated, Object.keys(normalized))),
        },
      });
      const names = await this.purchases.findUserNames(tx, [updated.purchasedByUserId]);
      return { purchase: updated, userNames: names };
    });

    return this.mapPurchase(purchase, principal.role, userNames.get(purchase.purchasedByUserId));
  }

  async addDocument(id: string, input: AddPurchaseDocumentInput): Promise<PurchaseResponse> {
    const principal = this.requirePrincipal();

    const { purchase, userNames } = await this.db.asCurrentUser(async (tx) => {
      const current = await this.purchases.findById(tx, id);
      const file = await tx.storedFile.findUnique({
        where: { id: input.storedFileId },
        select: { id: true, status: true, originalName: true },
      });
      const actor = await tx.user.findUnique({
        where: { id: principal.userId },
        select: { fullName: true },
      });
      if (!current) throw new NotFoundException('Purchase not found');
      if (!file) throw new BadRequestException('Referenced document file does not exist');
      if (file.status === 'INFECTED') {
        throw new BadRequestException('Document file failed malware scanning and cannot be attached');
      }

      const name = input.name ?? file.originalName;
      const uploadedByName = actor?.fullName ?? 'AutoHub Staff';

      await this.purchases.addDocument(tx, {
        purchaseId: id,
        storedFileId: file.id,
        name,
        docType: input.type,
        uploadedByUserId: principal.userId,
        uploadedByName,
      });

      const vehicleLabel =
        `${current.vehicle.year} ${current.vehicle.make} ${current.vehicle.model} ${current.vehicle.grade}`.trim();
      await tx.notification.createMany({
        data: [
          {
            type: 'DOCUMENT_ADDED',
            title: `Document added to ${current.purchaseNumber}`,
            description: `${name} was added for ${vehicleLabel} (${current.vehicle.stockId}).`,
            targetRole: 'DEALER',
            dealerId: current.dealerId,
            linkUrl: `/purchases/${current.id}`,
          },
          {
            type: 'DOCUMENT_ADDED',
            title: `Document added to ${current.purchaseNumber}`,
            description: `${name} was added for ${vehicleLabel} (${current.vehicle.stockId}).`,
            targetRole: 'HEIWA_AUTO',
            dealerId: null,
            linkUrl: `/purchases/${current.id}`,
          },
        ],
      });

      await this.audit.record(tx, {
        action: AuditAction.PurchaseDocumentAdded,
        outcome: 'SUCCESS',
        target: { type: 'purchase', id: current.id },
        metadata: {
          purchaseNumber: current.purchaseNumber,
          storedFileId: file.id,
          docType: input.type,
        },
      });

      const refreshed = await this.purchases.findById(tx, id);
      if (!refreshed) throw new NotFoundException('Purchase not found');
      const names = await this.purchases.findUserNames(tx, [refreshed.purchasedByUserId]);
      return { purchase: refreshed, userNames: names };
    });

    return this.mapPurchase(purchase, principal.role, userNames.get(purchase.purchasedByUserId));
  }

  async removeDocument(id: string, docId: string): Promise<void> {
    await this.db.asCurrentUser(async (tx) => {
      const current = await this.purchases.findById(tx, id);
      if (!current) throw new NotFoundException('Purchase not found');

      const target = current.documents.find((d) => d.id === docId);
      if (!target) throw new NotFoundException('Purchase document not found');

      if (current.status !== 'PURCHASE_CONFIRMED' && current.documents.length <= 1) {
        throw new BadRequestException(
          'Cannot remove the last document once a purchase has progressed past Purchase Confirmed',
        );
      }

      await this.purchases.removeDocument(tx, id, docId);
      await this.audit.record(tx, {
        action: AuditAction.PurchaseDocumentRemoved,
        outcome: 'SUCCESS',
        target: { type: 'purchase', id: current.id },
        metadata: {
          purchaseNumber: current.purchaseNumber,
          documentId: docId,
          storedFileId: target.storedFileId,
        },
      });
    });
  }

  private async mapPurchase(
    purchase: PurchaseWithRelations,
    role: RequestPrincipalRole,
    purchasedByUserName?: string,
  ): Promise<PurchaseResponse> {
    const vehicleImages = await Promise.all(
      purchase.vehicle.images.map(async (img) => {
        if (img.externalUrl) {
          return {
            id: img.id,
            url: img.externalUrl,
            status: null as FileStatus | null,
          };
        }
        const url = await this.signCleanFile(img.storedFile);
        return {
          id: img.id,
          url,
          status: img.storedFile?.status ?? null,
        };
      }),
    );

    const documents: PurchaseDocumentResponse[] = await Promise.all(
      purchase.documents.map(async (doc) => ({
        id: doc.id,
        storedFileId: doc.storedFileId,
        name: doc.name,
        type: doc.docType,
        status: doc.storedFile.status,
        url: await this.signCleanFile(doc.storedFile),
        uploadedAt: doc.uploadedAt,
        uploadedBy: doc.uploadedByName,
      })),
    );

    const includeFullPricing = hasPermission(role, Permission.OrdersReadAll);
    const includeDealerContact = true;

    return toPurchaseResponse(purchase, {
      includeFullPricing,
      includeDealerContact,
      purchasedByUserName,
      vehicleImages,
      documents,
    });
  }

  private async signCleanFile(
    file: {
      readonly status: FileStatus;
      readonly container: string;
      readonly blobName: string;
      readonly originalName: string;
    } | null,
  ): Promise<string | null> {
    if (!file || file.status !== 'CLEAN') return null;
    const signed = await this.storage.createReadUrl(file.container, file.blobName, {
      ttlSeconds: SIGNED_URL_TTL_SECONDS,
      downloadName: file.originalName,
    });
    return signed.url;
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('PurchasesService requires an authenticated principal');
    return principal;
  }
}

type RequestPrincipalRole = NonNullable<ReturnType<typeof RequestContext.principal>>['role'];

function isAfterVesselBooked(status: PurchaseWithRelations['status']): boolean {
  return status === 'ARRIVED_NZ' || status === 'AT_COMPLIANCE' || status === 'READY_FOR_COLLECTION_DELIVERY';
}
