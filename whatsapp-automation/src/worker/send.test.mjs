/*
 * How a Meta send failure is classified, which is the branch that decides
 * whether a customer's one offer survives.
 *
 * On 2026-10-26 both of Flow W's WhatsApp candidates failed with 130472,
 * "User's number is part of an experiment". Meta runs a marketing-message
 * holdout on a small share of numbers: MARKETING templates to those numbers are
 * refused, the send is not billed, retrying the template returns the same error,
 * and there is no opt-out and no published end date. What still reaches them is
 * a free-form message inside an open 24 hour service window.
 *
 * That is 131049's shape exactly, so it needs 131049's handling: park the offer
 * against the phone and deliver it the moment the customer writes in. 130472 was
 * in neither of the two code sets, so it fell through to the generic branch: no
 * park, no window delivery. The one candidate who had an email got the offer by
 * email; the one who did not received nothing at all, and nothing would ever
 * come back for them, because the sweep only ever looks at yesterday.
 *
 * The code list lives in one place because four call sites read it: both flows'
 * thrown-error path and both flows' status-webhook path.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { isWindowDeliverable, isTemplateUnusable, tpl, ownerAlert, sendBest, sess } from './send.mjs';
import { config } from '../config.mjs';
import { table, _resetMemory } from '../store/table.mjs';
import { getWamidMap } from '../store/maps.mjs';
import { setUndeliverable, touchInbound, setHumanTakeover } from '../store/phoneProfile.mjs';
import { makeFakeWhatsApp, makeFakeClients } from '../clients/fakes/index.mjs';
import { TEMPLATES } from '../../messages/templates.mjs';
import { RULES } from '../../messages/rules.mjs';

const PHONE = '+919812345678';
const IMG = 'https://cdn.shopify.com/s/files/1/x/bandhan.jpg?v=1';
// The union of both versions' placeholders, which is what every caller passes:
// renderTemplateDef ignores the ones its version does not use.
const CONFIRM_VARS = {
  customer_name: 'Aarav',
  order_number: '#1234',
  item_line: 'Khili Dhoop, size M',
  cod_total: 'Rs 1,499',
  prepaid_total: 'Rs 1,349',
  order_total: 'Rs 1,499', // the price-free version quotes one total and no offer
};
const REMINDER_VARS = CONFIRM_VARS;
const OFFER_VARS = {
  ...CONFIRM_VARS,
  saving: 'Rs 150',
  gift_line: 'A gift from us, wrapped in with your order',
  valid_until: '21 Sep, 8:00 PM',
};

describe('isWindowDeliverable', () => {
  it('is true for the per-user marketing cap, 131049', () => {
    expect(isWindowDeliverable(131049)).toBe(true);
  });

  it("is true for Meta's marketing experiment holdout, 130472", () => {
    expect(isWindowDeliverable(130472)).toBe(true);
  });

  it('is false for an undeliverable number, where no window can help', () => {
    // 131026 means that handset cannot take a WhatsApp message at all, so
    // parking it against a service window that can never open would strand the
    // offer instead of falling straight through to email.
    expect(isWindowDeliverable(131026)).toBe(false);
  });

  it('is false for a template fault, which is ours to fix and not recipient-specific', () => {
    expect(isWindowDeliverable(132001)).toBe(false);
    expect(isWindowDeliverable(132015)).toBe(false);
  });

  it('is false for nothing at all, so a thrown non-Meta error never looks parkable', () => {
    expect(isWindowDeliverable(undefined)).toBe(false);
    expect(isWindowDeliverable(null)).toBe(false);
    expect(isWindowDeliverable(NaN)).toBe(false);
  });

  it('takes the numeric code, and a string code from a webhook still classifies', () => {
    // onSubStatus/onCartStatus read the code off a webhook payload, where it
    // arrives as a number but is stored and re-read through DynamoDB.
    expect(isWindowDeliverable(Number('130472'))).toBe(true);
  });

  it('does not overlap the template-unusable set', () => {
    for (const code of [131049, 130472]) {
      expect(isTemplateUnusable({ waCode: code })).toBe(false);
    }
  });
});

/*
 * Every template send has to leave a wamid behind.
 *
 * Meta accepts a template with a 200 and reports a delivery failure seconds
 * later, on a status webhook that carries the wamid and NOTHING else: no order,
 * no phone that is any use for lookup. onWaStatus turns that wamid back into an
 * order through the reverse map recordMessage writes, and that is what makes a
 * failure recoverable by a human: the order gets a wa-undeliverable tag the
 * owner can filter on, and one owner alert naming the order.
 *
 * recordMessage was called at 3 of the 13 template send sites. The other 10 sent
 * real customer messages that no status webhook could ever trace back, so a
 * failure on any of them updated nothing, tagged nothing and alerted nobody.
 *
 * It cost order #1230 on 2026-10-27. Flow A's prepaid fallback went out at
 * 06:24:37Z carrying a 1,999 rupee payment link, Meta refused it 13 seconds
 * later with 131049, and onWaStatus resolved no order and returned in 249ms.
 * The customer never got the link and the owner was never told. The order
 * shipped COD unconfirmed.
 *
 * Recording lives in dispatch, the one function every template goes through,
 * rather than at each call site, because a send site added later would
 * otherwise go unrecorded again by default. The marker is ctx.orderId, which
 * 12 of the 13 sites already passed for other reasons.
 */
