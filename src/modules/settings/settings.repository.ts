import { Injectable } from '@nestjs/common';
import type { Tx } from '../../database/database.service.js';
import type { Prisma, ProgrammeSettings } from '../../generated/prisma/client.js';
import { DEFAULT_PROGRAMME_SETTINGS } from '../pricing/pricing.defaults.js';
import type { ComponentCConfig, EmailConfig, PricingConfig, ProgrammeSettingsSnapshot } from '../pricing/pricing.types.js';
import { componentCConfigSchema, emailConfigSchema, pricingConfigSchema, type UpdateSettingsInput } from './settings.schemas.js';

const SINGLETON_ID = 1;

export interface ProgrammeSettingsRecord extends ProgrammeSettingsSnapshot {
  readonly updatedAt: Date;
}

@Injectable()
export class SettingsRepository {
  async ensureSeeded(tx: Tx): Promise<void> {
    await tx.programmeSettings.createMany({
      data: {
        id: SINGLETON_ID,
        pricingConfig: DEFAULT_PROGRAMME_SETTINGS.pricing as unknown as Prisma.InputJsonValue,
        componentCConfig: DEFAULT_PROGRAMME_SETTINGS.componentC as unknown as Prisma.InputJsonValue,
        emailConfig: DEFAULT_PROGRAMME_SETTINGS.email as unknown as Prisma.InputJsonValue,
        listingHours: DEFAULT_PROGRAMME_SETTINGS.listingHours,
        termsVersion: DEFAULT_PROGRAMME_SETTINGS.termsVersion,
      },
      skipDuplicates: true,
    });
  }

  async findCurrent(tx: Tx): Promise<ProgrammeSettingsRecord | null> {
    const row = await tx.programmeSettings.findUnique({ where: { id: SINGLETON_ID } });
    return row ? toRecord(row) : null;
  }

  async update(tx: Tx, input: UpdateSettingsInput, updatedByUserId: string): Promise<ProgrammeSettingsRecord> {
    let email: EmailConfig | undefined;
    if (input.email) {
      const current = await tx.programmeSettings.findUnique({ where: { id: SINGLETON_ID }, select: { emailConfig: true } });
      const stored = current ? (emailConfigSchema.parse(current.emailConfig) as EmailConfig) : DEFAULT_PROGRAMME_SETTINGS.email;
      email = { ...stored, ...stripUndefined(input.email) };
    }
    const updated = await tx.programmeSettings.update({
      where: { id: SINGLETON_ID },
      data: {
        ...(input.pricing ? { pricingConfig: input.pricing as unknown as Prisma.InputJsonValue } : {}),
        ...(input.componentC ? { componentCConfig: input.componentC as unknown as Prisma.InputJsonValue } : {}),
        ...(email ? { emailConfig: email as unknown as Prisma.InputJsonValue } : {}),
        ...(input.listingHours !== undefined ? { listingHours: input.listingHours } : {}),
        ...(input.termsVersion !== undefined ? { termsVersion: input.termsVersion } : {}),
        updatedByUserId,
      },
    });
    return toRecord(updated);
  }
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

function toRecord(row: ProgrammeSettings): ProgrammeSettingsRecord {
  return {
    pricing: pricingConfigSchema.parse(row.pricingConfig) as PricingConfig,
    componentC: componentCConfigSchema.parse(row.componentCConfig) as ComponentCConfig,
    email: emailConfigSchema.parse(row.emailConfig) as EmailConfig,
    listingHours: row.listingHours,
    termsVersion: row.termsVersion,
    updatedAt: row.updatedAt,
  };
}
