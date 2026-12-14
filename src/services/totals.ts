/**
 * Single source of truth for estimate and invoice totals.
 *
 * subtotal = labor + material + markup
 * gst      = subtotal × gst_percentage
 * total    = subtotal + gst
 *
 * "Subtotal" (subtotal_amount) always means after markup, before tax.
 * Each step is rounded to cents.
 *
 * Every server path that writes total_amount must go through computeTotals,
 * totalsFromSubtotal or totalsIncludingGst. The client imports this module for its previews.
 * Rates are read with explicit null checks so a stored rate of 0 stays 0.
 */

// The one place the default GST rate is set (percent).
export const DEFAULT_GST_PERCENTAGE = 5;

/**
 * When GST was added to the app, in UTC, in the same format as estimates.created_at.
 * Estimates created before this are pre-GST: the GST correction set their rate to 0, so
 * converting one to an invoice today uses DEFAULT_GST_PERCENTAGE instead of its stored 0.
 *
 * Fixed value: the time of commit c7eedab "Add GST support" (2026-07-11 14:35:17 -0700).
 * No estimate could carry a GST rate before that code existed. In production the last
 * pre-GST estimate (EST-0019) was created 2026-07-10 23:45:56 and the first with GST
 * (EST-0020) 2026-07-11 23:28:34, both UTC, so no estimate falls between this cutoff
 * and the production add_gst_support migration.
 */
export const GST_START_UTC = '2026-07-11 21:35:17';

export interface TotalsArea {
  labor_cost?: number | string | null;
  labor_hours?: number | string | null;
  labor_rate?: number | string | null;
  material_cost?: number | string | null;
}

export interface Totals {
  labor_cost: number;
  material_cost: number;
  markup_percentage: number;
  markup_amount: number;
  subtotal_amount: number;
  gst_percentage: number;
  gst_amount: number;
  total_amount: number;
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function toNumber(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function isSet(value: unknown): boolean {
  return value !== null && value !== undefined && value !== '';
}

/** Labor for one area: the direct labor_cost when present, otherwise hours × rate. */
export function areaLaborCost(area: TotalsArea): number {
  if (isSet(area.labor_cost)) return toNumber(area.labor_cost);
  return toNumber(area.labor_hours) * toNumber(area.labor_rate);
}

/** Resolve a stored or submitted rate, falling back only when it is missing (not when it is 0). */
export function resolveRate(...candidates: unknown[]): number {
  for (const candidate of candidates) {
    if (isSet(candidate)) return toNumber(candidate);
  }
  return 0;
}

/** Totals for a document whose subtotal (labor + material + markup) is already known. */
export function totalsFromSubtotal(subtotal: number, gstPercentage: number): Pick<Totals, 'subtotal_amount' | 'gst_percentage' | 'gst_amount' | 'total_amount'> {
  const subtotal_amount = roundMoney(subtotal);
  const gst_amount = roundMoney(subtotal_amount * (gstPercentage / 100));
  return {
    subtotal_amount,
    gst_percentage: gstPercentage,
    gst_amount,
    total_amount: roundMoney(subtotal_amount + gst_amount),
  };
}

/**
 * Split GST out of a total that already includes it (the total is kept as is).
 * Used when a document's billed total is treated as GST-included.
 */
export function totalsIncludingGst(total: number, gstPercentage: number): Pick<Totals, 'subtotal_amount' | 'gst_percentage' | 'gst_amount' | 'total_amount'> {
  const total_amount = roundMoney(total);
  const subtotal_amount = roundMoney(total_amount / (1 + gstPercentage / 100));
  return {
    subtotal_amount,
    gst_percentage: gstPercentage,
    gst_amount: roundMoney(total_amount - subtotal_amount),
    total_amount,
  };
}

export function computeTotals(params: {
  areas: TotalsArea[];
  markupPercentage: number;
  gstPercentage: number;
}): Totals {
  let labor = 0;
  let material = 0;
  for (const area of params.areas) {
    labor += areaLaborCost(area);
    material += toNumber(area.material_cost);
  }

  const labor_cost = roundMoney(labor);
  const material_cost = roundMoney(material);
  const markup_amount = roundMoney((labor_cost + material_cost) * (params.markupPercentage / 100));

  return {
    labor_cost,
    material_cost,
    markup_percentage: params.markupPercentage,
    markup_amount,
    ...totalsFromSubtotal(labor_cost + material_cost + markup_amount, params.gstPercentage),
  };
}
