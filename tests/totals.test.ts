import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeTotals, totalsFromSubtotal, totalsIncludingGst, resolveRate, DEFAULT_GST_PERCENTAGE } from '../src/services/totals';

test('subtotal → markup → GST → total', () => {
  const t = computeTotals({
    areas: [{ labor_cost: 800, material_cost: 200 }],
    markupPercentage: 10,
    gstPercentage: 5
  });
  assert.equal(t.labor_cost, 800);
  assert.equal(t.material_cost, 200);
  assert.equal(t.markup_amount, 100);
  assert.equal(t.subtotal_amount, 1100);
  assert.equal(t.gst_amount, 55);
  assert.equal(t.total_amount, 1155);
});

test('a 0% GST rate totals to subtotal + markup only', () => {
  const t = computeTotals({
    areas: [{ labor_cost: 800, material_cost: 200 }],
    markupPercentage: 10,
    gstPercentage: 0
  });
  assert.equal(t.gst_percentage, 0);
  assert.equal(t.gst_amount, 0);
  assert.equal(t.total_amount, 1100);
});

test('labor falls back to hours × rate only when labor_cost is missing', () => {
  const t = computeTotals({
    areas: [
      { labor_hours: 10, labor_rate: 50, material_cost: null },
      { labor_cost: 0, labor_hours: 10, labor_rate: 50 }
    ],
    markupPercentage: 0,
    gstPercentage: 0
  });
  assert.equal(t.labor_cost, 500);
});

test('GST is rounded to cents', () => {
  const t = totalsFromSubtotal(999.97, 5);
  assert.equal(t.gst_amount, 50);
  assert.equal(t.total_amount, 1049.97);
});

test('resolveRate keeps 0 and falls back only when missing', () => {
  assert.equal(resolveRate(0, DEFAULT_GST_PERCENTAGE), 0);
  assert.equal(resolveRate(null, DEFAULT_GST_PERCENTAGE), DEFAULT_GST_PERCENTAGE);
  assert.equal(resolveRate(undefined, DEFAULT_GST_PERCENTAGE), DEFAULT_GST_PERCENTAGE);
  assert.equal(resolveRate('', DEFAULT_GST_PERCENTAGE), DEFAULT_GST_PERCENTAGE);
});

test('totalsIncludingGst splits GST out of a total and keeps the total', () => {
  assert.deepEqual(totalsIncludingGst(1150, 5), { subtotal_amount: 1095.24, gst_percentage: 5, gst_amount: 54.76, total_amount: 1150 });
  assert.deepEqual(totalsIncludingGst(1050, 5), { subtotal_amount: 1000, gst_percentage: 5, gst_amount: 50, total_amount: 1050 });
  assert.deepEqual(totalsIncludingGst(500, 0), { subtotal_amount: 500, gst_percentage: 0, gst_amount: 0, total_amount: 500 });
});
