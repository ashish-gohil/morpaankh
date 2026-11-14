/*
 * How many calls one ordinary COD order costs, end to end.
 *
 * The journey is the common one: the order webhook, the confirmation three
 * minutes later, Meta's delivered receipt, the customer tapping Confirm, the
 * dispatch, and the delivery. Real modules throughout; only the providers are
 * faked and the table is the memory backend.
 *
 * DynamoDB is counted as AWS would bill it, not as the memory backend runs
 * it: `update` is a read and a conditional write there, so it counts as both.
 *
 * The budgets are ceilings, set just above what the journey costs today. A
 * change that adds a read to every send fails here rather than showing up
 * months later as a slower worker and a larger bill.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { RULES } from '../messages/rules.mjs';
import { config } from './config.mjs';
import { table, _resetMemory } from './store/table.mjs';
import { _resetTimers, _dueTimers } from './timers/schedule.mjs';
import { _resetSecrets } from './secrets.mjs';
import { _drainQueue } from './queue.mjs';
import { makeFakeClients } from './clients/fakes/index.mjs';
import { realClients } from './clients/index.mjs';
import { routes } from './worker/index.mjs';
import { getState } from './store/orderState.mjs';

const ID = '9500';
const OTP_DIGITS = '919637361371';
const OTP = `+${OTP_DIGITS}`;

const order = (over = {}) => ({
  id: `gid://shopify/Order/${ID}`,
  name: `#${ID}`,
  tags: ['LOW RTO Risk'],
  test: false,
  createdAt: new Date(Date.now() - 5 * 60000).toISOString(),
  cancelledAt: null,
  displayFinancialStatus: 'PENDING',
  paymentGatewayNames: ['Cash on Delivery (COD)'],
  netPaymentSet: { shopMoney: { amount: '0.00' } },
  currentTotalPriceSet: { shopMoney: { amount: '1499.00' } },
  totalPriceSet: { shopMoney: { amount: '1499.00' } },
  customAttributes: [
    { key: '_otpVerifiedPhoneNumber', value: OTP_DIGITS },
    { key: '_codkAmountType', value: 'cod' },
    { key: '_codkAmountValue', value: '50.0' },
  ],
  customer: { id: 'gid://shopify/Customer/777', firstName: 'Aarav' },
  shippingAddress: { zip: '395007', city: 'Surat' },
  shippingLines: { nodes: [{ title: 'Cash on Delivery', originalPriceSet: { shopMoney: { amount: '50.00' } } }] },
  fulfillments: [],
  lineItems: {
    nodes: [{
      id: 'gid://shopify/LineItem/1',
      title: 'Khili Dhoop',
      quantity: 1,
      currentQuantity: 1,
      variantTitle: 'M',
      product: { id: 'gid://shopify/Product/1', handle: 'khili-dhoop' },
      variant: { id: 'gid://shopify/ProductVariant/1', selectedOptions: [{ name: 'Size', value: 'M' }] },
      image: { url: 'https://cdn.shopify.com/s/files/1/x/a.jpg?v=1', width: 1200, height: 1500 },
      originalUnitPriceSet: { shopMoney: { amount: '1449.00' } },
      discountAllocations: [],
    }],
  },
  ...over,
});

/** What each table method costs on DynamoDB: [reads, writes]. */
const COST = {
  get: [1, 0],
  query: [1, 0],
  queryKind: [1, 0],
  scanGsi1: [1, 0],
  scanStates: [1, 0],
  scanBySk: [1, 0],
  putNew: [0, 1],
  put: [0, 1],
  del: [0, 1],
  addCount: [0, 1],
  putIfFree: [0, 1],
  update: [1, 1],
  mutate: [1, 1],
};

/** Count every call on an object's own function properties. */
function counted(obj, tally, trace) {
  const restore = [];
  for (const [name, fn] of Object.entries(obj)) {
    // seed and setStatus are the test arranging the fake, not the service calling out.
    if (typeof fn !== 'function' || name === 'seed' || name === 'setStatus') continue;
    obj[name] = (...args) => {
      tally[name] = (tally[name] || 0) + 1;
      if (trace) trace.push(`${name} ${typeof args[0] === 'string' ? args[0].replace(/\+\d+/, '+N') : args[0]?.PK ? String(args[0].PK).replace(/\+\d+/, '+N') : ''} ${typeof args[1] === 'string' ? args[1] : args[0]?.SK || ''}`.trim());
      return fn(...args);
    };
    restore.push(() => { obj[name] = fn; });
  }
  return () => restore.forEach((r) => r());
}

const sum = (t) => Object.values(t).reduce((a, b) => a + b, 0);

