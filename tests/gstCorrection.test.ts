// Builds a synthetic database shaped like production after the add_gst_support migration.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import sqlite3 from 'sqlite3';
import { runGstCorrection } from '../src/scripts/gstCorrection';

const CUTOFF = '2026-07-11 21:42:47';
let dbPath: string;

function exec(file: string, sql: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(file);
    db.exec(sql, (err) => db.close(() => (err ? reject(err) : resolve())));
  });
}

function query(file: string, sql: string): Promise<any[]> {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY);
    db.all(sql, (err, rows) => db.close(() => (err ? reject(err) : resolve(rows))));
  });
}

beforeEach(async () => {
  dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gst-correction-')), 'test.db');
  await exec(dbPath, `
    CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, migration_name TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL, started_at DATETIME DEFAULT CURRENT_TIMESTAMP, completed_at DATETIME, details TEXT);
    CREATE TABLE estimates (id INTEGER PRIMARY KEY AUTOINCREMENT, estimate_number TEXT, status TEXT,
      total_amount DECIMAL(10,2), labor_cost DECIMAL(10,2), material_cost DECIMAL(10,2), markup_percentage DECIMAL(5,2),
      gst_percentage DECIMAL(5,2) DEFAULT 5.00, gst_amount DECIMAL(10,2) DEFAULT 0, subtotal_amount DECIMAL(10,2) DEFAULT 0,
      created_at DATETIME, updated_at DATETIME);
    CREATE TABLE invoices (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_number TEXT, estimate_id INTEGER, status TEXT,
      total_amount DECIMAL(10,2), paid_amount DECIMAL(10,2) DEFAULT 0,
      gst_percentage DECIMAL(5,2) DEFAULT 5.00, gst_amount DECIMAL(10,2) DEFAULT 0, subtotal_amount DECIMAL(10,2) DEFAULT 0,
      created_at DATETIME, updated_at DATETIME);
    CREATE TABLE project_areas (id INTEGER PRIMARY KEY AUTOINCREMENT, estimate_id INTEGER, invoice_id INTEGER,
      labor_hours DECIMAL, labor_rate DECIMAL, labor_cost DECIMAL(10,2), material_cost DECIMAL(10,2));
    CREATE TABLE payments (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, amount DECIMAL(10,2) NOT NULL,
      payment_date DATE NOT NULL, created_at DATETIME DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE invoice_change_log (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, change_type TEXT NOT NULL,
      field_name TEXT, old_value TEXT, new_value TEXT, change_description TEXT, changed_at DATETIME DEFAULT CURRENT_TIMESTAMP);

    INSERT INTO schema_migrations (migration_name, status, completed_at) VALUES ('add_gst_support', 'completed', '${CUTOFF}');

    -- Pre-GST estimate + invoice, stamped by the migration (subtotal = total, GST not in total)
    INSERT INTO estimates VALUES (1, 'EST-0001', 'converted', 1150, 800, 200, 15, 5, 57.5, 1150, '2025-10-01 10:00:00', NULL);
    INSERT INTO project_areas (estimate_id, labor_cost, material_cost) VALUES (1, 800, 200);
    INSERT INTO invoices VALUES (1, 'INV-1001', 1, 'paid', 1150, 1150, 5, 57.5, 1150, '2025-10-02 10:00:00', NULL);
    INSERT INTO project_areas (invoice_id, labor_cost, material_cost) VALUES (1, 800, 200);

    -- Pre-GST estimate converted after the migration: invoice is post-GST, GST stamped but not in total
    INSERT INTO estimates VALUES (2, 'EST-0002', 'converted', 1150, 800, 200, 15, 5, 57.5, 1150, '2026-06-01 10:00:00', NULL);
    INSERT INTO project_areas (estimate_id, labor_cost, material_cost) VALUES (2, 800, 200);
    INSERT INTO invoices VALUES (2, 'INV-1016', 2, 'paid', 1150, 1150, 5, 57.5, 1150, '2026-07-20 10:00:00', NULL);
    INSERT INTO project_areas (invoice_id, labor_cost, material_cost) VALUES (2, 800, 200);

    -- Post-GST, created before the calculation fix: nothing stored, GST not in total
    INSERT INTO estimates VALUES (3, 'EST-0003', 'draft', 1000, 1000, 0, 0, 5, 0, 0, '2026-07-11 21:50:00', NULL);
    INSERT INTO project_areas (estimate_id, labor_cost, material_cost) VALUES (3, 1000, 0);

    -- Post-GST and correct
    INSERT INTO invoices VALUES (4, 'INV-1017', NULL, 'sent', 1050, 0, 5, 50, 1000, '2026-08-01 10:00:00', NULL);

    -- Post-GST invoice, created before the calculation fix: no GST stored, GST not in total
    INSERT INTO invoices VALUES (6, 'INV-1018', NULL, 'sent', 2000, 0, 5, 0, 0, '2026-07-12 09:00:00', NULL);
    INSERT INTO project_areas (invoice_id, labor_cost, material_cost) VALUES (6, 1500, 500);

    -- Undated invoices (no created_at), placed by their pre-GST source estimate and payments
    INSERT INTO invoices VALUES (7, 'INV-0997', 1, 'paid', 499.997, 500, 5, 0, 499.997, NULL, NULL);
    INSERT INTO payments (invoice_id, amount, payment_date) VALUES (7, 500, '2025-10-05');
    INSERT INTO invoices VALUES (8, 'INV-0998', 1, 'void', 594, 0, 5, 0, 594, NULL, NULL);

    -- Invoice whose created_at was edited from pre-GST to post-GST
    INSERT INTO invoices VALUES (5, 'INV-1002', NULL, 'sent', 500, 0, 5, 25, 500, '2026-08-05 00:00:00', NULL);
    INSERT INTO invoice_change_log (invoice_id, change_type, field_name, old_value, new_value)
      VALUES (5, 'field_update', 'created_at', '2025-11-01 09:00:00', '2026-08-05');
  `);
});

