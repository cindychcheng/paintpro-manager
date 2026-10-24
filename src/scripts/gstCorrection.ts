/**
 * One-off GST correction. Not run on boot: it is invoked by hand against a database file.
 *
 *   Dry run (default, opens the file read-only):
 *     npx ts-node src/scripts/gstCorrection.ts --db ./railway-copy.db
 *
 *   Apply:
 *     npx ts-node src/scripts/gstCorrection.ts --db /data/painting_business.db --apply \
 *       --invoice-ids 12,15 --estimate-ids 3 [--include-paid]
 *
 * What it does:
 *   1. Pre-GST documents (created before the add_gst_support migration completed) are
 *      zeroed: gst_percentage = 0, gst_amount = 0, subtotal_amount = total_amount.
 *      Totals are not changed, except that a total stored with fractions of a cent is
 *      rounded to cents (logged for invoices). The dry run flags any whose total is not
 *      labor + materials.
 *      An invoice with no created_at is placed by its source estimate's date, and only
 *      counts as pre-GST when that date and every payment date fall before the cutoff.
 *      Otherwise the run stops. created_at itself is never edited.
 *   2. Post-GST documents whose total does not include their GST are only listed, in two
 *      groups: pre-calc-fix (no GST stored at all) and in-between (everything else).
 *      They are corrected only when their IDs are passed explicitly.
 *      - Invoices: the current total is treated as the pre-GST subtotal and GST is added.
 *      - Paid invoices are refused unless --include-paid is passed. Their total is then
 *        treated as GST-included: GST is split out of it, and total and status are unchanged.
 *      - Estimates: totals are recomputed from their project areas, markup and GST rate.
 *   3. The dry run also lists estimates with non-zero markup, and invoices whose source
 *      estimate has non-zero markup or whose total does not match their project areas.
 *
 * Locking: waits up to 30 seconds (--busy-timeout ms) for a database lock. An apply takes
 * the write lock before reading anything, so a timeout exits with nothing changed.
 *
 * Idempotent: rows already holding the proposed values are skipped, and a post-GST row
 * that has been corrected is consistent and no longer listed. Each apply is recorded in
 * schema_migrations as gst_correction_<timestamp> with the IDs it changed.
 */
import sqlite3 from 'sqlite3';
import {
  computeTotals,
  totalsFromSubtotal,
  totalsIncludingGst,
  resolveRate,
  roundMoney,
  DEFAULT_GST_PERCENTAGE
} from '../services/totals';

const GST_MIGRATION = 'add_gst_support';
const NEAR_CUTOFF_SECONDS = 5 * 60;
export const DEFAULT_BUSY_TIMEOUT_MS = 30_000;

type Row = Record<string, any>;

class Db {
  private db: sqlite3.Database;

  private constructor(db: sqlite3.Database) {
    this.db = db;
  }

  static open(path: string, readOnly: boolean, busyTimeoutMs: number): Promise<Db> {
    const mode = readOnly ? sqlite3.OPEN_READONLY : sqlite3.OPEN_READWRITE;
    return new Promise((resolve, reject) => {
      const db = new sqlite3.Database(path, mode, (err) => {
        if (err) return reject(err);
        // Wait for other connections' locks (the running app) instead of failing at once
        db.configure('busyTimeout', busyTimeoutMs);
        resolve(new Db(db));
      });
    });
  }

  run(sql: string, params: any[] = []): Promise<{ changes: number }> {
    return new Promise((resolve, reject) => {
      this.db.run(sql, params, function (err) {
        if (err) reject(err);
        else resolve({ changes: this.changes });
      });
    });
  }

  get(sql: string, params: any[] = []): Promise<Row | undefined> {
    return new Promise((resolve, reject) => {
      this.db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row as Row | undefined)));
    });
  }

  all(sql: string, params: any[] = []): Promise<Row[]> {
    return new Promise((resolve, reject) => {
      this.db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows as Row[])));
    });
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => this.db.close((err) => (err ? reject(err) : resolve())));
  }
}

type Amounts = { subtotal_amount: number; gst_percentage: number; gst_amount: number; total_amount: number };