async function journey() {
  const clients = makeFakeClients();
  clients.shopify.seed(order());
  const calls = { table: {}, shopify: {}, whatsapp: {}, razorpay: {}, courier: {} };
  const trace = [];
  const undo = [
    counted(table, calls.table, trace),
    counted(clients.shopify, calls.shopify),
    counted(clients.whatsapp, calls.whatsapp),
    counted(clients.razorpay, calls.razorpay),
    counted(clients.courier, calls.courier),
  ];
  const saved = { shopify: realClients.shopify, whatsapp: realClients.whatsapp, razorpay: realClients.razorpay, courier: realClients.courier };
  Object.assign(realClients, { shopify: clients.shopify, whatsapp: clients.whatsapp, razorpay: clients.razorpay, courier: clients.courier });
  const steps = {};
  const step = async (name, fn) => {
    const before = JSON.stringify(calls);
    trace.push(`--- ${name}`);
    await fn();
    const was = JSON.parse(before);
    steps[name] = Object.fromEntries(
      Object.entries(calls).map(([k, t]) => [k, sum(t) - sum(was[k])]),
    );
  };
  try {
    await step('1 order webhook', () =>
      routes.shopify({ kind: 'shopify', topic: 'orders/create', orderId: ID, payload: { id: Number(ID), name: `#${ID}`, note_attributes: [], tags: '' } }));
    await step('2 confirmation timer', async () => {
      for (const t of _dueTimers(new Date(Date.now() + 10 * 60000))) await routes.timer(t.message);
    });
    await step('3 delivered receipt', () =>
      routes.wa_status({ kind: 'wa_status', status: { id: 'fake-wamid-1', status: 'delivered', recipient_id: OTP_DIGITS, pricing: { category: 'utility', billable: true } } }));
    await step('4 customer taps Confirm', () =>
      routes.wa_inbound({ kind: 'wa_inbound', from: OTP, msg: { button: { payload: `v1|A|${ID}|confirm` } } }));
    clients.shopify.seed(order({
      tags: ['LOW RTO Risk', 'wa-confirmed'],
      fulfillments: [{ status: 'SUCCESS', displayStatus: 'IN_TRANSIT', createdAt: new Date().toISOString(), trackingInfo: [{ number: 'AWB1', company: 'Delhivery' }] }],
    }));
    await step('5 dispatch', () =>
      routes.shopify({ kind: 'shopify', topic: 'fulfillments/create', orderId: ID, payload: { id: 1, order_id: Number(ID) } }));
    await step('6 delivered', () =>
      routes.shopify({ kind: 'shopify', topic: 'fulfillment_events/create', orderId: ID, payload: { status: 'delivered', happened_at: new Date().toISOString() } }));
  } finally {
    Object.assign(realClients, saved);
    undo.forEach((u) => u());
  }
  let reads = 0;
  let writes = 0;
  for (const [op, n] of Object.entries(calls.table)) {
    const [r, w] = COST[op] || [1, 1];
    reads += r * n;
    writes += w * n;
  }
  return { calls, steps, reads, writes, clients, trace };
}

beforeEach(() => {
  _resetMemory();
  _resetTimers();
  _resetSecrets();
  _drainQueue();
  config.ownerAlertPhones = ['+919999999999'];
  config.flows.A = { enabled: true, startAt: '2026-01-01T00:00:00Z' };
  config.flows.B = { enabled: true, startAt: '2026-01-01T00:00:00Z' };
  config.sendAllowlist = [];
  config.orderAllowlist = [];
  // The picker adds a second journey of its own; language.test.mjs covers it.
  RULES.language = { ...RULES.language, enabled: false };
});

describe('what one COD order costs in calls', () => {
  it('stays inside its budget', async () => {
    const r = await journey();

    // The journey has to have actually happened, or the numbers mean nothing.
    // One billed template, the confirmation. The offer after the tap and the
    // dispatch notice both go free-form, because the tap opened the window.
    const sent = r.clients.whatsapp.sent.map((s) => s.name || s.type);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatch(/^cod_confirm/);
    expect(r.clients.whatsapp.sent.filter((s) => s.type === 'template')).toHaveLength(1);
    const st = await getState(ID);
    expect(st.flowA.confirmedAt).toBeTruthy();
    expect(st.flowB.scheduled).toBe(true);

    if (process.env.CALL_BUDGET_REPORT === 'trace') console.log(r.trace.join('\n'));
    if (process.env.CALL_BUDGET_REPORT) {
      console.log(JSON.stringify({ reads: r.reads, writes: r.writes, table: r.calls.table, shopify: r.calls.shopify, whatsapp: r.calls.whatsapp, razorpay: r.calls.razorpay, courier: r.calls.courier, steps: r.steps }, null, 1));
    }

    expect(r.reads).toBeLessThanOrEqual(BUDGET.reads);
    expect(r.writes).toBeLessThanOrEqual(BUDGET.writes);
    expect(sum(r.calls.shopify)).toBeLessThanOrEqual(BUDGET.shopify);
    expect(sum(r.calls.whatsapp)).toBeLessThanOrEqual(BUDGET.whatsapp);
  });
});

/** Ceilings for the journey above. Lower them when a change earns it. */
// writes is 20 and not 19 on purpose: the reply to the tap is a free-form
// message, and every one of those is counted against the monthly allowance.
const BUDGET = { reads: 26, writes: 20, shopify: 6, whatsapp: 3 };
