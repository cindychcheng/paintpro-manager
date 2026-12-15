// Runs against an in-memory database (DATABASE_PATH=:memory:, set by `npm test`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import app from '../src/simple-app';
import { db } from '../src/models/database';

// The test-only shared password, set by `npm test` (never the real one)
const AUTH = 'Basic ' + Buffer.from('test:' + process.env.APP_PASSWORD).toString('base64');

let server: Server;
let baseUrl: string;
let clientId: number;

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const json = await res.json();
  assert.ok(res.ok, `${method} ${path} failed: ${res.status} ${JSON.stringify(json)}`);
  return json.data;
}

const area = (labor_cost: number, material_cost: number) => ({
  area_name: 'Living room',
  job_type: 'Painting',
  area_type: 'indoor',
  labor_cost,
  material_cost
});

async function createEstimate(extra: Record<string, unknown> = {}) {
  return api('POST', '/api/estimates', {
    client_id: clientId,
    title: 'Repaint',
    markup_percentage: 10,
    project_areas: [area(800, 200)],
    ...extra
  });
}

async function convert(estimateId: number) {
  await api('PATCH', `/api/estimates/${estimateId}/status`, { status: 'approved' });
  return api('POST', `/api/estimates/${estimateId}/convert`, {});
}

before(async () => {
  assert.equal(process.env.DATABASE_PATH, ':memory:', 'run tests with `npm test`');
  await db.ready;
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  clientId = (await api('POST', '/api/clients', { name: 'Test Client' })).id;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

test('new estimate includes markup and 5% GST in its total', async () => {
  const estimate = await createEstimate();
  assert.equal(estimate.subtotal_amount, 1100);
  assert.equal(estimate.gst_percentage, 5);
  assert.equal(estimate.gst_amount, 55);
  assert.equal(estimate.total_amount, 1155);
});

test('editing estimate areas recomputes markup and GST', async () => {
  const estimate = await createEstimate();
  const updated = await api('PATCH', `/api/estimates/${estimate.id}`, {
    title: 'Repaint',
    project_areas: [area(1000, 0), area(500, 500)]
  });
  // 2000 + 10% markup = 2200, + 5% GST = 110
  assert.equal(updated.subtotal_amount, 2200);
  assert.equal(updated.gst_amount, 110);
  assert.equal(updated.total_amount, 2310);
});

test('estimate creation rejects a request with no markup', async () => {
  const res = await fetch(`${baseUrl}/api/estimates`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify({ client_id: clientId, title: 'Repaint', project_areas: [area(800, 200)] })
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).error, /markup_percentage/);

  const zero = await createEstimate({ markup_percentage: 0 });
  assert.equal(zero.markup_percentage, 0);
  assert.equal(zero.total_amount, 1050);
});

test('conversion uses the estimate markup; invoice edits carry no markup but keep GST', async () => {
  const estimate = await createEstimate();
  const invoice = await convert(estimate.id);
  assert.equal(invoice.markup_percentage, undefined, 'invoices do not store markup');
  assert.equal(invoice.total_amount, 1155);

  const updated = await api('PATCH', `/api/invoices/${invoice.id}`, {
    project_areas: [area(1500, 500)]
  });
  // 2000, no markup, + 5% GST = 100
  assert.equal(updated.subtotal_amount, 2000);
  assert.equal(updated.gst_amount, 100);
  assert.equal(updated.total_amount, 2100);
});

test('converting a 0% estimate produces a 0% invoice', async () => {
  const estimate = await createEstimate({ gst_percentage: 0 });
  assert.equal(estimate.gst_percentage, 0);
  assert.equal(estimate.total_amount, 1100);

  const invoice = await convert(estimate.id);
  assert.equal(invoice.gst_percentage, 0);
  assert.equal(invoice.subtotal_amount, 1100);
  assert.equal(invoice.gst_amount, 0);
  assert.equal(invoice.total_amount, 1100);
});

test('converting a pre-GST estimate (zeroed by the correction) produces a 5% invoice', async () => {
  const estimate = await createEstimate({ gst_percentage: 0 });
  // Place the estimate before the add_gst_support migration completed
  // ... and, like a real older estimate, with no Charge GST choice saved
  await db.run("UPDATE estimates SET created_at = '2000-01-01 00:00:00', charge_gst = NULL WHERE id = ?", [estimate.id]);

  const invoice = await convert(estimate.id);
  assert.equal(invoice.gst_percentage, 5);
  assert.equal(invoice.subtotal_amount, 1100);
  assert.equal(invoice.gst_amount, 55);
  assert.equal(invoice.total_amount, 1155);
});

test('a 0% estimate totals to subtotal + markup only, including after edits', async () => {
  const estimate = await createEstimate({ gst_percentage: 0 });
  const updated = await api('PATCH', `/api/estimates/${estimate.id}`, {
    title: 'Repaint',
    project_areas: [area(1000, 1000)]
  });
  assert.equal(updated.gst_percentage, 0);
  assert.equal(updated.gst_amount, 0);
  assert.equal(updated.total_amount, 2200);
});

test('a 0% draft invoice totals to its areas only after edits', async () => {
  const estimate = await createEstimate();
  const invoice = await convert(estimate.id);
  await db.run('UPDATE invoices SET gst_percentage = 0 WHERE id = ?', [invoice.id]);

  const updated = await api('PATCH', `/api/invoices/${invoice.id}`, {
    project_areas: [area(1000, 1000)]
  });
  assert.equal(updated.gst_percentage, 0);
  assert.equal(updated.gst_amount, 0);
  assert.equal(updated.total_amount, 2000);
});

test('a revision recomputes GST and keeps direct labor costs on unchanged areas', async () => {
  const estimate = await createEstimate();
  // An edit stores default hours/rate (0 × 45) alongside the direct labor_cost
  const edited = await api('PATCH', `/api/estimates/${estimate.id}`, {
    title: 'Repaint',
    project_areas: [area(800, 200)]
  });
  await api('PATCH', `/api/estimates/${estimate.id}/status`, { status: 'sent' });

  await api('POST', `/api/estimates/${estimate.id}/revisions`, {
    change_summary: 'Raise markup',
    changes: { markup_percentage: 20, total_amount: 1, project_areas: edited.project_areas }
  });

  const [stored] = await db.all('SELECT labor_cost FROM project_areas WHERE estimate_id = ?', [estimate.id]);
  assert.equal(stored.labor_cost, 800);

  const revised = await db.get('SELECT * FROM estimates WHERE id = ?', [estimate.id]);
  // 1000 + 20% markup = 1200, + 5% GST = 60; client-supplied total is ignored
  assert.equal(revised.subtotal_amount, 1200);
  assert.equal(revised.gst_amount, 60);
  assert.equal(revised.total_amount, 1260);
});

async function rawPatch(path: string, body: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: JSON.stringify(body)
  });
  return { status: res.status, json: await res.json() };
}