function snapshot(): Promise<any[]> {
  return Promise.all([
    query(dbPath, 'SELECT * FROM estimates ORDER BY id'),
    query(dbPath, 'SELECT * FROM invoices ORDER BY id'),
    query(dbPath, 'SELECT * FROM invoice_change_log ORDER BY id'),
    query(dbPath, 'SELECT * FROM schema_migrations ORDER BY id')
  ]);
}

const ids = (list: { table: string; id: number }[]) => list.map((p) => `${p.table}:${p.id}`).sort();

test('dry run classifies pre-GST, in-between and pre-calc-fix documents without writing', async () => {
  const before = fs.readFileSync(dbPath);
  const report = await runGstCorrection({ dbPath });

  assert.equal(report.cutoff, CUTOFF);
  assert.deepEqual(ids(report.preGst), ['estimates:1', 'estimates:2', 'invoices:1', 'invoices:5', 'invoices:7', 'invoices:8']);
  assert.deepEqual(ids(report.inBetween), ['invoices:2']);
  assert.deepEqual(ids(report.preCalcFix), ['estimates:3', 'invoices:6']);

  const inv1016 = report.inBetween.find((p) => p.table === 'invoices' && p.id === 2)!;
  assert.equal(inv1016.signature, 'migration-stamped');
  assert.equal(inv1016.markup_percentage, 15);
  assert.equal(inv1016.paid, true);
  assert.equal(inv1016.gst_included, true);
  // Paid: total kept and treated as GST-included
  assert.deepEqual(inv1016.proposed, { subtotal_amount: 1095.24, gst_percentage: 5, gst_amount: 54.76, total_amount: 1150 });

  const inv6 = report.preCalcFix.find((p) => p.table === 'invoices' && p.id === 6)!;
  assert.equal(inv6.paid, false);
  assert.deepEqual(inv6.proposed, { subtotal_amount: 2000, gst_percentage: 5, gst_amount: 100, total_amount: 2100 });
  const est3 = report.preCalcFix.find((p) => p.table === 'estimates' && p.id === 3)!;
  assert.deepEqual(est3.proposed, { subtotal_amount: 1000, gst_percentage: 5, gst_amount: 50, total_amount: 1050 });

  // Zeroed pre-GST subtotal (= total) is flagged when it is not labor + materials
  const preInv1 = report.preGst.find((p) => p.table === 'invoices' && p.id === 1)!;
  assert.equal(preInv1.proposed.subtotal_amount, 1150);
  assert.equal(preInv1.labor_material, 1000);
  assert.equal(preInv1.areas_mismatch, true);
  assert.equal(preInv1.paid, true);

  const edited = report.preGst.find((p) => p.table === 'invoices' && p.id === 5)!;
  assert.equal(edited.original_created_at, '2025-11-01 09:00:00');

  // Undated invoices are labelled with the dates used to place them; created_at stays empty
  const undated = report.preGst.find((p) => p.table === 'invoices' && p.id === 7)!;
  assert.equal(undated.created_at, null);
  assert.equal(undated.inferred_date, 'source estimate 2025-10-01 10:00:00, payments 2025-10-05');
  assert.equal(undated.rounded_from, 499.997);
  assert.deepEqual(undated.proposed, { subtotal_amount: 500, gst_percentage: 0, gst_amount: 0, total_amount: 500 });
  assert.equal(report.preGst.find((p) => p.table === 'invoices' && p.id === 8)!.inferred_date,
    'source estimate 2025-10-01 10:00:00, payments none');

  assert.deepEqual(report.markupReview.estimates.map((e) => e.id), [1, 2]);
  const flagged = Object.fromEntries(report.markupReview.invoices.map((i) => [i.id, i.reasons]));
  assert.deepEqual(Object.keys(flagged).map(Number), [1, 2, 4, 5, 7, 8]);
  assert.deepEqual(flagged[1], ['source estimate markup 15%']);
  assert.deepEqual(flagged[4], ['total does not match areas']);

  assert.equal(report.applied, null);
  assert.ok(fs.readFileSync(dbPath).equals(before), 'dry run must not modify the file');
});