export interface Proposal {
  group: 'pre-gst' | 'in-between' | 'pre-calc-fix';
  table: 'estimates' | 'invoices';
  id: number;
  number: string | null;
  status: string;
  created_at: string;
  original_created_at: string | null; // invoices whose created_at was edited
  inferred_date: string | null; // invoices with no created_at: the dates used to place them
  rounded_from: number | null; // pre-GST total stored with fractions of a cent
  near_cutoff: boolean;
  current: Amounts;
  proposed: Amounts;
  markup_percentage: number | null; // estimates: own markup; invoices: source estimate's markup
  labor_material: number; // labor + materials from project areas, no markup
  areas_subtotal: number; // labor + materials + markup from project areas
  areas_mismatch: boolean; // pre-GST: subtotal ≠ labor + materials; post-GST: subtotal ≠ areas_subtotal
  paid: boolean;
  gst_included: boolean; // paid invoice: GST split out of the existing total
  paid_amount?: number;
  source_estimate_created_at?: string | null;
  signature?: 'migration-stamped' | 'other';
  changes: boolean;
}

export interface MarkupEstimate {
  id: number;
  number: string | null;
  status: string;
  created_at: string;
  markup_percentage: number;
}

export interface InvoiceAreaCheck {
  id: number;
  number: string | null;
  status: string;
  created_at: string;
  total_amount: number;
  source_markup: number | null;
  areas_subtotal: number; // labor + materials + source markup
  areas_total_with_gst: number; // areas_subtotal plus GST at the invoice's stored rate
  reasons: string[];
}

export interface CorrectionReport {
  cutoff: string;
  previousRuns: Row[];
  preGst: Proposal[];
  inBetween: Proposal[];
  preCalcFix: Proposal[];
  markupReview: { estimates: MarkupEstimate[]; invoices: InvoiceAreaCheck[] };
  applied: {
    zeroedEstimates: number[];
    zeroedInvoices: number[];
    invoices: number[];
    estimates: number[];
  } | null;
}

function toSeconds(sqliteDate: string): number {
  // SQLite CURRENT_TIMESTAMP is UTC 'YYYY-MM-DD HH:MM:SS'; edited invoices may hold 'YYYY-MM-DD'
  let iso = String(sqliteDate).trim().replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) iso += 'T00:00:00';
  if (!/(Z|[+-]\d{2}:?\d{2})$/.test(iso)) iso += 'Z';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`Unrecognised date: ${sqliteDate}`);
  return ms / 1000;
}

function money(row: Row, field: string): number {
  return roundMoney(Number(row[field] ?? 0));
}

function sameMoney(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.005;
}

function current(row: Row): Amounts {
  return {
    subtotal_amount: money(row, 'subtotal_amount'),
    gst_percentage: resolveRate(row.gst_percentage, DEFAULT_GST_PERCENTAGE),
    gst_amount: money(row, 'gst_amount'),
    total_amount: money(row, 'total_amount')
  };
}

function differs(a: Amounts, b: Amounts): boolean {
  return !sameMoney(a.subtotal_amount, b.subtotal_amount)
    || a.gst_percentage !== b.gst_percentage
    || !sameMoney(a.gst_amount, b.gst_amount)
    || !sameMoney(a.total_amount, b.total_amount);
}

/** A post-GST document is consistent when its total is its subtotal plus its GST. */
function isConsistent(row: Row): boolean {
  const c = current(row);
  if (c.subtotal_amount === 0 && c.total_amount !== 0) return false;
  const expected = totalsFromSubtotal(c.subtotal_amount, c.gst_percentage);
  return sameMoney(expected.gst_amount, c.gst_amount) && sameMoney(expected.total_amount, c.total_amount);
}

/** Created after the GST migration but before GST was added to the calculation: no GST stored. */
function isPreCalcFix(row: Row): boolean {
  const c = current(row);
  return c.gst_amount === 0 && (c.subtotal_amount === 0 || sameMoney(c.subtotal_amount, c.total_amount));
}

function signature(row: Row): Proposal['signature'] {
  const c = current(row);
  if (sameMoney(c.subtotal_amount, c.total_amount) && c.gst_amount > 0
    && sameMoney(c.gst_amount, roundMoney(c.total_amount * c.gst_percentage / 100))) {
    return 'migration-stamped';
  }
  return 'other';
}

function isSet(value: unknown): boolean {
  return value !== null && value !== undefined && value !== '';
}

