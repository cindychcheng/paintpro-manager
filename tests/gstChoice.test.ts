// Charge GST yes/no. In-memory database (set by `npm test`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import app from '../src/simple-app';
import { db } from '../src/models/database';
import { gstOnConversion, isBeforeGstStart } from '../src/services/gstChoice';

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
const item = { area_name: 'Kitchen', job_type: 'Repair', labor_cost: 100, material_cost: 0 };
const newEstimate = (extra: Record<string, unknown> = {}) =>
  ok('POST', '/api/estimates', { client_id: clientId, title: 'GST', markup_percentage: 0, project_areas: [item], ...extra });
const row = (id: number) => db.get('SELECT * FROM estimates WHERE id = ?', [id]);
async function convert(id: number) {
  await ok('PATCH', `/api/estimates/${id}/status`, { status: 'approved' });
  return ok('POST', `/api/estimates/${id}/convert`, {});
}
// What the edit screen sends on Save when the Charge GST toggle was not touched (no charge_gst)
async function saveUntouched(id: number) {
  const e = await ok('GET', `/api/estimates/${id}`);
  return ok('PATCH', `/api/estimates/${id}`, {
    title: e.title, description: e.description || '', valid_until: e.valid_until || '', markup_percentage: e.markup_percentage,
    terms_and_notes: e.terms_and_notes || '', property_address: e.property_address || '', project_areas: e.project_areas
  });
}
async function setCompanyDefault(value: boolean) {
  const s = await ok('GET', '/api/company-settings');
  const body = { ...s, company_name: s.company_name || 'Co', company_address: s.company_address || 'A', company_phone: s.company_phone || 'P', company_email: s.company_email || 'e@x', default_charge_gst: value };
  await ok(s.id ? 'PUT' : 'POST', '/api/company-settings', body);
  if (!s.id) await ok('PUT', '/api/company-settings', body); // POST does not take the default; PUT does
}

