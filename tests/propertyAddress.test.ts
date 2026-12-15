// Property address on estimates and invoices. In-memory database (set by `npm test`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import app from '../src/simple-app';
import { db } from '../src/models/database';
import { jobAddressLines } from '../src/services/jobAddress';

const AUTH = 'Basic ' + Buffer.from('test:' + process.env.APP_PASSWORD).toString('base64');
let server: Server;
let baseUrl: string;
let clientId: number;

async function call(method: string, path: string, body?: unknown) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: AUTH },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, json: await res.json() };
}
async function ok(method: string, path: string, body?: unknown) {
  const r = await call(method, path, body);
  assert.ok(r.status < 300, `${method} ${path} -> ${r.status} ${JSON.stringify(r.json)}`);
  return r.json.data;
}
const area = { area_name: 'Kitchen', job_type: 'Painting', area_type: 'indoor', labor_cost: 100, material_cost: 20 };
const newEstimate = (extra: Record<string, unknown> = {}) =>
  ok('POST', '/api/estimates', { client_id: clientId, title: 'Job', markup_percentage: 0, project_areas: [area], ...extra });
async function convert(id: number) {
  await ok('PATCH', `/api/estimates/${id}/status`, { status: 'approved' });
  return ok('POST', `/api/estimates/${id}/convert`, {});
}

before(async () => {
  await db.ready;
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  clientId = (await ok('POST', '/api/clients', { name: 'Address Client' })).id;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

test('the migration adds property_address to estimates and invoices once, and records it', async () => {
  for (const table of ['estimates', 'invoices']) {
    const cols = (await db.all(`PRAGMA table_info(${table})`)).map((c: any) => c.name);
    assert.ok(cols.includes('property_address'), `${table}.property_address`);
  }
  const row = await db.get("SELECT status FROM schema_migrations WHERE migration_name = 'add_property_address'");
  assert.equal(row?.status, 'completed');

  // Running it again changes nothing (no second ALTER, record untouched)
  const before = await db.get("SELECT id, completed_at FROM schema_migrations WHERE migration_name = 'add_property_address'");
  await (db as any).addColumnsMigration('add_property_address', [{ table: 'estimates', column: 'property_address', type: 'TEXT' }]);
  const after = await db.get("SELECT id, completed_at FROM schema_migrations WHERE migration_name = 'add_property_address'");
  assert.deepEqual(after, before);
});

test('a new estimate stores the property address (trimmed); blank or missing stores nothing', async () => {
  assert.equal((await newEstimate({ property_address: '  Unit 5, 10 Oak Street  ' })).property_address, 'Unit 5, 10 Oak Street');
  assert.equal((await newEstimate({ property_address: '   ' })).property_address, null);
  assert.equal((await newEstimate()).property_address, null);
  const tooLong = await call('POST', '/api/estimates', { client_id: clientId, title: 'Job', markup_percentage: 0, project_areas: [area], property_address: 'x'.repeat(301) });
  assert.equal(tooLong.status, 400);
});

test('editing an estimate sets, keeps or clears the property address', async () => {
  const est = await newEstimate({ property_address: '1 First Ave' });
  let updated = await ok('PATCH', `/api/estimates/${est.id}`, { title: 'Job' });
  assert.equal(updated.property_address, '1 First Ave', 'not sent: unchanged');
  updated = await ok('PATCH', `/api/estimates/${est.id}`, { title: 'Job', property_address: '2 Second Ave' });
  assert.equal(updated.property_address, '2 Second Ave');
  updated = await ok('PATCH', `/api/estimates/${est.id}`, { title: 'Job', property_address: '' });
  assert.equal(updated.property_address, null);
});

test('conversion carries the property address to the invoice', async () => {
  const est = await newEstimate({ property_address: 'Suite 300, 99 Bay Road' });
  const invoice = await convert(est.id);
  assert.equal(invoice.property_address, 'Suite 300, 99 Bay Road');
  const noAddress = await convert((await newEstimate()).id);
  assert.equal(noAddress.property_address, null);
});

test('a draft invoice property address can be edited, is logged, and is refused once sent', async () => {
  const invoice = await convert((await newEstimate({ property_address: 'Old Address 1' })).id);
  const updated = await ok('PATCH', `/api/invoices/${invoice.id}`, { property_address: 'New Address 2' });
  assert.equal(updated.property_address, 'New Address 2');
  const log = await db.all(
    "SELECT old_value, new_value FROM invoice_change_log WHERE invoice_id = ? AND field_name = 'property_address'",
    [invoice.id]
  );
  assert.deepEqual(log.map((r: any) => [r.old_value, r.new_value]), [['Old Address 1', 'New Address 2']]);

  // Saving the same value again logs nothing
  await ok('PATCH', `/api/invoices/${invoice.id}`, { property_address: 'New Address 2' });
  const logAgain = await db.all("SELECT id FROM invoice_change_log WHERE invoice_id = ? AND field_name = 'property_address'", [invoice.id]);
  assert.equal(logAgain.length, 1);

  await ok('PATCH', `/api/invoices/${invoice.id}/status`, { status: 'sent' });
  const refused = await call('PATCH', `/api/invoices/${invoice.id}`, { property_address: 'Changed After Sending' });
  assert.equal(refused.status, 400);
  const stored = await db.get('SELECT property_address FROM invoices WHERE id = ?', [invoice.id]);
  assert.equal(stored.property_address, 'New Address 2');
});

test('estimate and invoice search find documents by property address', async () => {
  const est = await newEstimate({ property_address: 'Zebrafinch Lane 77' });
  const invoice = await convert(est.id);
  const estimates = await ok('GET', '/api/estimates?search=zebrafinch');
  assert.deepEqual(estimates.data.map((e: any) => e.id), [est.id]);
  const invoices = await ok('GET', '/api/invoices?search=Zebrafinch');
  assert.deepEqual(invoices.data.map((i: any) => i.id), [invoice.id]);
});

test('address suggestions: distinct addresses used on estimates, filtered as you type, most recent first', async () => {
  await newEstimate({ property_address: 'Maple Court 1' });
  await newEstimate({ property_address: 'Maple Court 2' });
  await newEstimate({ property_address: 'Maple Court 1' });
  await db.run("UPDATE estimates SET created_at = '2001-01-01 00:00:00' WHERE property_address = 'Maple Court 2'");
  const maple = await ok('GET', '/api/property-addresses?q=maple');
  assert.deepEqual(maple, ['Maple Court 1', 'Maple Court 2']);
  const none = await ok('GET', '/api/property-addresses?q=nowhere-at-all');
  assert.deepEqual(none, []);
  const limited = await ok('GET', '/api/property-addresses?q=&limit=1');
  assert.equal(limited.length, 1);
});

test('PDF job address: the property address wins; otherwise the client job address, as before', () => {
  const client = { job_address: '123 Job Street', job_city: 'Vancouver', job_state: 'BC', job_zip_code: 'V5K 0A1' };
  assert.deepEqual(jobAddressLines({ ...client, property_address: 'Unit 4, 5 Pine Road' }), ['Unit 4, 5 Pine Road']);
  assert.deepEqual(jobAddressLines({ ...client, property_address: 'Unit 4\n5 Pine Road' }), ['Unit 4', '5 Pine Road']);
  assert.deepEqual(jobAddressLines({ ...client, property_address: '  ' }), ['123 Job Street', 'Vancouver, BC, V5K 0A1']);
  assert.deepEqual(jobAddressLines({ ...client, property_address: null }), ['123 Job Street', 'Vancouver, BC, V5K 0A1']);
  assert.deepEqual(jobAddressLines({}), [], 'no block when there is no address at all');
});
