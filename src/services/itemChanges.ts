/**
 * Job items (stored in project_areas): validation and saving in place.
 *
 * Items are matched by id and only the fields whose value actually changed are written. Blank stays
 * blank (no painting or pricing defaults are filled in), ids stay stable, and only items that were
 * really added or removed are inserted or deleted. Everything is validated before anything is
 * written, so a refused save changes nothing.
 *
 * Job types: every new item gets one explicitly. Items that existed before job types have none
 * (NULL) and keep none until someone gives them one; copies (conversion, a new estimate version)
 * keep the source item's type, empty included. Painting fields are cleared only when an item has a
 * type other than Painting; untyped items keep theirs, so nothing old is relabelled or emptied.
 */

export const ITEM_FIELDS = [
  'area_name', 'job_type', 'area_type', 'surface_type', 'square_footage', 'ceiling_height', 'prep_requirements',
  'paint_type', 'paint_brand', 'paint_color', 'finish_type', 'number_of_coats',
  'labor_hours', 'labor_rate', 'labor_cost', 'material_cost', 'notes'
] as const;
export type ItemField = typeof ITEM_FIELDS[number];

/** Fields that only apply to Painting items (shown in the optional Painting section). */
export const PAINTING_FIELDS: ItemField[] = [
  'area_type', 'surface_type', 'square_footage', 'ceiling_height', 'prep_requirements',
  'paint_type', 'paint_brand', 'paint_color', 'finish_type', 'number_of_coats'
];
export const PAINTING = 'Painting';
export const DEFAULT_JOB_TYPES = ['Painting', 'Cleaning', 'Repair', 'Other'];
export const JOB_TYPE_MAX = 40;

const NUMERIC = new Set<ItemField>([
  'square_footage', 'ceiling_height', 'number_of_coats', 'labor_hours', 'labor_rate', 'labor_cost', 'material_cost'
]);
const AREA_TYPES = new Set(['indoor', 'outdoor']);

type Value = string | number | null;
export type ItemValues = Partial<Record<ItemField, Value>>;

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
  if (field === 'job_type') {
    const t = String(raw).trim();
    if (t === '') return { ok: true, value: null };
    if (t.length > JOB_TYPE_MAX) return { ok: false, error: `job type must be at most ${JOB_TYPE_MAX} characters` };
    return { ok: true, value: t };
  }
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

/** Validate and normalise one sent item. */
function readItem(rawItem: unknown, index: number): { ok: true; item: Record<string, unknown>; values: ItemValues } | { ok: false; error: string } {
  if (!rawItem || typeof rawItem !== 'object') return { ok: false, error: `Item ${index + 1} is not valid` };
  const item = rawItem as Record<string, unknown>;
  const values: ItemValues = {};
  for (const field of ITEM_FIELDS) {
    const r = normalize(field, item[field]);
    if (!r.ok) return { ok: false, error: `Item ${index + 1}: ${r.error}` };
    if (r.value !== undefined) values[field] = r.value;
  }
  if (values.area_type !== undefined && values.area_type !== null && !AREA_TYPES.has(String(values.area_type))) {
    return { ok: false, error: `Item ${index + 1}: area_type must be indoor or outdoor` };
  }
  return { ok: true, item, values };
}

/**
 * Values for a new item. A job type is required, except for copies of existing items
 * (allowUntyped: a new estimate version), which keep the source's type, empty included.
 * An item with a type other than Painting stores every painting field as NULL explicitly.
 */
export function itemForInsert(
  rawItem: unknown,
  index = 0,
  options: { allowUntyped?: boolean } = {}
): { ok: true; values: ItemValues } | { ok: false; error: string } {
  const r = readItem(rawItem, index);
  if (!r.ok) return r;
  const values = { ...r.values };
  if (values.area_name === undefined || values.area_name === null || String(values.area_name).trim() === '') {
    return { ok: false, error: `Item ${index + 1}: a description is required` };
  }
  if (values.job_type === undefined || values.job_type === null) {
    if (!options.allowUntyped) return { ok: false, error: `Item ${index + 1}: a job type is required` };
    values.job_type = null;
  } else if (values.job_type !== PAINTING) {
    for (const field of PAINTING_FIELDS) values[field] = null;
  }
  return { ok: true, values };
}

export interface ItemPlan {
  updates: { id: number; set: ItemValues }[];
  inserts: ItemValues[];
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
    const hasId = rawItem && typeof rawItem === 'object'
      && (rawItem as any).id !== undefined && (rawItem as any).id !== null && (rawItem as any).id !== '';
    if (hasId) {
      const r = readItem(rawItem, index);
      if (!r.ok) return r;
      const { item, values } = r;
      const id = Number(item.id);
      const row = byId.get(id);
      if (!row) return { ok: false, error: `Item ${index + 1} (id ${item.id}) does not belong to this document` };
      if (kept.has(id)) return { ok: false, error: `Item id ${id} is listed twice` };
      kept.add(id);
      if (values.area_name === null) return { ok: false, error: `Item ${index + 1}: a description is required` };
      const storedType = row.job_type === undefined || row.job_type === '' ? null : row.job_type;
      if (values.job_type === null && storedType !== null) {
        return { ok: false, error: `Item ${index + 1}: a job type is required` };
      }
      // Untyped items (from before job types) stay untyped unless a type is given
      const effectiveType = values.job_type !== undefined ? values.job_type : storedType;
      if (effectiveType !== null && effectiveType !== PAINTING) {
        // A type other than Painting: painting fields are blank, whatever was sent
        for (const field of PAINTING_FIELDS) values[field] = null;
      }
      const set: ItemValues = {};
      for (const field of ITEM_FIELDS) {
        const next = values[field];
        if (next !== undefined && !same(field, row[field], next)) set[field] = next;
      }
      if (Object.keys(set).length > 0) plan.updates.push({ id, set });
    } else {
      const r = itemForInsert(rawItem, index);
      if (!r.ok) return r;
      plan.inserts.push(r.values);
    }
  }

  for (const id of byId.keys()) if (!kept.has(id)) plan.deletes.push(id);
  const changed = plan.updates.length + plan.inserts.length + plan.deletes.length > 0;
  return { ok: true, plan, changed };
}
