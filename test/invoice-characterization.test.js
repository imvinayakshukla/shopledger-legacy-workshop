const assert = require('node:assert/strict');
const { test } = require('node:test');

const invoice = require('../lib/invoice');
const orders = require('../lib/orders');
const pricing = require('../lib/pricing');
const reports = require('../lib/reports');
const store = require('../lib/store');
const orderRoutes = require('../routes/orders');

function billOrder(items, coupon = '') {
  const db = { nextOrderId: 1001, orders: [] };
  const billed = pricing.computeTotals(items, coupon);
  const order = orders.add(db, { ...billed, date: '15/03/2022', items, coupon });

  return { db, order, billed, printed: invoice.computeInvoiceFigures(order) };
}

function amounts({ subtotal, discount, tax, cgst, sgst, total }) {
  return { subtotal, discount, tax, cgst, sgst, total };
}

test('invoice matches checkout for the reproduced mixed-HSN order', async (t) => {
  const db = {
    nextOrderId: 1001,
    orders: [],
    products: [
      { id: 1, name: 'Rice', hsn: '1006', price: 640, stock: 10 },
      { id: 2, name: 'Ghee', hsn: '0405', price: 260, stock: 10 }
    ]
  };
  t.mock.method(store, 'read', () => db);
  const write = t.mock.method(store, 'write', () => {});
  const req = {
    method: 'POST',
    url: '/orders',
    headers: {},
    body: { items: [{ id: 1, qty: 2 }, { id: 2, qty: 1 }], coupon: 'FLAT50' }
  };
  const status = await new Promise((resolve, reject) => {
    orderRoutes.handle(req, {
      status(code) {
        this.statusCode = code;
        return this;
      },
      json() {
        resolve(this.statusCode);
      }
    }, error => reject(error || new Error('Checkout route did not respond')));
  });

  assert.equal(status, 201);
  assert.equal(write.mock.callCount(), 1);
  const [order] = write.mock.calls[0].arguments[0].orders;
  const printed = invoice.computeInvoiceFigures(order);

  assert.equal(order.total, 1582.11);
  assert.equal(order.tax, 92.11);
  assert.deepEqual(amounts(printed), {
    subtotal: 1540, discount: 50, tax: 92.11, cgst: 46.06, sgst: 46.05, total: 1582.11
  });
  assert.deepEqual(printed.rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [
    [5, 61.92], [12, 30.19]
  ]);
  assert.match(invoice.render(order), /Invoice Total<\/td><td[^>]*>₹1582\.11<\/td>/);
});

test('checkout and invoice agree when the fallback GST rate applies without a coupon', () => {
  const { order, billed, printed } = billOrder([{ name: 'Test item', price: 100, qty: 2 }]);
  const expected = { subtotal: 200, discount: 0, tax: 36, cgst: 18, sgst: 18, total: 236 };

  assert.deepEqual(amounts(billed), expected);
  assert.deepEqual(amounts(printed), expected);
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);
});

test('invoice uses the GST rates applied to the billed HSN lines', () => {
  const { order, billed, printed } = billOrder([
    { id: 1, name: 'Rice', hsn: '1006', price: 100, qty: 2 },
    { id: 2, name: 'Ghee', hsn: '0405', price: 300, qty: 1 }
  ]);

  assert.deepEqual(amounts(billed), {
    subtotal: 500, discount: 0, tax: 46, cgst: 23, sgst: 23, total: 546
  });
  assert.deepEqual(amounts(printed), {
    subtotal: 500, discount: 0, tax: 46, cgst: 23, sgst: 23, total: 546
  });
  assert.deepEqual(billed.lines.map(({ gstPercent, tax }) => [gstPercent, tax]), [[5, 10], [12, 36]]);
  assert.deepEqual(printed.rows.map(({ hsn, gstPercent, lineTax }) => [hsn, gstPercent, lineTax]), [
    ['1006', 5, 10],
    ['0405', 12, 36]
  ]);

  const html = invoice.render(order);
  assert.match(html, /CGST \+ SGST \(Total GST\)<\/td><td[^>]*>₹46\.00<\/td>/);
  assert.match(html, /Invoice Total<\/td><td[^>]*>₹546\.00<\/td>/);
  assert.doesNotMatch(html, /Accountant Reconciliation Notice/);
});