/** End of the day for a date-only value, so a payment on the cutoff day does not count as before it. */
function latestSeconds(date: string): number {
  return toSeconds(date) + (/^\d{4}-\d{2}-\d{2}$/.test(String(date).trim()) ? 86399 : 0);
}

function isBusy(error: unknown): boolean {
  const e = error as { code?: string; message?: string };
  return e?.code === 'SQLITE_BUSY' || /SQLITE_BUSY|database is locked/.test(e?.message ?? '');
}

export async function runGstCorrection(options: {
  dbPath: string;
  apply?: boolean;
  invoiceIds?: number[];
  estimateIds?: number[];
  includePaid?: boolean;
  busyTimeoutMs?: number;
}): Promise<CorrectionReport> {
  const apply = options.apply === true;
  const includePaid = options.includePaid === true;
  const invoiceIds = new Set(options.invoiceIds ?? []);
  const estimateIds = new Set(options.estimateIds ?? []);
  const busyTimeoutMs = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const db = await Db.open(options.dbPath, !apply, busyTimeoutMs);
  let inTransaction = false;

  try {
    if (apply) {
      // Take the write lock before reading, so the proposals cannot go stale and a lock
      // timeout happens before anything is written
      await db.run('BEGIN IMMEDIATE');
      inTransaction = true;
    }

    const migration = await db.get(
      'SELECT completed_at FROM schema_migrations WHERE migration_name = ? AND status = ?',
      [GST_MIGRATION, 'completed']
    );
    if (!migration?.completed_at) {
      throw new Error(`Migration '${GST_MIGRATION}' has not completed in this database; nothing to correct.`);
    }
    const cutoff: string = migration.completed_at;
    const cutoffSeconds = toSeconds(cutoff);

    const previousRuns = await db.all(
      "SELECT migration_name, completed_at, details FROM schema_migrations WHERE migration_name LIKE 'gst_correction_%' ORDER BY id"
    );

    // Original created_at for invoices whose date was edited (earliest logged old value)
    const originalInvoiceDates = new Map<number, string>();
    const tables = (await db.all("SELECT name FROM sqlite_master WHERE type = 'table'")).map((t) => t.name);
    if (tables.includes('invoice_change_log')) {
      const edits = await db.all(
        "SELECT invoice_id, old_value FROM invoice_change_log WHERE field_name = 'created_at' ORDER BY id"
      );
      for (const edit of edits) {
        if (!originalInvoiceDates.has(edit.invoice_id) && edit.old_value) {
          originalInvoiceDates.set(edit.invoice_id, edit.old_value);
        }
      }
    }

    const paymentDates = new Map<number, string[]>();
    if (tables.includes('payments')) {
      for (const payment of await db.all('SELECT invoice_id, payment_date FROM payments ORDER BY payment_date')) {
        if (!isSet(payment.payment_date)) continue;
        paymentDates.set(payment.invoice_id, [...(paymentDates.get(payment.invoice_id) ?? []), payment.payment_date]);
      }
    }

    const estimates = await db.all('SELECT * FROM estimates ORDER BY id');
    const invoices = await db.all(`
      SELECT i.*, e.created_at AS source_estimate_created_at, e.markup_percentage AS source_markup
      FROM invoices i LEFT JOIN estimates e ON e.id = i.estimate_id
      ORDER BY i.id
    `);
    const areas = await db.all('SELECT * FROM project_areas');

    const areasFor = (field: 'estimate_id' | 'invoice_id', id: number) => areas.filter((a) => a[field] === id);

    const preGst: Proposal[] = [];
    const inBetween: Proposal[] = [];
    const preCalcFix: Proposal[] = [];
    const markupReview: CorrectionReport['markupReview'] = { estimates: [], invoices: [] };

    const classify = (table: 'estimates' | 'invoices', row: Row) => {
      const originalCreatedAt = table === 'invoices' ? originalInvoiceDates.get(row.id) ?? null : null;
      const number = table === 'estimates' ? row.estimate_number : row.invoice_number;
      let createdAt: string = originalCreatedAt ?? row.created_at;
      let inferredDate: string | null = null;
      if (!isSet(createdAt)) {
        if (table === 'estimates') {
          throw new Error(`Estimate id ${row.id} (${number ?? 'no number'}) has no created_at; cannot place it before or after the cutoff.`);
        }
        // Undated invoice: pre-GST only when its source estimate and every payment predate the cutoff
        const estimateDate: string | null = isSet(row.source_estimate_created_at) ? row.source_estimate_created_at : null;
        const payments = paymentDates.get(row.id) ?? [];
        const evidence = `source estimate ${estimateDate ?? 'none'}, payments ${payments.join(', ') || 'none'}`;
        if (!estimateDate) {
          throw new Error(`Invoice id ${row.id} (${number ?? 'no number'}) has no created_at and no source estimate date (${evidence}); cannot place it before or after the cutoff.`);
        }
        if (toSeconds(estimateDate) >= cutoffSeconds || payments.some((d) => latestSeconds(d) >= cutoffSeconds)) {
          throw new Error(`Invoice id ${row.id} (${number ?? 'no number'}) has no created_at, and its source estimate and payment dates do not all fall before the cutoff (${evidence}).`);
        }
        createdAt = estimateDate;
        inferredDate = evidence;
      }
      const createdSeconds = toSeconds(createdAt);
      // Invoices store no markup: their areas carry raw costs and the source estimate's markup applies
      const markup = table === 'estimates' ? resolveRate(row.markup_percentage) : row.source_markup ?? null;
      const docAreas = areasFor(table === 'estimates' ? 'estimate_id' : 'invoice_id', row.id);
      const areaTotals = computeTotals({ areas: docAreas, markupPercentage: resolveRate(markup), gstPercentage: 0 });
      const laborMaterial = roundMoney(areaTotals.labor_cost + areaTotals.material_cost);
      const paid = table === 'invoices' && row.status === 'paid';

      const base = {
        table,
        id: row.id,
        number,
        status: row.status,
        created_at: row.created_at,
        original_created_at: originalCreatedAt,
        inferred_date: inferredDate,
        near_cutoff: Math.abs(createdSeconds - cutoffSeconds) <= NEAR_CUTOFF_SECONDS,
        current: current(row),
        markup_percentage: markup == null ? null : Number(markup),
        labor_material: laborMaterial,
        areas_subtotal: areaTotals.subtotal_amount,
        paid,
        ...(table === 'invoices' ? {
          paid_amount: money(row, 'paid_amount'),
          source_estimate_created_at: row.source_estimate_created_at ?? null
        } : {})
      };

      if (table === 'estimates' && resolveRate(row.markup_percentage) !== 0) {
        markupReview.estimates.push({
          id: row.id, number: base.number, status: row.status, created_at: row.created_at,
          markup_percentage: resolveRate(row.markup_percentage)
        });
      }
      if (table === 'invoices') {
        // A total matches its areas when it equals the areas' subtotal, with or without GST
        const withGst = totalsFromSubtotal(areaTotals.subtotal_amount, base.current.gst_percentage).total_amount;
        const reasons: string[] = [];
        if (resolveRate(row.source_markup) !== 0) reasons.push(`source estimate markup ${resolveRate(row.source_markup)}%`);
        if (!sameMoney(base.current.total_amount, areaTotals.subtotal_amount) && !sameMoney(base.current.total_amount, withGst)) {
          reasons.push('total does not match areas');
        }
        if (reasons.length > 0) {
          markupReview.invoices.push({
            id: row.id, number: base.number, status: row.status, created_at: row.created_at,
            total_amount: base.current.total_amount,
            source_markup: row.source_markup == null ? null : Number(row.source_markup),
            areas_subtotal: areaTotals.subtotal_amount,
            areas_total_with_gst: withGst,
            reasons
          });
        }
      }

      if (createdSeconds < cutoffSeconds) {
        // Issued below the small-supplier threshold: no GST, total unchanged (to the cent)
        const rawTotal = Number(row.total_amount ?? 0);
        const rounded = Math.abs(rawTotal - base.current.total_amount) > 1e-9;
        const proposed = { subtotal_amount: base.current.total_amount, gst_percentage: 0, gst_amount: 0, total_amount: base.current.total_amount };
        preGst.push({
          ...base,
          group: 'pre-gst',
          proposed,
          rounded_from: rounded ? rawTotal : null,
          gst_included: false,
          areas_mismatch: !sameMoney(laborMaterial, proposed.subtotal_amount),
          changes: differs(base.current, proposed) || rounded
        });
        return;
      }

      if (isConsistent(row) || base.current.total_amount === 0) return;

      const rate = resolveRate(row.gst_percentage, DEFAULT_GST_PERCENTAGE);
      const proposed: Amounts = table === 'invoices'
        ? (paid
          // Paid: kept as billed and treated as GST-included, not re-billed
          ? totalsIncludingGst(base.current.total_amount, rate)
          // Unpaid: the billed total never included GST, so it is the subtotal
          : totalsFromSubtotal(base.current.total_amount, rate))
        // Estimates: areas carry hours/rate/labor_cost and markup is stored, so recompute
        : (({ subtotal_amount, gst_percentage, gst_amount, total_amount }) =>
            ({ subtotal_amount, gst_percentage, gst_amount, total_amount }))(computeTotals({
              areas: docAreas,
              markupPercentage: resolveRate(row.markup_percentage),
              gstPercentage: rate
            }));

      const proposal: Omit<Proposal, 'group'> = {
        ...base,
        proposed,
        rounded_from: null,
        gst_included: paid,
        areas_mismatch: !sameMoney(areaTotals.subtotal_amount, proposed.subtotal_amount),
        changes: differs(base.current, proposed)
      };
      if (isPreCalcFix(row)) {
        preCalcFix.push({ ...proposal, group: 'pre-calc-fix' });
      } else {
        inBetween.push({ ...proposal, group: 'in-between', signature: signature(row) });
      }
    };

    for (const row of estimates) classify('estimates', row);
    for (const row of invoices) classify('invoices', row);

    const selectable = [...inBetween, ...preCalcFix];
    for (const [table, ids] of [['invoices', invoiceIds], ['estimates', estimateIds]] as const) {
      for (const id of ids) {
        const p = selectable.find((p) => p.table === table && p.id === id);
        if (!p) {
          throw new Error(`${table === 'invoices' ? 'Invoice' : 'Estimate'} id ${id} is not in the in-between or pre-calc-fix list (already consistent, pre-GST, or missing).`);
        }
        if (apply && p.paid && !includePaid) {
          throw new Error(`Invoice id ${id} (${p.number ?? 'no number'}) is paid; pass --include-paid to treat its total as GST-included. Nothing was changed.`);
        }
      }
    }

    const report: CorrectionReport = { cutoff, previousRuns, preGst, inBetween, preCalcFix, markupReview, applied: null };
    if (!apply) return report;

    const applied = { zeroedEstimates: [] as number[], zeroedInvoices: [] as number[], invoices: [] as number[], estimates: [] as number[] };
    for (const p of preGst.filter((p) => p.changes)) {
      await db.run(
        `UPDATE ${p.table} SET subtotal_amount = ?, gst_percentage = 0, gst_amount = 0, total_amount = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [p.proposed.subtotal_amount, p.proposed.total_amount, p.id]
      );
      if (p.table === 'invoices' && p.rounded_from !== null && tables.includes('invoice_change_log')) {
        await db.run(`
          INSERT INTO invoice_change_log (invoice_id, change_type, field_name, old_value, new_value, change_description)
          VALUES (?, 'field_update', 'total_amount', ?, ?, ?)
        `, [p.id, String(p.rounded_from), String(p.proposed.total_amount), 'GST correction: pre-GST total rounded to cents']);
      }
      (p.table === 'invoices' ? applied.zeroedInvoices : applied.zeroedEstimates).push(p.id);
    }

    for (const p of selectable.filter((p) => p.changes)) {
      const selected = p.table === 'invoices' ? invoiceIds.has(p.id) : estimateIds.has(p.id);
      if (!selected) continue;

      await db.run(
        `UPDATE ${p.table} SET subtotal_amount = ?, gst_percentage = ?, gst_amount = ?, total_amount = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [p.proposed.subtotal_amount, p.proposed.gst_percentage, p.proposed.gst_amount, p.proposed.total_amount, p.id]
      );

      if (p.table === 'invoices') {
        if (tables.includes('invoice_change_log')) {
          const [field, oldValue, newValue, description] = p.gst_included
            ? ['gst_amount', p.current.gst_amount, p.proposed.gst_amount,
              `GST correction: paid total ${p.proposed.total_amount} treated as including ${p.proposed.gst_percentage}% GST (${p.proposed.gst_amount})`]
            : ['total_amount', p.current.total_amount, p.proposed.total_amount,
              `GST correction: added ${p.proposed.gst_percentage}% GST (${p.proposed.gst_amount}) to total`];
          await db.run(`
            INSERT INTO invoice_change_log (invoice_id, change_type, field_name, old_value, new_value, change_description)
            VALUES (?, 'field_update', ?, ?, ?, ?)
          `, [p.id, field, String(oldValue), String(newValue), description]);
        }
        applied.invoices.push(p.id);
      } else {
        applied.estimates.push(p.id);
      }
    }

    const runName = `gst_correction_${new Date().toISOString()}`;
    await db.run(
      'INSERT INTO schema_migrations (migration_name, status, completed_at, details) VALUES (?, ?, CURRENT_TIMESTAMP, ?)',
      [runName, 'completed', JSON.stringify({ cutoff, includePaid, ...applied })]
    );
    await db.run('COMMIT');
    inTransaction = false;

    report.applied = applied;
    return report;
  } catch (error) {
    if (inTransaction) {
      try {
        await db.run('ROLLBACK');
      } catch {
        // Closing the connection discards the transaction anyway
      }
    }
    if (isBusy(error)) {
      throw new Error(`Timed out after ${busyTimeoutMs / 1000}s waiting for a database lock; nothing was changed.`);
    }
    throw error;
  } finally {
    await db.close();
  }
}

