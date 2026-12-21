import { Injectable, type OnModuleInit } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { DatabaseService, type Tx } from '../../database/database.service.js';
import { AuditAction } from '../audit/audit-actions.js';
import { changesMetadata, deepChanges } from '../audit/audit-changes.js';
import { AuditService } from '../audit/audit.service.js';
import { DEFAULT_PROGRAMME_SETTINGS } from '../pricing/pricing.defaults.js';
import { SettingsRepository, type ProgrammeSettingsRecord } from './settings.repository.js';
import {
  toAdminSettingsResponse,
  toDealerSettingsResponse,
  toPublicSettingsResponse,
  type AdminSettingsResponse,
  type DealerSettingsResponse,
  type PublicSettingsResponse,
} from './settings.response.js';
import { updateSettingsSchema, type UpdateSettingsInput } from './settings.schemas.js';

@Injectable()
export class SettingsService implements OnModuleInit {
  constructor(
    private readonly db: DatabaseService,
    private readonly repo: SettingsRepository,
    private readonly audit: AuditService,
  ) {}

  async onModuleInit(): Promise<void> {
    await this.db.asSystem((tx) => this.repo.ensureSeeded(tx));
  }

  /** Unauthenticated registration metadata (no pricing secrets or party emails). */
  async getPublic(): Promise<PublicSettingsResponse> {
    const record = await this.db.asSystem((tx) => this.readOrFallback(tx));
    return toPublicSettingsResponse(record);
  }

  async getForCurrentUser(): Promise<AdminSettingsResponse | DealerSettingsResponse> {
    const principal = this.requirePrincipal();
    const record = await this.db.asCurrentUser((tx) => this.readOrFallback(tx));
    if (principal.role === 'AUTOHUB_ADMIN' || principal.role === 'READONLY_AUDITOR') {
      return toAdminSettingsResponse(record);
    }
    return toDealerSettingsResponse(record);
  }

  /** Used internally by domain services inside an existing transaction. */
  async getSnapshot(tx: Tx): Promise<ProgrammeSettingsRecord> {
    return this.readOrFallback(tx);
  }

  async update(input: UpdateSettingsInput): Promise<AdminSettingsResponse> {
    const principal = this.requirePrincipal();
    const updated = await this.db.asCurrentUser(async (tx) => {
      await this.repo.ensureSeeded(tx);
      const before = await this.repo.findCurrent(tx);
      const next = await this.repo.update(tx, input, principal.userId);
      const updatedSections = Object.entries(input)
        .filter(([, value]) => value !== undefined)
        .map(([key]) => key);
      await this.audit.record(tx, {
        action: AuditAction.SettingsUpdated,
        outcome: 'SUCCESS',
        target: { type: 'programme_settings', id: '1' },
        metadata: {
          updatedSections,
          termsVersion: next.termsVersion,
          listingHours: next.listingHours,
          ...changesMetadata(settingsChanges(before, next)),
        },
      });
      return next;
    });
    return toAdminSettingsResponse(updated);
  }

  /**
   * Restores pricing, Component C, listing hours and terms version to their defaults.
   * The party email addresses are kept: the defaults are placeholders, and resetting them
   * would send every later purchase confirmation to addresses nobody reads.
   */
  async resetToDefaults(): Promise<AdminSettingsResponse> {
    const principal = this.requirePrincipal();
    const updated = await this.db.asCurrentUser(async (tx) => {
      await this.repo.ensureSeeded(tx);
      const { pricing, componentC, listingHours, termsVersion } = DEFAULT_PROGRAMME_SETTINGS;
      const defaults = updateSettingsSchema.parse({ pricing, componentC, listingHours, termsVersion });
      const before = await this.repo.findCurrent(tx);
      const next = await this.repo.update(tx, defaults, principal.userId);
      await this.audit.record(tx, {
        action: AuditAction.SettingsReset,
        outcome: 'SUCCESS',
        target: { type: 'programme_settings', id: '1' },
        metadata: {
          resetSections: ['pricing', 'componentC', 'listingHours', 'termsVersion'],
          keptSections: ['email'],
          termsVersion: next.termsVersion,
          listingHours: next.listingHours,
          ...changesMetadata(settingsChanges(before, next)),
        },
      });
      return next;
    });
    return toAdminSettingsResponse(updated);
  }

  private async readOrFallback(tx: Tx): Promise<ProgrammeSettingsRecord> {
    const row = await this.repo.findCurrent(tx);
    if (row) return row;
    return { ...DEFAULT_PROGRAMME_SETTINGS, updatedAt: new Date(0) };
  }

  private requirePrincipal() {
    const principal = RequestContext.principal();
    if (!principal) throw new Error('SettingsService requires an authenticated principal');
    return principal;
  }
}

/** Setting-by-setting changes; `updatedAt` is bookkeeping, not a setting. */
function settingsChanges(before: ProgrammeSettingsRecord | null, after: ProgrammeSettingsRecord) {
  if (!before) return [];
  const { updatedAt: _before, ...from } = before;
  const { updatedAt: _after, ...to } = after;
  return deepChanges(from, to);
}