test('apply zeroes pre-GST documents without changing totals and corrects only selected pre-calc-fix ids', async () => {
  const report = await runGstCorrection({ dbPath, apply: true, invoiceIds: [6], estimateIds: [3] });
  assert.deepEqual(report.applied, { zeroedEstimates: [1, 2], zeroedInvoices: [1, 5, 7, 8], invoices: [6], estimates: [3] });

  const [pre] = await query(dbPath, 'SELECT * FROM invoices WHERE id = 1');
  assert.equal(pre.gst_percentage, 0);
  assert.equal(pre.gst_amount, 0);
  assert.equal(pre.subtotal_amount, 1150);
  assert.equal(pre.total_amount, 1150);

  const [inv6] = await query(dbPath, 'SELECT * FROM invoices WHERE id = 6');
  assert.equal(inv6.subtotal_amount, 2000);
  assert.equal(inv6.gst_amount, 100);
  assert.equal(inv6.total_amount, 2100);
  assert.equal(inv6.status, 'sent');

  const [est3] = await query(dbPath, 'SELECT * FROM estimates WHERE id = 3');
  assert.equal(est3.subtotal_amount, 1000);
  assert.equal(est3.gst_amount, 50);
  assert.equal(est3.total_amount, 1050);

  const log = await query(dbPath, "SELECT * FROM invoice_change_log WHERE invoice_id = 6 AND field_name = 'total_amount'");
  assert.equal(log.length, 1);

  const [inv2] = await query(dbPath, 'SELECT * FROM invoices WHERE id = 2');
  assert.equal(inv2.total_amount, 1150, 'unselected in-between rows are left alone');
  assert.equal(inv2.gst_amount, 57.5);

  // A sub-cent pre-GST total is rounded so total, subtotal and payment match, and logged
  const [rounded] = await query(dbPath, 'SELECT * FROM invoices WHERE id = 7');
  assert.equal(rounded.total_amount, 500);
  assert.equal(rounded.subtotal_amount, 500);
  assert.equal(rounded.gst_percentage, 0);
  assert.equal(rounded.created_at, null, 'created_at is never edited');
  const roundLog = await query(dbPath, 'SELECT * FROM invoice_change_log WHERE invoice_id = 7');
  assert.equal(roundLog.length, 1);
  assert.equal(roundLog[0].old_value, '499.997');
  assert.equal(roundLog[0].new_value, '500');

  const [undatedVoid] = await query(dbPath, 'SELECT * FROM invoices WHERE id = 8');
  assert.equal(undatedVoid.total_amount, 594);
  assert.equal(undatedVoid.gst_percentage, 0);
  assert.equal((await query(dbPath, 'SELECT * FROM invoice_change_log WHERE invoice_id = 8')).length, 0);

  const runs = await query(dbPath, "SELECT * FROM schema_migrations WHERE migration_name LIKE 'gst_correction_%'");
  assert.equal(runs.length, 1);
});

