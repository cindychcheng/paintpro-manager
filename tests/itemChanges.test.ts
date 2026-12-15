// Saving an estimate (or draft invoice) unchanged alters nothing; item ids stay stable.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import app from '../src/simple-app';
import { db } from '../src/models/database';
import { planItemChanges } from '../src/services/itemChanges';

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
const itemsOf = (estimateId: number) => db.all('SELECT * FROM project_areas WHERE estimate_id = ? ORDER BY id', [estimateId]);
const estimateRow = (estimateId: number) => db.get('SELECT * FROM estimates WHERE id = ?', [estimateId]);

// Exactly what the edit-estimate screen sends when Save is pressed with nothing changed
async function saveUnchanged(estimateId: number) {
  const e = await ok('GET', `/api/estimates/${estimateId}`);
  return call('PATCH', `/api/estimates/${estimateId}`, {
    title: e.title, description: e.description || '', valid_until: e.valid_until || '',
    markup_percentage: e.markup_percentage, terms_and_notes: e.terms_and_notes || '',
    property_address: e.property_address || '', project_areas: e.project_areas || []
  });
}

// An estimate with blank painting fields, like those created through the API or with fields cleared
async function estimateWithBlanks() {
  const est = await ok('POST', '/api/estimates', {
    client_id: clientId, title: 'Blanks', markup_percentage: 10,
    project_areas: [
      { area_name: 'Hall', job_type: 'Painting', area_type: 'indoor', labor_cost: 300, material_cost: 40 },
      { area_name: 'Deck', job_type: 'Painting', area_type: 'outdoor', labor_hours: 4, labor_rate: 50 }
    ]
  });
  return est.id as number;
}

before(async () => {
  await db.ready;
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  clientId = (await ok('POST', '/api/clients', { name: 'Items Client' })).id;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
});

test('saving an estimate unchanged alters nothing: items, ids, blanks, amounts and the estimate row', async () => {
  const id = await estimateWithBlanks();
  // Simulate a row the old save wrote: empty text and zeros instead of NULL
  const [first] = await itemsOf(id);
  await db.run("UPDATE project_areas SET prep_requirements = '', paint_color = '', notes = '' WHERE id = ?", [first.id]);
  const itemsBefore = await itemsOf(id);
  const estimateBefore = await estimateRow(id);
  assert.equal(itemsBefore[0].paint_brand, null, 'blank brand to start with');

  await new Promise((r) => setTimeout(r, 1100)); // a rewrite would move updated_at / created_at
  const res = await saveUnchanged(id);
  assert.equal(res.status, 200);

  assert.deepEqual(await itemsOf(id), itemsBefore, 'every item column, including id and created_at, is identical');
  assert.deepEqual(await estimateRow(id), estimateBefore, 'the estimate row is identical, updated_at included');
});

test('editing one item writes only that field; ids stay stable; totals are recomputed', async () => {
  const id = await estimateWithBlanks();
  const before = await itemsOf(id);
  const e = await ok('GET', `/api/estimates/${id}`);
  const items = e.project_areas.map((a: any) => ({ ...a }));
  items[0].material_cost = 60;
  const updated = await ok('PATCH', `/api/estimates/${id}`, { title: e.title, project_areas: items });

  const after = await itemsOf(id);
  assert.deepEqual(after.map((a: any) => a.id), before.map((a: any) => a.id));
  assert.equal(after[0].material_cost, 60);
  assert.deepEqual({ ...after[0], material_cost: null }, { ...before[0], material_cost: null }, 'nothing else on the item changed');
  assert.deepEqual(after[1], before[1], 'the other item is untouched');
  // (300 + 60 + 4h x 50) = 560, +10% markup = 616, +5% GST = 646.80
  assert.equal(updated.subtotal_amount, 616);
  assert.equal(updated.total_amount, 646.8);
});

test('no painting or pricing defaults are filled in: blanks stay blank, an unpriced item is not priced at 45/hour', async () => {
  const est = await ok('POST', '/api/estimates', {
    client_id: clientId, title: 'Unpriced', markup_percentage: 0,
    project_areas: [{ area_name: 'Walls', job_type: 'Painting', area_type: 'indoor', labor_cost: 100 }]
  });
  const e = await ok('GET', `/api/estimates/${est.id}`);
  const items = [...e.project_areas, { area_name: 'Extra hours, rate not set yet', job_type: 'Painting', labor_hours: 3 }];
  const updated = await ok('PATCH', `/api/estimates/${est.id}`, { title: e.title, project_areas: items });
  const [, added] = await itemsOf(est.id);
  for (const field of ['paint_brand', 'paint_type', 'finish_type', 'surface_type', 'labor_rate', 'material_cost', 'square_footage', 'ceiling_height']) {
    assert.equal(added[field], null, `${field} stays blank`);
  }
  assert.equal(updated.subtotal_amount, 100, 'the unpriced item adds nothing (was 3 x 45 = 135 before the fix)');
});

