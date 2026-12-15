/**
 * Whether converting an estimate to an invoice charges GST, and at what rate. One rule, used by the
 * conversion itself, the estimate screens and the convert confirmation, so they cannot disagree.
 *
 *   1. charge_gst set (Yes = 1 / No = 0): always honoured.
 *   2. charge_gst empty (estimates from before this choice existed):
 *      - created before GST_START_UTC: the default rate (their stored 0% came from the GST correction);
 *      - otherwise: the estimate's stored rate.
 */
import { DEFAULT_GST_PERCENTAGE, GST_START_UTC, resolveRate } from './totals';

export type GstReason = 'chosen' | 'before_gst' | 'estimate_rate';
export interface GstOnConversion {
  charge: boolean;
  rate: number;
  reason: GstReason;
}

/** SQLite timestamps ('YYYY-MM-DD HH:MM:SS', UTC) and ISO strings; null if unreadable. */
export function parseUtc(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const s = value.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (m) {
    const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4] ?? '00'}:${m[5] ?? '00'}:${m[6] ?? '00'}${m[7] ?? 'Z'}`;
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : null;
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

const GST_START = parseUtc(GST_START_UTC) as number;

export function isBeforeGstStart(createdAt: unknown): boolean {
  const t = parseUtc(createdAt);
  return t !== null && t < GST_START;
}

export function gstOnConversion(estimate: { charge_gst?: unknown; gst_percentage?: unknown; created_at?: unknown }): GstOnConversion {
  const choice = estimate.charge_gst;
  if (choice !== null && choice !== undefined && choice !== '') {
    const charge = Number(choice) === 1;
    return { charge, rate: charge ? DEFAULT_GST_PERCENTAGE : 0, reason: 'chosen' };
  }
  if (isBeforeGstStart(estimate.created_at)) {
    return { charge: DEFAULT_GST_PERCENTAGE > 0, rate: DEFAULT_GST_PERCENTAGE, reason: 'before_gst' };
  }
  const rate = resolveRate(estimate.gst_percentage, DEFAULT_GST_PERCENTAGE);
  return { charge: rate > 0, rate, reason: 'estimate_rate' };
}

/** Parse a Charge GST value from a request: true/false (also 1/0, "true"/"false"); undefined = not sent. */
export function parseChargeGst(raw: unknown): { ok: true; value: boolean | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === true || raw === 1 || raw === '1' || raw === 'true') return { ok: true, value: true };
  if (raw === false || raw === 0 || raw === '0' || raw === 'false') return { ok: true, value: false };
  return { ok: false, error: 'charge_gst must be true or false' };
}
