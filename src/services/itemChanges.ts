/**
 * Saving an estimate's items in place.
 *
 * Items are matched by id and only the fields whose value actually changed are written. Blank stays
 * blank (no painting or pricing defaults are filled in), ids stay stable, and only items that were
 * really added or removed are inserted or deleted. Everything is validated before anything is
 * written, so a refused save changes nothing.
 */

export const ITEM_FIELDS = [
  'area_name', 'area_type', 'surface_type', 'square_footage', 'ceiling_height', 'prep_requirements',
  'paint_type', 'paint_brand', 'paint_color', 'finish_type', 'number_of_coats',
  'labor_hours', 'labor_rate', 'labor_cost', 'material_cost', 'notes'
] as const;
export type ItemField = typeof ITEM_FIELDS[number];

const NUMERIC = new Set<ItemField>([
  'square_footage', 'ceiling_height', 'number_of_coats', 'labor_hours', 'labor_rate', 'labor_cost', 'material_cost'
]);
const AREA_TYPES = new Set(['indoor', 'outdoor']);

type Value = string | number | null;

/** undefined = not sent (leave as is); '' or null = blank (NULL); numbers must be numbers. */
function normalize(field: ItemField, raw: unknown): { ok: true; value: Value | undefined } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (raw === null || raw === '') return { ok: true, value: null };
  if (NUMERIC.has(field)) {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
    if (!Number.isFinite(n)) return { ok: false, error: `${field} must be a number` };
    return { ok: true, value: n };
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') return { ok: false, error: `${field} must be text` };
  return { ok: true, value: String(raw) };
}

/** Stored values: '' and NULL are both blank; numeric columns compare as numbers. */
export function sameItemValue(field: ItemField, stored: unknown, next: unknown): boolean {
  const r = normalize(field, next);
  return r.ok && r.value !== undefined ? same(field, stored, r.value) : r.ok;
}

function same(field: ItemField, stored: unknown, next: Value): boolean {
  const blank = (v: unknown) => v === null || v === undefined || v === '';
  if (blank(stored) && next === null) return true;
  if (blank(stored) || next === null) return false;
  if (NUMERIC.has(field)) return Number(stored) === Number(next);
  return String(stored) === String(next);
}

export interface ItemPlan {
  updates: { id: number; set: Partial<Record<ItemField, Value>> }[];
  inserts: Partial<Record<ItemField, Value>>[];
  deletes: number[];
}

export function planItemChanges(
  current: Array<Record<string, unknown> & { id: number }>,
  sent: unknown[]
): { ok: true; plan: ItemPlan; changed: boolean } | { ok: false; error: string } {
  const byId = new Map(current.map((row) => [Number(row.id), row]));
  const plan: ItemPlan = { updates: [], inserts: [], deletes: [] };
  const kept = new Set<number>();

  for (const [index, rawItem] of sent.entries()) {
    if (!rawItem || typeof rawItem !== 'object') return { ok: false, error: `Item ${index + 1} is not valid` };
    const item = rawItem as Record<string, unknown>;
    const values: Partial<Record<ItemField, Value>> = {};
    for (const field of ITEM_FIELDS) {
      const r = normalize(field, item[field]);
      if (!r.ok) return { ok: false, error: `Item ${index + 1}: ${r.error}` };
      if (r.value !== undefined) values[field] = r.value;
    }
    if (values.area_type !== undefined && values.area_type !== null && !AREA_TYPES.has(String(values.area_type))) {
      return { ok: false, error: `Item ${index + 1}: area_type must be indoor or outdoor` };
    }

    const hasId = item.id !== undefined && item.id !== null && item.id !== '';
    if (hasId) {
      const id = Number(item.id);
      const row = byId.get(id);
      if (!row) return { ok: false, error: `Item ${index + 1} (id ${item.id}) does not belong to this estimate` };
      if (kept.has(id)) return { ok: false, error: `Item id ${id} is listed twice` };
      kept.add(id);
      if (values.area_name === null) return { ok: false, error: `Item ${index + 1}: a description is required` };
      const set: Partial<Record<ItemField, Value>> = {};
      for (const field of ITEM_FIELDS) {
        const next = values[field];
        if (next !== undefined && !same(field, row[field], next)) set[field] = next;
      }
      if (Object.keys(set).length > 0) plan.updates.push({ id, set });
    } else {
      if (values.area_name === undefined || values.area_name === null || String(values.area_name).trim() === '') {
        return { ok: false, error: `Item ${index + 1}: a description is required` };
      }
      plan.inserts.push(values);
    }
  }

  for (const id of byId.keys()) if (!kept.has(id)) plan.deletes.push(id);
  const changed = plan.updates.length + plan.inserts.length + plan.deletes.length > 0;
  return { ok: true, plan, changed };
}