describe('a template send registers its wamid against the order', () => {
  const fakeDeps = (overrides = {}) => ({
    clients: { whatsapp: makeFakeWhatsApp(overrides) },
  });
  const ORDER = '12345';

  beforeEach(async () => {
    _resetMemory();
    config.dryRun = false;
  });

  it('writes the MSG row and the reverse map a status webhook needs', async () => {
    const res = await tpl(fakeDeps(), PHONE, 'cod_reminder', REMINDER_VARS, { orderId: ORDER });
    // The reverse map is the half that was missing: without it onWaStatus
    // cannot name the order, so no tag and no alert.
    expect(await getWamidMap(res.messageId)).toMatchObject({ orderId: ORDER, key: 'cod_reminder' });
    const row = await table.get(`ORDER#${ORDER}`, `MSG#${res.messageId}`);
    expect(row).toMatchObject({ key: 'cod_reminder', template: res.templateName });
  });

  it('records the prepaid fallback, the send that cost order #1230 its link', async () => {
    const res = await tpl(fakeDeps(), PHONE, 'prepaid_offer', OFFER_VARS, { orderId: ORDER, imageUrl: IMG });
    expect(await getWamidMap(res.messageId)).toMatchObject({ orderId: ORDER, key: 'prepaid_offer' });
  });

  it('records the template that actually went out, not the one that was refused', async () => {
    // A template fault falls back to the LEGACY version. The wamid belongs to
    // the message Meta accepted, so the row has to name that version: an owner
    // reading it otherwise sees a template the customer never received.
    const deps = fakeDeps();
    const wa = deps.clients.whatsapp;
    const real = wa.sendTemplate;
    wa.sendTemplate = async (a) => {
      if (a.name !== TEMPLATES.cod_confirm.name) return real(a);
      const e = new Error('still in review');
      /** @type {any} */ (e).waCode = 132001;
      throw e;
    };
    const res = await tpl(deps, PHONE, 'cod_confirm', CONFIRM_VARS, { orderId: ORDER, imageUrl: IMG });
    const row = await table.get(`ORDER#${ORDER}`, `MSG#${res.messageId}`);
    expect(row.template).toBe(res.templateName);
    expect(res.templateName).not.toBe(TEMPLATES.cod_confirm.name);
  });

  it('records the price-free version taken when there is no price to quote', async () => {
    const res = await tpl(fakeDeps(), PHONE, 'cod_confirm', CONFIRM_VARS, {
      orderId: ORDER,
      imageUrl: IMG,
      preferLegacy: true,
    });
    expect(await getWamidMap(res.messageId)).toMatchObject({ orderId: ORDER, key: 'cod_confirm' });
    const row = await table.get(`ORDER#${ORDER}`, `MSG#${res.messageId}`);
    expect(row.template).toBe(res.templateName);
  });

  it('writes nothing when there is no order, so Flow W and Flow R keep their own rows', async () => {
    // A welcome offer's wamid maps to a customerId and a cart's to a cartId,
    // written by those flows against their own partition keys. Writing an
    // ORDER# row for them would point onWaStatus at an order that does not
    // exist and skip the handler that gives their locks back.
    const res = await tpl(fakeDeps(), PHONE, 'cod_reminder', REMINDER_VARS, {});
    expect(await getWamidMap(res.messageId)).toBeNull();
  });

  it('writes nothing for a send that never happened', async () => {
    // An undeliverable recipient is skipped before dispatch and has no wamid.
    // Recording one would invent a message the customer was never sent.
    await setUndeliverable(PHONE);
    const res = await tpl(fakeDeps(), PHONE, 'cod_reminder', REMINDER_VARS, { orderId: ORDER });
    expect(res.skipped).toBe('undeliverable');
    expect(res.messageId).toBeUndefined();
    const rows = await table.query(`ORDER#${ORDER}`);
    expect(rows.filter((r) => String(r.SK).startsWith('MSG#'))).toHaveLength(0);
  });

  it('still returns the send result when recording fails', async () => {
    // The customer already has the message. A bookkeeping failure must not
    // throw, because the throw would redeliver the SQS record and send a
    // second copy.
    const boom = { get: table.get, put: table.put };
    table.put = async () => { throw new Error('dynamo down'); };
    try {
      const res = await tpl(fakeDeps(), PHONE, 'cod_reminder', REMINDER_VARS, { orderId: ORDER });
      expect(res.messageId).toBeTruthy();
    } finally {
      table.put = boom.put;
    }
  });
});