before(async () => {
  await db.ready;
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  clientId = (await ok('POST', '/api/clients', { name: 'GST Client' })).id;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

test('migration: estimates.charge_gst with no default; company default_charge_gst defaulting to Yes', async () => {
  const est = (await db.all('PRAGMA table_info(estimates)')).find((c: any) => c.name === 'charge_gst');
  const set = (await db.all('PRAGMA table_info(company_settings)')).find((c: any) => c.name === 'default_charge_gst');
  assert.ok(est);
  assert.equal(est.dflt_value, null);
  assert.equal(set.dflt_value, '1');
  assert.equal((await db.get("SELECT status FROM schema_migrations WHERE migration_name = 'add_gst_choice'"))?.status, 'completed');
});

test('case 1: a new estimate always stores an explicit Yes or No, even with the toggle untouched', async () => {
  // Untouched toggle: the form sends what it showed (the company default, Yes here)
  const yes = await newEstimate({ charge_gst: true });
  assert.equal((await row(yes.id)).charge_gst, 1);
  assert.equal(yes.gst_percentage, 5);
  assert.equal(yes.total_amount, 105);
  const no = await newEstimate({ charge_gst: false });
  assert.equal((await row(no.id)).charge_gst, 0);
  assert.equal(no.gst_percentage, 0);
  assert.equal(no.total_amount, 100);

  // Nothing sent at all (an older client): the company default is stored explicitly
  await setCompanyDefault(false);
  const viaDefaultNo = await newEstimate();
  assert.equal((await row(viaDefaultNo.id)).charge_gst, 0);
  await setCompanyDefault(true);
  const viaDefaultYes = await newEstimate();
  assert.equal((await row(viaDefaultYes.id)).charge_gst, 1);

  // An older client sending only a rate: Yes for a rate above 0
  assert.equal((await row((await newEstimate({ gst_percentage: 0 })).id)).charge_gst, 0);
  assert.equal((await row((await newEstimate({ gst_percentage: 5 })).id)).charge_gst, 1);
  assert.equal((await call('POST', '/api/estimates', { client_id: clientId, title: 'x', markup_percentage: 0, project_areas: [item], charge_gst: 'maybe' })).status, 400);
});

test('case 2: an existing estimate saved without touching the toggle keeps an empty choice and its amounts', async () => {
  const est = await newEstimate({ charge_gst: true });
  await db.run("UPDATE estimates SET charge_gst = NULL, created_at = '2000-01-01 00:00:00', gst_percentage = 0, gst_amount = 0, total_amount = 100 WHERE id = ?", [est.id]);
  const before = await row(est.id);
  await new Promise((r) => setTimeout(r, 1100));
  await saveUntouched(est.id);
  assert.deepEqual(await row(est.id), before, 'row identical: choice still empty, totals and updated_at unchanged');
});

test('touching the toggle on an existing estimate stores the choice, its rate and recomputed totals', async () => {
  const est = await newEstimate({ charge_gst: false });
  await db.run('UPDATE estimates SET charge_gst = NULL WHERE id = ?', [est.id]);
  const e = await ok('GET', `/api/estimates/${est.id}`);
  const updated = await ok('PATCH', `/api/estimates/${est.id}`, { title: e.title, charge_gst: true });
  assert.equal((await row(est.id)).charge_gst, 1);
  assert.equal(updated.gst_percentage, 5);
  assert.equal(updated.gst_amount, 5);
  assert.equal(updated.total_amount, 105);
  const again = await ok('PATCH', `/api/estimates/${est.id}`, { title: e.title, charge_gst: false });
  assert.equal(again.total_amount, 100);
  assert.equal((await row(est.id)).charge_gst, 0);
});

test('conversion: an explicit choice is always honoured; with none, the earlier rules apply', async () => {
  // Explicit No on an estimate from before GST: 0% (was 5% under the old rule)
  const preNo = await newEstimate({ charge_gst: false });
  await db.run("UPDATE estimates SET created_at = '2000-01-01 00:00:00' WHERE id = ?", [preNo.id]);
  assert.equal((await convert(preNo.id)).gst_percentage, 0);

  // Explicit Yes: 5%
  assert.equal((await convert((await newEstimate({ charge_gst: true })).id)).gst_percentage, 5);

  // No choice, before GST: the default 5%
  const preNull = await newEstimate({ charge_gst: false });
  await db.run("UPDATE estimates SET created_at = '2000-01-01 00:00:00', charge_gst = NULL WHERE id = ?", [preNull.id]);
  const preNullInvoice = await convert(preNull.id);
  assert.equal(preNullInvoice.gst_percentage, 5);

  // No choice, after GST: the estimate's own rate (0% stays 0%, 5% stays 5%)
  const postZero = await newEstimate({ charge_gst: false });
  await db.run('UPDATE estimates SET charge_gst = NULL WHERE id = ?', [postZero.id]);
  assert.equal((await convert(postZero.id)).gst_percentage, 0);
  const postFive = await newEstimate({ charge_gst: true });
  await db.run('UPDATE estimates SET charge_gst = NULL WHERE id = ?', [postFive.id]);
  assert.equal((await convert(postFive.id)).gst_percentage, 5);
});

test('the screens get the same answer as conversion: gst_on_conversion on the detail and in the list', async () => {
  const est = await newEstimate({ charge_gst: false });
  await db.run("UPDATE estimates SET created_at = '2000-01-01 00:00:00', charge_gst = NULL WHERE id = ?", [est.id]);
  const detail = await ok('GET', `/api/estimates/${est.id}`);
  assert.deepEqual(detail.gst_on_conversion, { charge: true, rate: 5, reason: 'before_gst' });
  const list = await ok('GET', '/api/estimates?limit=1000');
  assert.deepEqual(list.data.find((e: any) => e.id === est.id).gst_on_conversion, detail.gst_on_conversion);
  const invoice = await convert(est.id);
  assert.equal(invoice.gst_percentage, detail.gst_on_conversion.rate);
});

test('changing the company default never alters an existing estimate or invoice', async () => {
  const est = await newEstimate({ charge_gst: true });
  const invoice = await convert((await newEstimate({ charge_gst: true })).id);
  const before = { est: await row(est.id), inv: await db.get('SELECT * FROM invoices WHERE id = ?', [invoice.id]) };
  await setCompanyDefault(false);
  await setCompanyDefault(true);
  assert.deepEqual(await row(est.id), before.est);
  assert.deepEqual(await db.get('SELECT * FROM invoices WHERE id = ?', [invoice.id]), before.inv);
});

test('saving company settings without the default keeps it; a bad value is refused', async () => {
  await setCompanyDefault(false);
  const s = await ok('GET', '/api/company-settings');
  const { default_charge_gst, ...withoutDefault } = s;
  await ok('PUT', '/api/company-settings', withoutDefault);
  assert.equal((await ok('GET', '/api/company-settings')).default_charge_gst, 0);
  assert.equal((await call('PUT', '/api/company-settings', { ...s, default_charge_gst: 'sometimes' })).status, 400);
  await setCompanyDefault(true);
});

test('isBeforeGstStart agrees with SQLite on timestamp formats', async () => {
  for (const value of ['2026-07-11 21:35:16', '2026-07-11 21:35:17', '2026-07-11 21:35:18', '2025-07-29 06:18:39', '2026-12-14 22:43:34', '2026-07-11', '2026-07-11T21:35:16Z']) {
    const sql = (await db.get("SELECT julianday(?) < julianday('2026-07-11 21:35:17') AS pre", [value])).pre === 1;
    assert.equal(isBeforeGstStart(value), sql, value);
  }
  assert.equal(isBeforeGstStart(null), false);
  assert.equal(isBeforeGstStart('not a date'), false);
  assert.deepEqual(gstOnConversion({ charge_gst: 0, created_at: '2000-01-01 00:00:00' }), { charge: false, rate: 0, reason: 'chosen' });
});