test('adding and removing items inserts or deletes only those; the rest keep their ids', async () => {
  const id = await estimateWithBlanks();
  const [hall, deck] = await itemsOf(id);
  const e = await ok('GET', `/api/estimates/${id}`);
  const keepHall = e.project_areas.filter((a: any) => a.id === hall.id);
  await ok('PATCH', `/api/estimates/${id}`, { title: e.title, project_areas: [...keepHall, { area_name: 'Garage', job_type: 'Repair', material_cost: 10 }] });
  const after = await itemsOf(id);
  assert.equal(after.length, 2);
  assert.deepEqual(after[0], hall, 'kept item identical');
  assert.ok(!after.some((a: any) => a.id === deck.id), 'removed item deleted');
  assert.equal(after[1].area_name, 'Garage');
});

test('a refused save changes nothing (item from another estimate, bad type, missing description)', async () => {
  const id = await estimateWithBlanks();
  const otherId = await estimateWithBlanks();
  const [foreign] = await itemsOf(otherId);
  const itemsBefore = await itemsOf(id);
  const estimateBefore = await estimateRow(id);
  const e = await ok('GET', `/api/estimates/${id}`);
  for (const bad of [
    [...e.project_areas, { ...foreign }],
    [{ ...e.project_areas[0], area_type: 'basement' }, e.project_areas[1]],
    [...e.project_areas, { area_name: '  ', job_type: 'Repair' }]
  ]) {
    const res = await call('PATCH', `/api/estimates/${id}`, { title: 'Changed title', project_areas: bad });
    assert.equal(res.status, 400, JSON.stringify(res.json));
  }
  assert.deepEqual(await itemsOf(id), itemsBefore);
  assert.deepEqual(await estimateRow(id), estimateBefore, 'not even the title was written');
});

test('saving a draft invoice unchanged, with or without its items, alters nothing and logs nothing', async () => {
  const id = await estimateWithBlanks();
  await ok('PATCH', `/api/estimates/${id}/status`, { status: 'approved' });
  const invoice = await ok('POST', `/api/estimates/${id}/convert`, {});
  const items = () => db.all('SELECT * FROM project_areas WHERE invoice_id = ? ORDER BY id', [invoice.id]);
  const row = () => db.get('SELECT * FROM invoices WHERE id = ?', [invoice.id]);
  const log = () => db.all('SELECT * FROM invoice_change_log WHERE invoice_id = ?', [invoice.id]);
  const before = { items: await items(), row: await row(), log: await log() };

  const full = await ok('GET', `/api/invoices/${invoice.id}`);
  const form = {
    title: full.title, description: full.description || '', due_date: full.due_date || '', payment_terms: full.payment_terms,
    terms_and_notes: full.terms_and_notes || '', created_at: full.created_at, gst_percentage: full.gst_percentage,
    property_address: full.property_address || ''
  };
  await ok('PATCH', `/api/invoices/${invoice.id}`, form); // as the edit screen sends it (items left out)
  await ok('PATCH', `/api/invoices/${invoice.id}`, { ...form, project_areas: full.project_areas }); // items included, unchanged

  assert.deepEqual(await items(), before.items, 'invoice items identical, ids included');
  assert.deepEqual((await log()).length, before.log.length, 'no change-log entries');
  const after = await row();
  assert.equal(after.total_amount, before.row.total_amount);
  assert.equal(after.subtotal_amount, before.row.subtotal_amount);
});

test('planItemChanges: blank and stored-as-text values compare equal; nothing to do for an identical list', () => {
  const current = [{ id: 1, area_name: 'A', paint_brand: null, notes: '', labor_cost: 100, material_cost: '12.50', number_of_coats: 2 }];
  const r = planItemChanges(current, [{ id: 1, area_name: 'A', paint_brand: '', notes: null, labor_cost: '100', material_cost: 12.5, number_of_coats: 2 }]);
  assert.ok(r.ok);
  if (r.ok) {
    assert.equal(r.changed, false);
    assert.deepEqual(r.plan, { updates: [], inserts: [], deletes: [] });
  }
  const bad = planItemChanges(current, [{ id: 1, area_name: 'A', labor_cost: 'abc' }]);
  assert.equal(bad.ok, false);
});