function formatProposal(p: Proposal): string {
  const c = p.current;
  const n = p.proposed;
  const flags = [
    p.paid ? (p.gst_included ? 'PAID: needs --include-paid; total kept, GST taken out of it' : 'PAID') : null,
    p.near_cutoff ? 'NEAR CUTOFF' : null,
    p.areas_mismatch
      ? (p.group === 'pre-gst'
        ? `SUBTOTAL ≠ LABOR + MATERIALS (${p.labor_material})`
        : `AREAS MISMATCH (areas subtotal ${p.areas_subtotal})`)
      : null,
    p.original_created_at ? `created_at edited (original ${p.original_created_at})` : null,
    p.inferred_date ? `no created_at; dated by source estimate (${p.inferred_date})` : null,
    p.rounded_from !== null ? `TOTAL ROUNDED TO CENTS (stored ${p.rounded_from})` : null,
    p.changes ? null : 'no change'
  ].filter(Boolean).join('; ');

  const lines = [
    `  ${p.table === 'invoices' ? 'INV' : 'EST'} id=${p.id} ${p.number ?? '(draft, no number)'}  status=${p.status}  created=${p.created_at}`,
    `    markup=${p.markup_percentage ?? 'n/a'}%  subtotal ${c.subtotal_amount} -> ${n.subtotal_amount}  ` +
      `GST ${c.gst_percentage}% ${c.gst_amount} -> ${n.gst_percentage}% ${n.gst_amount}  total ${p.rounded_from ?? c.total_amount} -> ${n.total_amount}`
  ];
  if (p.table === 'invoices') {
    lines.push(`    paid=${p.paid_amount}  source estimate created=${p.source_estimate_created_at ?? 'n/a'}` +
      (p.signature ? `  signature=${p.signature}` : ''));
  } else if (p.signature) {
    lines.push(`    signature=${p.signature}`);
  }
  if (flags) lines.push(`    flags: ${flags}`);
  return lines.join('\n');
}

