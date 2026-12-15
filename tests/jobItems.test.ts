// Job items and job types. In-memory database (set by `npm test`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import app from '../src/simple-app';
import { db } from '../src/models/database';
import { PAINTING_FIELDS } from '../src/services/itemChanges';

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

// What an older or careless client might send along with a non-painting item
const paintingJunk = {
  area_type: 'indoor', surface_type: 'drywall', square_footage: 120, ceiling_height: 8, prep_requirements: 'sand',
  paint_type: 'Latex', paint_brand: 'Benjamin Moore', paint_color: 'White', finish_type: 'Eggshell', number_of_coats: 2
};
const cleaning = { area_name: 'Kitchen deep clean', job_type: 'Cleaning', labor_cost: 180, material_cost: 25, notes: 'Oven included', ...paintingJunk };
const repair = { area_name: 'Fix cabinet hinge', job_type: 'Repair', labor_cost: 60, material_cost: 15 };

function assertNoPainting(items: any[], where: string) {
  for (const item of items) {
    assert.notEqual(item.job_type, 'Painting', `${where}: ${item.area_name} type`);
    for (const field of PAINTING_FIELDS) {
      assert.equal(item[field], null, `${where}: ${item.area_name}.${field} must be blank`);
    }
  }
}
const estimateItems = (id: number) => db.all('SELECT * FROM project_areas WHERE estimate_id = ? ORDER BY id', [id]);
const invoiceItems = (id: number) => db.all('SELECT * FROM project_areas WHERE invoice_id = ? ORDER BY id', [id]);

