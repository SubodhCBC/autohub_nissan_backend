import { z } from 'zod';

const MAX_CUSTOM_SPAN_DAYS = 730;
const MS_PER_DAY = 86_400_000;

export const dashboardQuerySchema = z
  .strictObject({
    preset: z.enum(['7D', '30D', '90D', '12M', 'CUSTOM']).default('30D'),
    /** CUSTOM: first and last day (inclusive), as New Zealand calendar dates. */
    from: z.iso.date().optional(),
    to: z.iso.date().optional(),
  })
  .superRefine((val, ctx) => {
    if (val.preset === 'CUSTOM') {
      if (!val.from || !val.to) {
        ctx.addIssue({
          code: 'custom',
          path: ['from'],
          message: 'from and to dates are required when preset is CUSTOM',
        });
        return;
      }
      // Dates in the wrong order are swapped (as the portal does); the span is still capped.
      const start = Date.parse(`${val.from}T00:00:00.000Z`);
      const end = Date.parse(`${val.to}T00:00:00.000Z`);
      if (Math.abs(end - start) / MS_PER_DAY > MAX_CUSTOM_SPAN_DAYS) {
        ctx.addIssue({ code: 'custom', path: ['to'], message: `Custom range cannot exceed ${MAX_CUSTOM_SPAN_DAYS} days` });
      }
    }
  });

export type DashboardQuery = z.infer<typeof dashboardQuerySchema>;