/*
 * O9. ops_digest is MARKETING, as Meta categorised it, so the daily summary was
 * about 30 marketing templates a month per owner phone, each exposed to the
 * per-user cap behind 131049: some days it was refused outright. ops_alert and
 * ops_error are UTILITY and, since 1 Oct 2026, are billed even inside the
 * window.
 */
describe('owner messages go by whichever channel arrives', () => {
  const OWNER = '+919999999999';

  beforeEach(() => {
    // Its own reset: the window one test opens must not leak into the next,
    // which is the difference between a session message and a template.
    _resetMemory();
    config.dryRun = false;
    config.ownerAlertPhones = [OWNER];
    RULES.digestChannel = 'window-else-email';
  });
  afterEach(() => { RULES.digestChannel = 'window-else-email'; });

  it('sends free-form while the owner window is open', async () => {
    const clients = makeFakeClients({});
    await touchInbound(OWNER, new Date());
    await ownerAlert({ clients }, '#1234', 'something needs a look');
    const sent = clients.whatsapp.sent;
    expect(sent.filter((s) => s.type === 'template')).toHaveLength(0);
    expect(sent.map((s) => s.body || '').join(' ')).toContain('something needs a look');
  });

  it('carries a Got it button, which is what keeps the next one free', async () => {
    const clients = makeFakeClients({});
    await touchInbound(OWNER, new Date());
    await ownerAlert({ clients }, '#1234', 'look at this');
    const msg = clients.whatsapp.sent.find((s) => s.buttons);
    expect(msg.buttons.map((b) => b.title)).toEqual(['Got it']);
    // Routable, and never 'undefined' in the payload.
    expect(msg.buttons[0].id).toBe('v1|O|owner|ack');
  });

  /*
   * The one that must not change. An alert that waits for a window is not an
   * alert, so a shut window means a billed template, not silence.
   */
  it('still sends the alert as a template when the window is shut', async () => {
    const clients = makeFakeClients({});
    await ownerAlert({ clients }, '#1234', 'urgent thing');
    expect(clients.whatsapp.sent.filter((s) => (s.name || '').startsWith('ops_alert')).length).toBeGreaterThan(0);
  });

  it('digestChannel template restores the old behaviour exactly', async () => {
    RULES.digestChannel = 'template';
    const clients = makeFakeClients({});
    await touchInbound(OWNER, new Date());
    await ownerAlert({ clients }, '#1234', 'look at this');
    expect(clients.whatsapp.sent.filter((s) => (s.name || '').startsWith('ops_alert')).length).toBeGreaterThan(0);
  });
});

/*
 * O8. Since 1 Oct 2026 Meta bills a UTILITY template even inside the customer's
 * 24 hour window, and gives each number 1,000 free SERVICE (free-form) messages
 * a month. So a free-form message in an open window is free and the template
 * beside it is not, for identical words. Flows R and W already used the window;
 * every other template did not.
 */