before(async () => {
  await db.ready;
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  clientId = (await ok('POST', '/api/clients', { name: 'Jobs Client' })).id;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

test('migration: job_type on items (no default: existing rows stay untyped) and job_types in settings, once', async () => {
  const itemCols = (await db.all('PRAGMA table_info(project_areas)')).map((c: any) => c.name);
  const settingsCols = (await db.all('PRAGMA table_info(company_settings)')).map((c: any) => c.name);
  assert.ok(itemCols.includes('job_type'));
  assert.ok(settingsCols.includes('job_types'));
  assert.equal((await db.get("SELECT status FROM schema_migrations WHERE migration_name = 'add_job_types'"))?.status, 'completed');
  // A row written the old way (no job_type) stays untyped: the column has no default
  const r = await db.run("INSERT INTO project_areas (area_name, area_type, labor_cost) VALUES ('Old item', 'indoor', 10)");
  assert.equal((await db.get('SELECT job_type FROM project_areas WHERE id = ?', [r.id])).job_type, null);
  const col = (await db.all('PRAGMA table_info(project_areas)')).find((c: any) => c.name === 'job_type');
  assert.equal(col.dflt_value, null, 'no column default');
  await db.run('DELETE FROM project_areas WHERE id = ?', [r.id]);
});

test('job types: default list; adding one makes it available later; case-insensitive duplicates; limits', async () => {
  assert.deepEqual(await ok('GET', '/api/job-types'), ['Painting', 'Cleaning', 'Repair', 'Other']);
  const added = await call('POST', '/api/job-types', { name: '  Landscaping  ' });
  assert.equal(added.status, 201);
  assert.equal(added.json.name, 'Landscaping');
  assert.deepEqual(await ok('GET', '/api/job-types'), ['Painting', 'Cleaning', 'Repair', 'Other', 'Landscaping']);
  const dup = await call('POST', '/api/job-types', { name: 'landscaping' });
  assert.equal(dup.json.added, false);
  assert.equal(dup.json.name, 'Landscaping');
  assert.equal((await ok('GET', '/api/job-types')).length, 5);
  assert.equal((await call('POST', '/api/job-types', { name: '' })).status, 400);
  assert.equal((await call('POST', '/api/job-types', { name: 'x'.repeat(41) })).status, 400);

  // Saving company settings keeps the list
  const settings = await ok('GET', '/api/company-settings');
  await ok('PUT', '/api/company-settings', { ...settings, company_name: 'Test Co', company_address: 'A', company_phone: 'P', company_email: 'e@x' });
  assert.ok((await ok('GET', '/api/job-types')).includes('Landscaping'));
});

test('a Cleaning + Repair estimate: saved, edited, revised, new version, converted, invoice edited — never any painting values', async () => {
  // Saved (create), with painting values sent alongside the cleaning item
  const est = await ok('POST', '/api/estimates', { client_id: clientId, title: 'Turnover', markup_percentage: 0, project_areas: [cleaning, repair] });
  let items = await estimateItems(est.id);
  assert.deepEqual(items.map((i: any) => i.job_type), ['Cleaning', 'Repair']);
  assertNoPainting(items, 'created');
  assert.equal(est.subtotal_amount, 280);

  // Edited (painting values sent again, plus a real change)
  const e1 = await ok('GET', `/api/estimates/${est.id}`);
  const edited = e1.project_areas.map((a: any, i: number) => ({ ...a, ...paintingJunk, material_cost: i === 1 ? 20 : a.material_cost }));
  const afterEdit = await ok('PATCH', `/api/estimates/${est.id}`, { title: e1.title, project_areas: edited });
  items = await estimateItems(est.id);
  assertNoPainting(items, 'edited');
  assert.equal(afterEdit.subtotal_amount, 285);

  // Revised (in-place revision of costs)
  await ok('PATCH', `/api/estimates/${est.id}/status`, { status: 'sent' });
  await ok('POST', `/api/estimates/${est.id}/revisions`, { changes: { project_areas: [{ material_cost: 30 }, { material_cost: 20 }] } });
  items = await estimateItems(est.id);
  assertNoPainting(items, 'revised');

  // New version (as the "create revision" screen sends it)
  const e2 = await ok('GET', `/api/estimates/${est.id}`);
  const version = await ok('POST', '/api/estimates', {
    client_id: clientId, title: `${e2.title} (Revision 2)`, markup_percentage: 0, parent_estimate_id: est.id, revision_number: 2,
    project_areas: e2.project_areas.map((a: any) => ({ ...a, id: undefined }))
  });
  assertNoPainting(await estimateItems(version.id), 'new version');

  // Converted
  await ok('PATCH', `/api/estimates/${est.id}/status`, { status: 'approved' });
  const invoice = await ok('POST', `/api/estimates/${est.id}/convert`, {});
  let invItems = await invoiceItems(invoice.id);
  assert.deepEqual(invItems.map((i: any) => i.job_type), ['Cleaning', 'Repair']);
  assertNoPainting(invItems, 'converted');

  // Draft invoice edited: painting values sent with an edit, and a new Repair item added
  const inv = await ok('GET', `/api/invoices/${invoice.id}`);
  const invEdit = [...inv.project_areas.map((a: any) => ({ ...a, ...paintingJunk })), { area_name: 'Patch wall', job_type: 'Repair', labor_cost: 40, ...paintingJunk }];
  await ok('PATCH', `/api/invoices/${invoice.id}`, { project_areas: invEdit });
  invItems = await invoiceItems(invoice.id);
  assert.equal(invItems.length, 3);
  assertNoPainting(invItems, 'invoice edited');
});

test('every new item needs an explicit job type (create, estimate edit, draft invoice edit)', async () => {
  const noType = await call('POST', '/api/estimates', { client_id: clientId, title: 'No type', markup_percentage: 0, project_areas: [{ area_name: 'Hall', labor_cost: 10 }] });
  assert.equal(noType.status, 400);
  assert.match(noType.json.error, /job type is required/);

  const est = await ok('POST', '/api/estimates', { client_id: clientId, title: 'Typed', markup_percentage: 0, project_areas: [repair] });
  const e = await ok('GET', `/api/estimates/${est.id}`);
  const addUntyped = await call('PATCH', `/api/estimates/${est.id}`, { title: e.title, project_areas: [...e.project_areas, { area_name: 'Extra', labor_cost: 5 }] });
  assert.equal(addUntyped.status, 400);
  assert.equal((await estimateItems(est.id)).length, 1, 'nothing written');

  await ok('PATCH', `/api/estimates/${est.id}/status`, { status: 'approved' });
  const invoice = await ok('POST', `/api/estimates/${est.id}/convert`, {});
  const inv = await ok('GET', `/api/invoices/${invoice.id}`);
  const invUntyped = await call('PATCH', `/api/invoices/${invoice.id}`, { project_areas: [...inv.project_areas, { area_name: 'Extra', labor_cost: 5 }] });
  assert.equal(invUntyped.status, 400);
  assert.equal((await invoiceItems(invoice.id)).length, 1, 'nothing written');
});

test('untyped items from before job types: saved unchanged they stay untyped with their painting details; a type can be given', async () => {
  const est = await ok('POST', '/api/estimates', { client_id: clientId, title: 'Old job', markup_percentage: 0, project_areas: [repair] });
  // Make it look like a pre-job-type estimate: two untyped items with painting details, as old rows are
  await db.run('DELETE FROM project_areas WHERE estimate_id = ?', [est.id]);
  for (const name of ['Old wall', 'Old trim']) {
    await db.run(
      `INSERT INTO project_areas (estimate_id, area_name, area_type, surface_type, paint_type, paint_brand, finish_type, number_of_coats, labor_cost, material_cost)
       VALUES (?, ?, 'indoor', 'drywall', 'Latex', 'Benjamin Moore', 'Eggshell', 2, 100, 10)`, [est.id, name]);
  }
  const before = await estimateItems(est.id);

  // Saved unchanged, as the edit screen sends it (job_type empty)
  let e = await ok('GET', `/api/estimates/${est.id}`);
  await ok('PATCH', `/api/estimates/${est.id}`, { title: e.title, project_areas: e.project_areas.map((a: any) => ({ ...a, job_type: a.job_type ?? '' })) });
  assert.deepEqual(await estimateItems(est.id), before, 'untouched: still untyped, details kept');

  // Give one a type of Painting (details kept) and the other Cleaning (details cleared)
  e = await ok('GET', `/api/estimates/${est.id}`);
  await ok('PATCH', `/api/estimates/${est.id}`, {
    title: e.title,
    project_areas: [{ ...e.project_areas[0], job_type: 'Painting' }, { ...e.project_areas[1], job_type: 'Cleaning' }]
  });
  const [wall, trim] = await estimateItems(est.id);
  assert.equal(wall.job_type, 'Painting');
  assert.equal(wall.paint_brand, 'Benjamin Moore');
  assert.equal(trim.job_type, 'Cleaning');
  assertNoPainting([trim], 'given Cleaning');

  // Once typed, the type cannot be emptied again
  e = await ok('GET', `/api/estimates/${est.id}`);
  const blanked = await call('PATCH', `/api/estimates/${est.id}`, { title: e.title, project_areas: [{ ...e.project_areas[0], job_type: '' }, e.project_areas[1]] });
  assert.equal(blanked.status, 400);
});

test('copies keep an untyped item untyped: a new estimate version and conversion', async () => {
  const est = await ok('POST', '/api/estimates', { client_id: clientId, title: 'Old job 2', markup_percentage: 0, project_areas: [repair] });
  await db.run('UPDATE project_areas SET job_type = NULL, paint_brand = ? WHERE estimate_id = ?', ['Old Brand', est.id]);
  const e = await ok('GET', `/api/estimates/${est.id}`);
  const version = await ok('POST', '/api/estimates', {
    client_id: clientId, title: 'Old job 2 (Revision 2)', markup_percentage: 0, parent_estimate_id: est.id, revision_number: 2,
    project_areas: e.project_areas.map((a: any) => ({ ...a, id: undefined }))
  });
  const [copied] = await estimateItems(version.id);
  assert.equal(copied.job_type, null);
  assert.equal(copied.paint_brand, 'Old Brand', 'details kept on the untyped copy');

  await ok('PATCH', `/api/estimates/${est.id}/status`, { status: 'approved' });
  const invoice = await ok('POST', `/api/estimates/${est.id}/convert`, {});
  const [invItem] = await invoiceItems(invoice.id);
  assert.equal(invItem.job_type, null);
  assert.equal(invItem.paint_brand, 'Old Brand');
});

test('Painting items keep their painting details; switching an item to Cleaning clears them', async () => {
  const est = await ok('POST', '/api/estimates', {
    client_id: clientId, title: 'Paint job', markup_percentage: 0,
    project_areas: [{ area_name: 'Living room', job_type: 'Painting', labor_cost: 500, ...paintingJunk }]
  });
  let [item] = await estimateItems(est.id);
  assert.equal(item.job_type, 'Painting');
  assert.equal(item.paint_brand, 'Benjamin Moore');
  assert.equal(item.number_of_coats, 2);

  const e = await ok('GET', `/api/estimates/${est.id}`);
  await ok('PATCH', `/api/estimates/${est.id}`, { title: e.title, project_areas: [{ ...e.project_areas[0], job_type: 'Cleaning' }] });
  [item] = await estimateItems(est.id);
  assert.equal(item.job_type, 'Cleaning');
  assertNoPainting([item], 'switched');
  assert.equal(item.labor_cost, 500, 'pricing unchanged');
});

test('a Painting item created without coats keeps the old column default; a Cleaning item gets no coats', async () => {
  const est = await ok('POST', '/api/estimates', {
    client_id: clientId, title: 'Defaults', markup_percentage: 0,
    project_areas: [{ area_name: 'Hall', job_type: 'Painting', labor_cost: 100 }, { area_name: 'Windows', job_type: 'Cleaning', labor_cost: 50 }]
  });
  const [paint, clean] = await estimateItems(est.id);
  assert.equal(paint.number_of_coats, 2);
  assert.equal(clean.number_of_coats, null);
});

test('job type must not be blank on an existing item, nor longer than 40 characters', async () => {
  const est = await ok('POST', '/api/estimates', { client_id: clientId, title: 'Bad', markup_percentage: 0, project_areas: [repair] });
  const e = await ok('GET', `/api/estimates/${est.id}`);
  assert.equal((await call('PATCH', `/api/estimates/${est.id}`, { title: e.title, project_areas: [{ ...e.project_areas[0], job_type: '' }] })).status, 400);
  assert.equal((await call('PATCH', `/api/estimates/${est.id}`, { title: e.title, project_areas: [{ ...e.project_areas[0], job_type: 'x'.repeat(41) }] })).status, 400);
  assert.equal((await estimateItems(est.id))[0].job_type, 'Repair');
});
