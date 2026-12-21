import { Injectable } from '@nestjs/common';
import { toCsvRows } from '../../common/csv/csv.js';
import { DatabaseService } from '../../database/database.service.js';
import { AuditAction } from '../audit/audit-actions.js';
import { AuditService } from '../audit/audit.service.js';
import { computeDashboardSummary, type DashboardSummaryResponse } from './dashboard.calculator.js';
import { DashboardRepository } from './dashboard.repository.js';
import type { DashboardQuery } from './dashboard.schemas.js';
import { SettingsService } from '../settings/settings.service.js';
import { BlobStorageService } from '../storage/blob-storage.service.js';

const IMAGE_URL_TTL_SECONDS = 300;

@Injectable()
export class DashboardService {
  constructor(
    private readonly db: DatabaseService,
    private readonly dashboard: DashboardRepository,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
    private readonly storage: BlobStorageService,
  ) {}

  async getSummary(query: DashboardQuery): Promise<DashboardSummaryResponse> {
    const { summary, files, photoOf } = await this.db.asCurrentUser(async (tx) => {
      const dataset = await this.dashboard.loadDataset(tx);
      const snapshot = await this.settings.getSnapshot(tx);
      const members = await this.dashboard.memberCounts(tx);
      const computed = { ...computeDashboardSummary(dataset, query, new Date(), snapshot.pricing), members };
      const photos = new Map(dataset.vehicles.map((v) => [v.id, v.firstImage?.storedFileId ?? null]));
      const ids = computed.endingSoon.flatMap((v) => photos.get(v.id) ?? []);
      const stored =
        ids.length > 0
          ? await tx.storedFile.findMany({
              where: { id: { in: ids }, status: 'CLEAN' },
              select: { id: true, container: true, blobName: true, originalName: true },
            })
          : [];
      return { summary: computed, files: new Map(stored.map((f) => [f.id, f])), photoOf: photos };
    });

    // Ending-soon thumbnails: a short-lived signed URL for stored photos, the link itself for external ones.
    const endingSoon = [];
    for (const item of summary.endingSoon) {
      const storedFileId = photoOf.get(item.id);
      const file = storedFileId ? files.get(storedFileId) : undefined;
      const imageUrl = file
        ? (
            await this.storage.createReadUrl(file.container, file.blobName, {
              ttlSeconds: IMAGE_URL_TTL_SECONDS,
              downloadName: file.originalName,
            })
          ).url
        : item.imageUrl;
      endingSoon.push({ ...item, imageUrl });
    }
    return { ...summary, endingSoon };
  }

  exportCsv(query: DashboardQuery): Promise<{ readonly filename: string; readonly csv: string }> {
    return this.db.asCurrentUser(async (tx) => {
      const now = new Date();
      const snapshot = await this.settings.getSnapshot(tx);
      const summary = computeDashboardSummary(await this.dashboard.loadDataset(tx), query, now, snapshot.pricing);
      const sellRate = (sold: number, offered: number) => (offered > 0 ? ((sold / offered) * 100).toFixed(1) : '0.0');
      const rate = summary.kpis.sellThroughRate;

      await this.audit.record(tx, {
        action: AuditAction.ReportsExported,
        outcome: 'SUCCESS',
        metadata: { report: 'programme_overview', preset: query.preset },
      });

      const rows: (string | number)[][] = [
        ['Programme overview', summary.period.label],
        [],
        ['Metric', 'This period', `Previous ${summary.period.comparisonLabel}`],
        ['Purchase value (NZD)', summary.kpis.purchaseValueNZD.current.toFixed(2), summary.kpis.purchaseValueNZD.previous.toFixed(2)],
        ['Purchases', summary.kpis.purchaseCount.current, summary.kpis.purchaseCount.previous],
        ['Vehicles listed', summary.kpis.vehiclesListed.current, summary.kpis.vehiclesListed.previous],
        ['Dealers approved', summary.kpis.dealersApproved.current, summary.kpis.dealersApproved.previous],
        [
          'Sell-through rate (%)',
          sellRate(rate.soldCurrent, rate.offeredCurrent),
          sellRate(rate.soldPrevious, rate.offeredPrevious),
        ],
        ['Active dealers (bought at least once)', summary.kpis.activeDealers.current, summary.kpis.activeDealers.previous],
        [],
        ['Month', 'Purchase value (NZD)', 'Purchases', 'Vehicles listed', 'Dealers approved', 'Sell-through rate (%)'],
        ...summary.monthlySeries.map((m) => [
          m.fullLabel,
          m.purchaseValueNZD.toFixed(2),
          m.purchaseCount,
          m.vehiclesListed,
          m.dealersApproved,
          m.sellThroughRate.toFixed(1),
        ]),
      ];

      const csv = toCsvRows(rows);
      const stamp = new Intl.DateTimeFormat('en-CA', { timeZone: 'Pacific/Auckland' }).format(now);
      return { filename: `programme_overview_${stamp}.csv`, csv };
    });
  }
}