function printReport(report: CorrectionReport, sample: number): void {
  console.log(`GST migration completed at (cutoff, UTC): ${report.cutoff}`);
  if (report.previousRuns.length > 0) {
    console.log('Previous correction runs:');
    for (const run of report.previousRuns) console.log(`  ${run.migration_name}  ${run.details}`);
  }

  const zeroing = report.preGst.filter((p) => p.changes);
  const mismatched = report.preGst.filter((p) => p.areas_mismatch);
  console.log(`\n== Pre-GST documents to zero (GST 0%, total unchanged, subtotal = total) ==`);
  console.log(`  estimates: ${zeroing.filter((p) => p.table === 'estimates').length}` +
    `  invoices: ${zeroing.filter((p) => p.table === 'invoices').length}` +
    `  (already zero: ${report.preGst.length - zeroing.length})`);
  for (const p of zeroing.slice(0, sample)) console.log(formatProposal(p));
  if (zeroing.length > sample) console.log(`  ... ${zeroing.length - sample} more (use --sample N)`);

  console.log(`\n== Pre-GST documents whose total is not labor + materials (${mismatched.length}) ==`);
  if (mismatched.length === 0) console.log('  none');
  for (const p of mismatched) console.log(formatProposal(p));

  const listingNote = () => {
    console.log('  Corrected only when passed with --invoice-ids / --estimate-ids. Paid invoices also need --include-paid.');
    console.log('  Sent date and PDF generation are not recorded in the database: an invoice number means it was sent;');
    console.log('  PDFs are generated in the browser and leave no record.');
  };

  console.log(`\n== In-between documents: created after the cutoff, total does not include GST ==`);
  listingNote();
  if (report.inBetween.length === 0) console.log('  none');
  for (const p of report.inBetween) console.log(formatProposal(p));

  console.log(`\n== Pre-calc-fix documents: created after the cutoff, no GST stored ==`);
  listingNote();
  if (report.preCalcFix.length === 0) console.log('  none');
  for (const p of report.preCalcFix) console.log(formatProposal(p));

  console.log(`\n== Estimates with non-zero markup (${report.markupReview.estimates.length}) ==`);
  if (report.markupReview.estimates.length === 0) console.log('  none');
  for (const e of report.markupReview.estimates) {
    console.log(`  EST id=${e.id} ${e.number ?? '(draft, no number)'}  status=${e.status}  created=${e.created_at}  markup=${e.markup_percentage}%`);
  }

  console.log(`\n== Invoices with source-estimate markup, or a total that does not match their areas (${report.markupReview.invoices.length}) ==`);
  console.log('  A total matches when it equals labor + materials + source markup, with or without GST at the invoice rate.');
  if (report.markupReview.invoices.length === 0) console.log('  none');
  for (const i of report.markupReview.invoices) {
    console.log(`  INV id=${i.id} ${i.number ?? '(draft, no number)'}  status=${i.status}  created=${i.created_at}  total=${i.total_amount}` +
      `  areas=${i.areas_subtotal} (with GST ${i.areas_total_with_gst})  source markup=${i.source_markup ?? 'n/a'}%`);
    console.log(`    flags: ${i.reasons.join('; ')}`);
  }

  if (report.applied) {
    console.log('\n== Applied ==');
    console.log(`  zeroed pre-GST estimate ids: ${report.applied.zeroedEstimates.join(', ') || 'none'}`);
    console.log(`  zeroed pre-GST invoice ids: ${report.applied.zeroedInvoices.join(', ') || 'none'}`);
    console.log(`  corrected invoice ids: ${report.applied.invoices.join(', ') || 'none'}`);
    console.log(`  corrected estimate ids: ${report.applied.estimates.join(', ') || 'none'}`);
  } else {
    console.log('\nDry run only: nothing was written.');
  }
}

function parseIds(value: string | undefined): number[] {
  if (!value) return [];
  return value.split(',').map((v) => v.trim()).filter(Boolean).map((v) => {
    const n = Number(v);
    if (!Number.isInteger(n)) throw new Error(`Not an id: ${v}`);
    return n;
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const arg = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };

  const dbPath = arg('--db');
  if (!dbPath) {
    console.error('Usage: gstCorrection --db <path> [--apply] [--invoice-ids 1,2] [--estimate-ids 3] [--include-paid] [--sample 10] [--busy-timeout 30000]');
    process.exit(1);
  }

  const report = await runGstCorrection({
    dbPath,
    apply: args.includes('--apply'),
    invoiceIds: parseIds(arg('--invoice-ids')),
    estimateIds: parseIds(arg('--estimate-ids')),
    includePaid: args.includes('--include-paid'),
    busyTimeoutMs: arg('--busy-timeout') ? Number(arg('--busy-timeout')) : undefined
  });
  printReport(report, Number(arg('--sample') ?? 10));
}

if (require.main === module) {
  main().catch((error) => {
    console.error('GST correction failed:', (error as Error).message);
    process.exit(1);
  });
}
