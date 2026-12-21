import type { FulfilmentMethod } from '../../generated/prisma/enums.js';
import type { MailMessage } from '../mail/mail-transport.js';
import type { EmailConfig, LandedPriceBreakdown } from '../pricing/pricing.types.js';
import { fulfilmentLabel } from './purchase-flow.js';

export type EmailParty = 'NISSAN_JP_EXPORT' | 'HEIWA_AUTO';

export interface PurchaseEmailInput {
  readonly purchaseNumber: string;
  readonly purchasedAt: Date;
  readonly vehicle: {
    readonly year: number;
    readonly make: string;
    readonly model: string;
    readonly grade: string;
    readonly stockId: string;
    readonly vinChassis: string;
    readonly color: string;
    readonly odometerKm: number;
    readonly location: string;
    readonly japanLocation: string | null;
    readonly modelCode: string | null;
    readonly firstRegistration: string | null;
    readonly auctionGrade: string | null;
    readonly auctionCondition: string | null;
  };
  readonly priceSnapshot: LandedPriceBreakdown;
  readonly dealerName: string;
  readonly dealerCode: string;
  readonly purchasedByUserName: string;
  readonly fulfilment: FulfilmentMethod;
  readonly termsVersion: string;
  readonly portalOrigin?: string;
}

const PARTY_ACTION: Record<EmailParty, { readonly audience: string; readonly action: string }> = {
  NISSAN_JP_EXPORT: {
    audience: 'Nissan Japan (Party A)',
    action: 'Please invoice Heiwa Auto (Party B) for this vehicle.',
  },
  HEIWA_AUTO: {
    audience: 'Heiwa Auto (Party B)',
    action:
      'Nissan Japan (Party A) will invoice you for this vehicle. Please pay Nissan Japan and prepare the vehicle for export through the standard process.',
  },
};