test('percentage coupons keep the billed discount and GST when the invoice total agrees', () => {
  const { db, order, billed, printed } = billOrder(
    [{ name: 'Test item', price: 1000, qty: 1 }], 'SAVE10'
  );

  assert.deepEqual(amounts(billed), {
    subtotal: 1000, discount: 100, tax: 162, cgst: 81, sgst: 81, total: 1062
  });
  assert.deepEqual(amounts(printed), {
    subtotal: 1000, discount: 100, tax: 162, cgst: 81, sgst: 81, total: 1062
  });
  assert.doesNotMatch(invoice.render(order), /Accountant Reconciliation Notice/);

  assert.deepEqual(reports.getGstReconciliation(db), {
    totalChecked: 1,
    mismatchCount: 0,
    totalDelta: 0,
    rows: [{
      orderId: 1001,
      date: '15/03/2022',
      customer: 'Walk-in',
      coupon: 'SAVE10',
      ledgerSubtotal: 1000,
      ledgerDiscount: 100,
      ledgerTax: 162,
      ledgerTotal: 1062,
      invoiceDiscount: 100,
      invoiceTax: 162,
      invoiceTotal: 1062,
      delta: 0,
      matched: true
    }]
  });
});

test('invoice preserves the percentage coupon cap applied at checkout', () => {
  const { db, billed, printed } = billOrder([{ name: 'Test item', price: 2000, qty: 1 }], 'SAVE10');

  assert.deepEqual(amounts(billed), {
    subtotal: 2000, discount: 150, tax: 333, cgst: 166.5, sgst: 166.5, total: 2183
  });
  assert.deepEqual(amounts(printed), {
    subtotal: 2000, discount: 150, tax: 333, cgst: 166.5, sgst: 166.5, total: 2183
  });

  const report = reports.getGstReconciliation(db);
  assert.equal(report.rows[0].matched, true);
  assert.equal(report.rows[0].delta, 0);
  assert.equal(report.totalDelta, 0);
});

test('invoice uses the billed GST after allocating a flat coupon across lines', () => {
  const { billed, printed } = billOrder([
    { name: 'Rice', hsn: '1006', price: 200, qty: 1 },
    { name: 'Ghee', hsn: '0405', price: 300, qty: 1 }
  ], 'FLAT50');

  assert.deepEqual(amounts(billed), {
    subtotal: 500, discount: 50, tax: 41.4, cgst: 20.7, sgst: 20.7, total: 491.4
  });
  assert.deepEqual(billed.lines.map(({ discount, taxable, tax }) => ({ discount, taxable, tax })), [
    { discount: 20, taxable: 180, tax: 9 },
    { discount: 30, taxable: 270, tax: 32.4 }
  ]);
  assert.deepEqual(amounts(printed), {
    subtotal: 500, discount: 50, tax: 41.4, cgst: 20.7, sgst: 20.7, total: 491.4
  });
  assert.deepEqual(printed.rows.map(({ lineTax }) => lineTax), [9, 32.4]);
});

test('invoice handles percentage, decimal, and zero GST rates as checkout does', () => {
  const { billed, printed } = billOrder([
    { name: 'Percentage rate', price: 100, qty: 1, gstRate: 12 },
    { name: 'Decimal rate', price: 100, qty: 1, gstRate: 0.12 },
    { name: 'Zero rate', price: 100, qty: 1, gstRate: 0 }
  ]);

  assert.deepEqual(billed.lines.map(({ tax }) => tax), [12, 12, 0]);
  assert.deepEqual(printed.rows.map(({ gstPercent, lineTax }) => [gstPercent, lineTax]), [
    [12, 12], [12, 12], [0, 0]
  ]);
  assert.deepEqual(amounts(billed), {
    subtotal: 300, discount: 0, tax: 24, cgst: 12, sgst: 12, total: 324
  });
  assert.deepEqual(amounts(printed), {
    subtotal: 300, discount: 0, tax: 24, cgst: 12, sgst: 12, total: 324
  });
});

test('invoice GST total sums the same rounded line taxes as checkout', () => {
  const { billed, printed } = billOrder([
    { name: 'First small line', price: 0.03, qty: 1 },
    { name: 'Second small line', price: 0.03, qty: 1 }
  ]);

  assert.deepEqual(amounts(billed), {
    subtotal: 0.06, discount: 0, tax: 0.02, cgst: 0.01, sgst: 0.01, total: 0.08
  });
  assert.deepEqual(printed.rows.map(({ lineTax }) => lineTax), [0.01, 0.01]);
  assert.deepEqual(amounts(printed), {
    subtotal: 0.06, discount: 0, tax: 0.02, cgst: 0.01, sgst: 0.01, total: 0.08
  });
});