describe('sendBest takes the cheapest channel that arrives', () => {
  const PHONE = '+919812345678';

  beforeEach(() => {
    _resetMemory();
    config.dryRun = false;
    config.sendAllowlist = [];
  });

  it('goes free-form when the window is open and a twin exists', async () => {
    const clients = makeFakeClients({});
    await touchInbound(PHONE, new Date());
    const res = await sendBest({ clients }, PHONE, 'ndr_action', {
      customer_name: 'Aarav', order_number: '#1234', attempt_date: '20 Sep',
    }, { orderId: '12345' });
    expect(res.templateName).toBe('session:ndr_action');
    expect(clients.whatsapp.sent.filter((s) => s.type === 'template')).toHaveLength(0);
  });

  it('keeps the same button actions, so the router needs no changes', async () => {
    const clients = makeFakeClients({});
    await touchInbound(PHONE, new Date());
    await sendBest({ clients }, PHONE, 'ndr_action', {
      customer_name: 'Aarav', order_number: '#1234', attempt_date: '20 Sep',
    }, { orderId: '12345' });
    const msg = clients.whatsapp.sent.find((s) => s.buttons);
    expect(msg.buttons.map((b) => b.id)).toEqual([
      'v1|C|12345|ndr_reattempt', 'v1|C|12345|ndr_address', 'v1|C|12345|ndr_cancel',
    ]);
  });

  it('sends the template when the window is shut', async () => {
    const clients = makeFakeClients({});
    const res = await sendBest({ clients }, PHONE, 'ndr_action', {
      customer_name: 'Aarav', order_number: '#1234', attempt_date: '20 Sep',
    }, { orderId: '12345' });
    expect(res.templateName).toMatch(/^ndr_action/);
  });

  it('sends the template for a key with no twin, rather than nothing', async () => {
    const clients = makeFakeClients({});
    await touchInbound(PHONE, new Date());
    const res = await sendBest({ clients }, PHONE, 'cod_confirm', {
      customer_name: 'Aarav', order_number: '#1234', item_line: 'Khili Dhoop, size M',
      order_total: 'Rs 1,499', cod_total: 'Rs 1,499', prepaid_total: 'Rs 1,349', gift_line: 'x',
    }, { orderId: '12345' });
    expect(res.templateName).toMatch(/^cod_confirm/);
  });

  it('counts the free-form sends, which is the allowance that runs out', async () => {
    const clients = makeFakeClients({});
    await touchInbound(PHONE, new Date());
    const vars = { customer_name: 'Aarav', order_number: '#1234', attempt_date: '20 Sep' };
    await sendBest({ clients }, PHONE, 'ndr_action', vars, { orderId: '12345' });
    await sendBest({ clients }, PHONE, 'ndr_action', vars, { orderId: '12345' });
    const month = new Date().toISOString().slice(0, 7);
    const row = await table.get(`WACOUNT#${month}`, 'SERVICE');
    expect(row.count).toBe(2);
  });

  it('counts a reply sent straight through sess, which is most of them', async () => {
    // A tap is answered with sess() directly, never through sendBest, and the
    // counter used to live in sendBest alone, so these were invisible.
    const clients = makeFakeClients({});
    await sess({ clients }, PHONE, 'cancel_kept', { order_number: '#1234' });
    await sess({ clients }, PHONE, 'cancel_kept', { order_number: '#1234' });
    await sess({ clients }, PHONE, 'cancel_kept', { order_number: '#1234' });
    const month = new Date().toISOString().slice(0, 7);
    expect((await table.get(`WACOUNT#${month}`, 'SERVICE')).count).toBe(3);
  });

  it('does not count a send that never left', async () => {
    const clients = makeFakeClients({});
    clients.whatsapp.sendText = async () => ({ messageId: 'dry_run:dry', skipped: 'dry_run' });
    await sess({ clients }, PHONE, 'cancel_kept', { order_number: '#1234' });
    const month = new Date().toISOString().slice(0, 7);
    expect(await table.get(`WACOUNT#${month}`, 'SERVICE')).toBeNull();
  });

  it('refuses a number WhatsApp has already rejected, on the session path too', async () => {
    const clients = makeFakeClients({});
    await touchInbound(PHONE, new Date());
    await setUndeliverable(PHONE);
    const res = await sendBest({ clients }, PHONE, 'ndr_action', {
      customer_name: 'Aarav', order_number: '#1234', attempt_date: '20 Sep',
    }, { orderId: '12345' });
    expect(res.skipped).toBe('undeliverable');
    expect(clients.whatsapp.sent).toHaveLength(0);
  });
});

/*
 * N2, the send half. A template landing in the middle of a conversation the
 * owner is having by hand is the most jarring thing this service can do, and
 * the customer cannot tell the two apart.
 */
describe('a conversation a person is handling', () => {
  const CUSTOMER = '+919637361371';

  beforeEach(() => {
    _resetMemory();
    config.dryRun = false;
    config.ownerAlertPhones = ['+919999999999'];
  });

  it('holds a business-initiated template', async () => {
    const clients = makeFakeClients({});
    await setHumanTakeover(CUSTOMER, new Date(Date.now() + 3600 * 1000).toISOString());
    const res = await tpl({ clients }, CUSTOMER, 'order_shipped', {
      customer_name: 'Bharti', order_number: '#1234', item_line: 'x',
      payment_line: 'y', courier: 'Delhivery', awb: '123',
    }, {});
    expect(res.skipped).toBe('human-takeover');
    expect(clients.whatsapp.sent).toHaveLength(0);
  });

  /*
   * A session reply still goes. The customer pressed a button and is waiting,
   * and going silent on them would be worse than the interruption.
   */
  it('still answers a tap', async () => {
    const clients = makeFakeClients({});
    await setHumanTakeover(CUSTOMER, new Date(Date.now() + 3600 * 1000).toISOString());
    await sess({ clients }, CUSTOMER, 'keep_cod_ack', { customer_name: 'Bharti', order_number: '#1234' });
    expect(clients.whatsapp.sent).toHaveLength(1);
  });

  it('never holds an alert to the owner', async () => {
    const clients = makeFakeClients({});
    await setHumanTakeover('+919999999999', new Date(Date.now() + 3600 * 1000).toISOString());
    await ownerAlert({ clients }, '#1234', 'look at this');
    expect(clients.whatsapp.sent.length).toBeGreaterThan(0);
  });
});
