/*
 * N3. /replace booked a reverse pickup and a forward parcel and then went
 * BLIND. Nothing tracked either waybill, so the owner had to remember to add
 * the forward parcel to a pickup, and the customer, who had just handed over a
 * garment they paid for, heard nothing until the replacement turned up.
 *
 * Tracked SEPARATELY from the main poll, because replacement waybills are
 * deliberately kept out of GSI1: onDelhivery routes any terminal event on a
 * mapped AWB into the ORIGINAL order's flows, so a reverse pickup reaching RTO
 * would fire Flow C's RTO flow on an order that was never returned.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { _resetMemory } from '../store/table.mjs';
import { _resetTimers, _peekTimers } from './schedule.mjs';
import { config } from '../config.mjs';
import { RULES } from '../../messages/rules.mjs';
import * as store from '../store/replace.mjs';
import { ensureState, patchState, patchFlowB, getState } from '../store/orderState.mjs';
import { realClients } from '../clients/index.mjs';
import { makeFakeClients } from '../clients/fakes/index.mjs';
import { trackReplacements } from './track-replacements.mjs';

const ORDER = '12345';
const CUSTOMER = '+919637361371';
let clients;

const statuses = (map) => {
  clients = makeFakeClients({ courier: { statuses: map } });
  vi.spyOn(realClients.courier, 'track').mockImplementation((a) => clients.courier.track(a));
  vi.spyOn(realClients.whatsapp, 'sendTemplate').mockImplementation((a) => clients.whatsapp.sendTemplate(a));
  vi.spyOn(realClients.whatsapp, 'sendText').mockImplementation((a) => clients.whatsapp.sendText(a));
};

const openRequest = async (over = {}) => {
  await store.createRequest(ORDER, {
    orderName: '#1234',
    verifiedPhone: CUSTOMER,
    customerName: 'Aarav',
    returnAwb: 'REV1',
    forwardAwb: 'FWD1',
    items: { forward: [{ name: 'Noor', size: 'XL' }] },
    ...over,
  });
  await store.patchRequest(ORDER, 1, { state: 'DONE' });
};

beforeEach(() => {
  _resetMemory();
  _resetTimers();
  config.dryRun = false;
  config.ownerAlertPhones = ['+919999999999'];
});

const alerts = () => clients.whatsapp.sent.filter((s) => s.name && s.name.startsWith('ops_alert'));
const toCustomer = () => clients.whatsapp.sent.filter((s) => s.to === CUSTOMER);

describe('the reverse leg', () => {
  it('tells the owner to add the replacement parcel to today s pickup', async () => {
    statuses({ REV1: { status: 'Picked Up', statusType: 'UD' }, FWD1: { status: 'Manifested', statusType: 'UD' } });
    await openRequest();
    await trackReplacements();
    // The one operational event: the forward parcel is left Ready to Ship on
    // purpose, so somebody has to physically add it to the day's pickup.
    expect(JSON.stringify(alerts())).toContain('FWD1');
    expect(JSON.stringify(alerts())).toContain("today's pickup");
  });

  it('shouts when the pickup itself goes wrong, because nothing is coming back', async () => {
    statuses({ REV1: { status: 'RTO Initiated', statusType: 'RT' }, FWD1: { status: 'Manifested', statusType: 'UD' } });
    await openRequest();
    await trackReplacements();
    expect(JSON.stringify(alerts())).toContain('RTO_INITIATED');
  });

  it('says nothing twice for the same status', async () => {
    statuses({ REV1: { status: 'Picked Up', statusType: 'UD' }, FWD1: { status: 'Manifested', statusType: 'UD' } });
    await openRequest();
    await trackReplacements();
    const first = alerts().length;
    await trackReplacements();
    expect(alerts()).toHaveLength(first);
  });
});

describe('the forward leg', () => {
  /*
   * WHAT DELHIVERY ACTUALLY SENDS. A forward parcel never reads "Picked Up":
   * the pickup scan is In Transit / X-PPOM, read off 59152210002306 on 28 Nov
   * 2026. The old test fed in "Picked Up", passed, and no customer was told.
   */
  const MANIFESTED = { status: 'Manifested', statusType: 'UD', statusCode: 'X-UCI' };
  const PICKED = { status: 'In Transit', statusType: 'UD', statusCode: 'X-PPOM', instructions: 'Shipment picked up' };
  const PENDING = { status: 'Pending', statusType: 'UD', statusCode: 'X-IBD3F' };
  const OFD = { status: 'Dispatched', statusType: 'UD', statusCode: 'X-DDD3FD' };
  const REV = { status: 'Open', statusType: 'PP' };
  // One set of fakes per test, so the customer's sent list survives each poll.
  const poll = async (fwd, awb = 'FWD1') => {
    if (!clients || !clients.courier.state.has('REV1')) statuses({ REV1: REV });
    clients.courier.setStatus(awb, fwd);
    await trackReplacements();
  };
  beforeEach(() => { clients = null; });

  it('tells the CUSTOMER their replacement is on its way when Delhivery scans the pickup, once', async () => {
    await openRequest();
    await poll(MANIFESTED);
    expect(toCustomer()).toHaveLength(0);
    await poll(PICKED);
    // Every later scan is movement, never a second message.
    await poll(PICKED);
    await poll(PENDING);
    await poll(OFD);
    const mine = toCustomer();
    expect(mine).toHaveLength(1);
    expect(JSON.stringify(mine[0])).toContain('FWD1');
    expect(mine[0].name).toMatch(/^replacement_shipped/);
  });

  it('still tells them when the poll missed the pickup scan and first sees a later one', async () => {
    await openRequest();
    await poll(OFD);
    expect(toCustomer()).toHaveLength(1);
  });

  it('never says "on its way" about a parcel that has already arrived', async () => {
    await openRequest();
    await poll({ status: 'Delivered', statusType: 'DL', statusCode: 'EOD-38' });
    expect(toCustomer()).toHaveLength(0);
  });

  /*
   * #1268 on 28 Nov 2026: picked up, stored IN_TRANSIT, nobody told. Sending
   * to an order like that is the owner's decision, so the poller must not do
   * it on the parcel's next scan.
   */
  it('leaves a leg that was already past pickup before the fix to the owner', async () => {
    await openRequest();
    await store.patchRequest(ORDER, 1, { forwardStatus: 'IN_TRANSIT' });
    await poll(PENDING);
    await poll(OFD);
    expect(toCustomer()).toHaveLength(0);
  });

  it('sends once per tracking number: a new waybill gets its own message', async () => {
    await openRequest();
    await poll(PICKED);
    await store.patchRequest(ORDER, 1, { forwardAwb: 'FWD2', forwardStatus: null });
    await poll(PICKED, 'FWD2');
    await poll(PENDING, 'FWD2');
    const mine = toCustomer();
    expect(mine).toHaveLength(2);
    expect(JSON.stringify(mine[1])).toContain('FWD2');
  });

  /*
   * F20 held the review ask when the replacement was confirmed, because asking
   * "how does it fit" about a garment being collected is the wrong question.
   * THIS is the right moment: they have the one they actually wanted.
   */
  it('re-arms the review ask once the replacement has arrived', async () => {
    RULES.reviewAskEnabled = true;
    config.flows.B = { enabled: true, startAt: '2020-01-01T00:00:00Z' };
    await ensureState(ORDER, {});
    await patchState(ORDER, { verifiedPhone: CUSTOMER, name: '#1234' });
    await patchFlowB(ORDER, { skip: 'replacement' });
    statuses({ REV1: { status: 'Delivered', statusType: 'DL' }, FWD1: { status: 'Delivered', statusType: 'DL' } });
    await openRequest();

    // The order has to be readable for onDelivered to schedule anything.
    vi.spyOn(realClients.shopify, 'getOrder').mockResolvedValue({
      id: `gid://shopify/Order/${ORDER}`, name: '#1234', tags: [], test: false,
      createdAt: '2026-10-01T06:00:00Z', cancelledAt: null, displayFinancialStatus: 'PAID',
      paymentGatewayNames: ['Cash on Delivery (COD)'],
      netPaymentSet: { shopMoney: { amount: '1499.00' } },
      currentTotalPriceSet: { shopMoney: { amount: '1499.00' } },
      totalPriceSet: { shopMoney: { amount: '1499.00' } },
      customAttributes: [{ key: '_otpVerifiedPhoneNumber', value: '919637361371' }],
      customer: { firstName: 'Aarav' }, shippingLines: { nodes: [] }, fulfillments: [],
      lineItems: { nodes: [{ id: 'li1', title: 'Noor', quantity: 1, product: { id: 'gid://shopify/Product/1' }, originalUnitPriceSet: { shopMoney: { amount: '1499.00' } } }] },
    });

    await trackReplacements();

    const st = await getState(ORDER);
    expect(st.flowB.skip).toBeFalsy();
    expect(_peekTimers().map((t) => t.name)).toContain(`B-${ORDER}-review_ask`);
    const req = await store.latestRequest(ORDER);
    expect(req.state).toBe('DONE_DELIVERED');
    RULES.reviewAskEnabled = false;
  });

  it('shouts when the replacement itself is lost: they have given theirs back', async () => {
    statuses({ REV1: { status: 'Delivered', statusType: 'DL' }, FWD1: { status: 'Lost', statusType: 'UD' } });
    await openRequest();
    await trackReplacements();
    expect(JSON.stringify(alerts())).toContain('LOST');
  });
});

describe('nothing to do', () => {
  it('skips a request with no waybills booked yet', async () => {
    statuses({});
    await store.createRequest(ORDER, { orderName: '#1234', verifiedPhone: CUSTOMER });
    const out = await trackReplacements();
    expect(out.checked).toBe(0);
  });
});