test('an undated invoice stops the run unless its source estimate and payments all predate the cutoff', async () => {
  const cases: [string, RegExp][] = [
    // Payment after the cutoff disagrees with the pre-GST source estimate
    [`INSERT INTO invoices VALUES (20, 'INV-0020', 1, 'paid', 100, 100, 5, 0, 100, NULL, NULL);
      INSERT INTO payments (invoice_id, amount, payment_date) VALUES (20, 100, '2026-08-01');`, /do not all fall before the cutoff/],
    // A payment on the cutoff day itself does not count as before it
    [`INSERT INTO invoices VALUES (20, 'INV-0020', 1, 'paid', 100, 100, 5, 0, 100, NULL, NULL);
      INSERT INTO payments (invoice_id, amount, payment_date) VALUES (20, 100, '2026-07-11');`, /do not all fall before the cutoff/],
    // Source estimate after the cutoff
    [`INSERT INTO invoices VALUES (20, 'INV-0020', 3, 'sent', 100, 0, 5, 0, 100, NULL, NULL);`, /do not all fall before the cutoff/],
    // No source estimate, even with a pre-GST payment
    [`INSERT INTO invoices VALUES (20, 'INV-0020', NULL, 'paid', 100, 100, 5, 0, 100, NULL, NULL);
      INSERT INTO payments (invoice_id, amount, payment_date) VALUES (20, 100, '2025-10-05');`, /no source estimate date/]
  ];
  for (const [sql, message] of cases) {
    await exec(dbPath, sql);
    const before = await snapshot();
    await assert.rejects(runGstCorrection({ dbPath }), message);
    await assert.rejects(runGstCorrection({ dbPath, apply: true }), message);
    assert.deepEqual(await snapshot(), before);
    await exec(dbPath, 'DELETE FROM payments WHERE invoice_id = 20; DELETE FROM invoices WHERE id = 20;');
  }
});

test('apply refuses a paid invoice without --include-paid and changes nothing', async () => {
  const before = await snapshot();
  await assert.rejects(runGstCorrection({ dbPath, apply: true, invoiceIds: [2, 6] }), /is paid; pass --include-paid/);
  assert.deepEqual(await snapshot(), before);
});

test('with --include-paid a paid invoice keeps its total and status, with GST split out of it', async () => {
  const report = await runGstCorrection({ dbPath, apply: true, invoiceIds: [2], includePaid: true });
  assert.deepEqual(report.applied?.invoices, [2]);

  const [inv] = await query(dbPath, 'SELECT * FROM invoices WHERE id = 2');
  assert.equal(inv.total_amount, 1150);
  assert.equal(inv.subtotal_amount, 1095.24);
  assert.equal(inv.gst_amount, 54.76);
  assert.equal(inv.status, 'paid');

  const log = await query(dbPath, 'SELECT * FROM invoice_change_log WHERE invoice_id = 2');
  assert.equal(log.length, 1);
  assert.equal(log[0].field_name, 'gst_amount');
});

test('re-running is a no-op and refuses ids that are already corrected', async () => {
  await runGstCorrection({ dbPath, apply: true, invoiceIds: [2, 6], estimateIds: [3], includePaid: true });
  const before = await query(dbPath, 'SELECT id, subtotal_amount, gst_percentage, gst_amount, total_amount FROM invoices ORDER BY id');

  await assert.rejects(runGstCorrection({ dbPath, apply: true, invoiceIds: [6] }), /not in the in-between or pre-calc-fix list/);

  const second = await runGstCorrection({ dbPath, apply: true });
  assert.deepEqual(second.applied, { zeroedEstimates: [], zeroedInvoices: [], invoices: [], estimates: [] });
  assert.deepEqual(ids([...second.inBetween, ...second.preCalcFix]), []);
  assert.deepEqual(
    await query(dbPath, 'SELECT id, subtotal_amount, gst_percentage, gst_amount, total_amount FROM invoices ORDER BY id'),
    before
  );
});

test('apply times out on a held lock and exits without making changes', async () => {
  const before = await snapshot();
  const holder = new sqlite3.Database(dbPath);
  await new Promise<void>((resolve, reject) => holder.exec('BEGIN IMMEDIATE', (err) => (err ? reject(err) : resolve())));
  try {
    const started = Date.now();
    await assert.rejects(
      runGstCorrection({ dbPath, apply: true, invoiceIds: [6], busyTimeoutMs: 300 }),
      /Timed out after 0\.3s waiting for a database lock; nothing was changed/
    );
    assert.ok(Date.now() - started >= 250, 'waits for the lock before giving up');
  } finally {
    await new Promise<void>((resolve) => holder.exec('ROLLBACK', () => holder.close(() => resolve())));
  }
  assert.deepEqual(await snapshot(), before);
});