const formatNZD = (n: number): string =>
  `$${n.toLocaleString('en-NZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const formatJPY = (n: number): string => `¥${Math.round(n).toLocaleString('en-NZ')}`;

const esc = (s: string | number | undefined | null): string =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const FONT = "Roboto, -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif";
const MONO = "'SFMono-Regular', Consolas, 'Liberation Mono', Menlo, monospace";

function rows(items: readonly [string, string, boolean?][]): string {
  return items
    .map(
      ([k, v, strong], i) => `
        <tr>
          <td style="padding:8px 0;${i ? 'border-top:1px solid #F1F5F9;' : ''}font-size:12px;color:#64748B;width:44%;vertical-align:top;">${esc(k)}</td>
          <td style="padding:8px 0;${i ? 'border-top:1px solid #F1F5F9;' : ''}font-size:13px;color:#0F172A;text-align:right;font-family:${MONO};${strong ? 'font-weight:700;' : ''}">${esc(v)}</td>
        </tr>`,
    )
    .join('');
}

function section(title: string, body: string): string {
  return `
    <tr>
      <td style="padding:0 28px 20px;">
        <div style="font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#64748B;margin:0 0 6px;">${esc(title)}</div>
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">${body}</table>
      </td>
    </tr>`;
}

export function buildPurchaseConfirmationEmails(input: PurchaseEmailInput, emailConfig: EmailConfig): MailMessage[] {
  const { vehicle: v, priceSnapshot: p } = input;
  const subject = `Purchase confirmed — ${v.year} ${v.make} ${v.model} (${v.stockId}) — ${input.purchaseNumber}`;
  const cc = [emailConfig.autohubCc.email];
  const firstRegistration = v.firstRegistration || String(v.year);
  const auctionGradeText = v.auctionCondition || v.auctionGrade || 'Not graded';
  const japanLocation = v.japanLocation || v.location;
  const purchasedAtText = input.purchasedAt.toLocaleString('en-NZ', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Pacific/Auckland',
  });
  const logoHtml = input.portalOrigin?.startsWith('https://')
    ? `<td style="vertical-align:middle;width:64px;"><img src="${esc(`${input.portalOrigin.replace(/\/$/, '')}/nissan-logo-white.png`)}" width="52" height="44" alt="Nissan" style="display:block;border:0;width:52px;height:auto;"></td>`
    : '';

  const parties: readonly { readonly party: EmailParty; readonly name: string; readonly email: string }[] = [
    { party: 'NISSAN_JP_EXPORT', name: emailConfig.nissanJapan.name, email: emailConfig.nissanJapan.email },
    { party: 'HEIWA_AUTO', name: emailConfig.heiwaAuto.name, email: emailConfig.heiwaAuto.email },
  ];

  return parties.map(({ party, name, email }) => {
    const { audience, action } = PARTY_ACTION[party];
    const text = [
      `Kia ora ${name},`,
      '',
      'A vehicle has been purchased through the Nissan Used Import Programme Portal.',
      '',
      `Purchase:        ${input.purchaseNumber}`,
      `Purchased at:    ${purchasedAtText}`,
      '',
      `Vehicle:         ${v.year} ${v.make} ${v.model} ${v.grade}`,
      `Stock ID:        ${v.stockId}`,
      `Chassis No.:     ${v.vinChassis}`,
      ...(v.modelCode ? [`Model Code:      ${v.modelCode}`] : []),
      `Color:           ${v.color}`,
      `Mileage:         ${v.odometerKm.toLocaleString('en-NZ')} km`,
      `First reg.:      ${firstRegistration}`,
      `Auction grade:   ${auctionGradeText}`,
      `Japan location:  ${japanLocation}`,
      '',
      `Car cost:        ${formatJPY(p.carCostJPY)}`,
      `FOB (JPY):       ${formatJPY(p.fobJPY)}`,
      `Total Buy Price: ${formatNZD(p.totalBuyPriceNZD)} (Components A + B)`,
      '',
      `Purchasing dealer: ${input.dealerName} (${input.dealerCode})`,
      `Purchased by:      ${input.purchasedByUserName}`,
      `Fulfilment:        ${fulfilmentLabel(input.fulfilment)}`,
      `Terms version:     ${input.termsVersion}`,
      '',
      `Action for ${audience}: ${action}`,
    ].join('\n');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#F8FAFC;font-family:${FONT};color:#0F172A;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F8FAFC;">
    <tr>
      <td align="center" style="padding:24px 12px;">
        <table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#FFFFFF;border:1px solid #E2E8F0;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="background:#000000;padding:18px 28px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
                <tr>
                  ${logoHtml}
                  <td style="vertical-align:middle;">
                    <div style="font-size:11px;color:#CBD5E1;letter-spacing:.04em;">Nissan New Zealand</div>
                    <div style="font-size:15px;font-weight:700;color:#FFFFFF;">Used Import Programme</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr><td style="height:3px;background:#C3002F;line-height:3px;font-size:0;">&nbsp;</td></tr>
          <tr>
            <td style="padding:26px 28px 6px;">
              <div style="font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:#C3002F;">Purchase confirmed</div>
              <div style="margin-top:6px;font-size:20px;font-weight:800;color:#0F172A;">${esc(`${v.year} ${v.make} ${v.model}`)}</div>
              <div style="margin-top:4px;font-size:12px;color:#64748B;">
                <span style="font-family:${MONO};">${esc(input.purchaseNumber)}</span> · ${esc(purchasedAtText)}
              </div>
              <p style="margin:16px 0 0;font-size:13px;line-height:1.55;color:#334155;">
                Kia ora ${esc(name)},<br>
                a vehicle has been bought through the Nissan Used Import Programme Portal (Buy Now).
              </p>
            </td>
          </tr>
          <tr>
            <td style="padding:16px 28px 22px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#FFF5F5;border:1px solid #FFE3E3;border-left:4px solid #C3002F;border-radius:10px;">
                <tr>
                  <td style="padding:12px 14px;">
                    <div style="font-size:11px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:#A10026;">Action for ${esc(audience)}</div>
                    <div style="margin-top:4px;font-size:13px;line-height:1.5;color:#0F172A;">${esc(action)}</div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          ${section(
            'Vehicle',
            rows([
              ['Vehicle', `${v.year} ${v.make} ${v.model} ${v.grade}`],
              ['Stock ID', v.stockId],
              ['Chassis No.', v.vinChassis],
              ...(v.modelCode ? [['Model Code', v.modelCode] as [string, string]] : []),
              ['Color', v.color],
              ['Mileage', `${v.odometerKm.toLocaleString('en-NZ')} km`],
              ['First Registration', firstRegistration],
              ['Auction Grade / Condition', auctionGradeText],
              ['Location in Japan', japanLocation],
            ]),
          )}
          ${section(
            'Price',
            rows([
              ['Car cost', formatJPY(p.carCostJPY)],
              ['FOB (JPY)', formatJPY(p.fobJPY)],
              ['Total Buy Price (Components A + B)', formatNZD(p.totalBuyPriceNZD), true],
            ]),
          )}
          ${section(
            'Purchasing dealer',
            rows([
              ['Dealer', `${input.dealerName} (${input.dealerCode})`],
              ['Purchased by', input.purchasedByUserName],
              ['Collection / delivery', fulfilmentLabel(input.fulfilment)],
              ['Terms accepted', input.termsVersion],
            ]),
          )}
          <tr>
            <td style="padding:16px 28px 22px;border-top:1px solid #E2E8F0;background:#F8FAFC;">
              <p style="margin:0;font-size:11px;line-height:1.6;color:#64748B;">
                This email was sent automatically by the Nissan Used Import Programme Portal, with a copy to Autohub (${esc(emailConfig.autohubCc.email)}).
                Please do not reply to this address.
              </p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

    return { to: email, cc, subject, text, html };
  });
}