test('a draft invoice GST rate can be changed from 5% to 0%, with totals recomputed', async () => {
  const invoice = await convert((await createEstimate()).id);
  assert.equal(invoice.status, 'draft');
  assert.equal(invoice.gst_percentage, 5);
  assert.equal(invoice.total_amount, 1155);

  const updated = await api('PATCH', `/api/invoices/${invoice.id}`, { gst_percentage: 0 });
  assert.equal(updated.gst_percentage, 0);
  assert.equal(updated.subtotal_amount, 1100);
  assert.equal(updated.gst_amount, 0);
  assert.equal(updated.total_amount, 1100);
});

test('changing the GST rate is refused on a non-draft invoice', async () => {
  const invoice = await convert((await createEstimate()).id);
  await api('PATCH', `/api/invoices/${invoice.id}/status`, { status: 'sent' });

  const res = await rawPatch(`/api/invoices/${invoice.id}`, { gst_percentage: 0 });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /draft/);

  const stored = await db.get('SELECT status, gst_percentage, total_amount FROM invoices WHERE id = ?', [invoice.id]);
  assert.equal(stored.status, 'sent');
  assert.equal(stored.gst_percentage, 5);
  assert.equal(stored.total_amount, 1155);
});

test('a GST rate change is recorded in the invoice change log with the old and new rate', async () => {
  const invoice = await convert((await createEstimate()).id);
  await api('PATCH', `/api/invoices/${invoice.id}`, { gst_percentage: 0 });

  const entries = await db.all(
    "SELECT old_value, new_value FROM invoice_change_log WHERE invoice_id = ? AND field_name = 'gst_percentage'",
    [invoice.id]
  );
  assert.deepEqual(entries.map((e: any) => [e.old_value, e.new_value]), [['5', '0']]);
});

test('a GST rate change that would put the total below the amount paid is refused and changes nothing', async () => {
  const invoice = await convert((await createEstimate()).id);
  await db.run('UPDATE invoices SET paid_amount = 1150 WHERE id = ?', [invoice.id]);

  // 0% would make the total 1100, below the 1150 paid
  const res = await rawPatch(`/api/invoices/${invoice.id}`, { gst_percentage: 0, title: 'Renamed' });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /already paid/);

  const stored = await db.get('SELECT title, gst_percentage, total_amount FROM invoices WHERE id = ?', [invoice.id]);
  assert.equal(stored.title, 'Repaint');
  assert.equal(stored.gst_percentage, 5);
  assert.equal(stored.total_amount, 1155);
  const logged = await db.get('SELECT COUNT(*) AS n FROM invoice_change_log WHERE invoice_id = ?', [invoice.id]);
  assert.equal(logged.n, 0);
});

test('a GST-only change sent the way the edit screen sends it keeps the subtotal (markup included)', async () => {
  const converted = await convert((await createEstimate()).id);
  const invoice = await api('GET', `/api/invoices/${converted.id}`);
  assert.equal(invoice.subtotal_amount, 1100);

  // The edit screen sends the form fields; areas are left out when they were not edited
  const updated = await api('PATCH', `/api/invoices/${invoice.id}`, {
    title: invoice.title,
    description: invoice.description || '',
    due_date: invoice.due_date || '',
    payment_terms: invoice.payment_terms,
    terms_and_notes: invoice.terms_and_notes || '',
    gst_percentage: 0
  });
  assert.equal(updated.subtotal_amount, 1100);
  assert.equal(updated.gst_amount, 0);
  assert.equal(updated.total_amount, 1100);

  // Sending the unchanged areas as well changes nothing (no recompute, so the markup is kept)
  const unchangedAreas = await api('PATCH', `/api/invoices/${invoice.id}`, { project_areas: invoice.project_areas });
  assert.equal(unchangedAreas.subtotal_amount, 1100);
  assert.equal(unchangedAreas.total_amount, 1100);
});
