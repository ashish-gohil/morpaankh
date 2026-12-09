/*
 * clients/shopify.mjs — Admin GraphQL client (same shape as meta-outcomes).
 *
 * Reads are always allowed; writes respect DRY_RUN. The heavy order-edit /
 * payment / discount / metaobject mutations land in Phase 5/6, each validated
 * against the live schema before shipping. Phase 3 provides the primitives the
 * flows share: graphql(), getOrder(), tagsAdd(), and webhook subscription sync.
 */
import { config } from '../config.mjs';
import { deadline, TIMEOUT_MS } from '../lib/timeout.mjs';
import { getSecrets } from '../secrets.mjs';
import { log, metric } from '../log.mjs';
import { withRetry } from '../lib/resilience.mjs';
import { toPaise } from '../lib/money.mjs';
import { istParts } from '../lib/time.mjs';

/**
 * @param {string} query
 * @param {object} [variables]
 * @param {{idempotent?:boolean}} [opts] idempotent only for reads and for
 *        mutations that can be repeated without a second effect. Order edits
 *        and payment marking are NOT idempotent, so they default to false.
 */
/*
 * THE LEAKY BUCKET, READ RATHER THAN GUESSED AT.
 *
 * Shopify's limit is cost-based: a standard plan holds 1,000 points and
 * restores 100 a second, and a throttle is an HTTP 200 carrying a THROTTLED
 * error. This client mapped that to 429 and left it to withRetry, which waits
 * about 300 ms and then 600 ms. A 500-point query needs five SECONDS of
 * refill, so both retries failed, the SQS message failed with it, and it came
 * back 6 minutes later having blocked its order's group throughout. All of that
 * for a limit whose exact refill time is in the response we already had.
 *
 * `extensions.cost` says what the query asked for, what it actually cost, how
 * many points are left and how fast they return. A throttled call NEVER
 * EXECUTED, which is why waiting and retrying is safe even for a mutation.
 *
 * The last reading is kept so the NEXT call can wait before it asks: the P&L
 * pages through months of orders back to back, and arriving to find the bucket
 * empty is cheaper to avoid than to recover from.
 */
let lastThrottle = null;
const COST_WAIT_CAP_MS = 8_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** How long until the bucket holds `need` points. 0 when it already does. */
function refillWaitMs(need, status) {
  const available = Number(status?.currentlyAvailable);
  const rate = Number(status?.restoreRate);
  if (!Number.isFinite(available) || !Number.isFinite(rate) || rate <= 0) return 0;
  if (!Number.isFinite(need) || need <= available) return 0;
  return Math.min(COST_WAIT_CAP_MS, Math.ceil(((need - available) / rate) * 1000) + 250);
}

/** One HTTP attempt. Throws on anything that is not a clean 2xx with data. */
async function attempt(endpoint, token, query, variables, opName) {
  const res = await fetch(endpoint, {
    // Bounded, or a hung Shopify holds the worker to its 60 s limit and the
    // SQS message blocks its order's group for 6 minutes. See lib/timeout.
    ...deadline(TIMEOUT_MS.shopify),
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    const e = new Error(`Shopify non-JSON (HTTP ${res.status}): ${text.slice(0, 300)}`);
    e.status = res.status;
    throw e;
  }

  const cost = json.extensions?.cost;
  if (cost?.throttleStatus) {
    lastThrottle = {
      status: cost.throttleStatus,
      lastCost: Number(cost.requestedQueryCost) || Number(cost.actualQueryCost) || 0,
    };
  }
  /*
   * A query costing more than a fifth of the whole bucket is worth naming: it
   * is the shape that throttles the one after it, and without the operation
   * name there is nothing to go and look at.
   */
  if (Number(cost?.actualQueryCost) > 200) {
    log.info('shopify: expensive query', {
      opName,
      actualQueryCost: cost.actualQueryCost,
      available: cost.throttleStatus?.currentlyAvailable,
    });
  }

  if (json.errors) {
    const e = new Error(`Shopify GraphQL errors: ${JSON.stringify(json.errors)}`);
    // Shopify answers a rate limit with HTTP 200 and a THROTTLED error, so it
    // has to be mapped by hand or it would never be retried.
    if (JSON.stringify(json.errors).includes('THROTTLED')) {
      e.status = 429;
      e.throttled = true;
      e.need = Number(cost?.requestedQueryCost) || 0;
      e.throttleStatus = cost?.throttleStatus;
    }
    e.status = e.status || res.status;
    throw e;
  }
  /*
   * A non-2xx whose body still parses as JSON used to fall straight through
   * here and return `undefined`, so a 503 from Shopify looked exactly like
   * "this order does not exist" to every caller. Check the status.
   */
  if (!res.ok) {
    const e = new Error(`Shopify HTTP ${res.status}: ${text.slice(0, 200)}`);
    e.status = res.status;
    throw e;
  }
  return json.data;
}

async function graphql(query, variables = {}, { idempotent = false } = {}) {
  const s = await getSecrets();
  const endpoint = `https://${config.shopDomain}/admin/api/${config.shopifyApiVersion}/graphql.json`;
  /*
   * The operation name, for the cost log. Read out of the document rather than
   * passed in, so every caller gets it without being changed.
   */
  const opName = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] || 'anonymous';

  /*
   * PRE-WAIT. The last call told us how much the bucket held and how fast it
   * refills, and roughly what a query here costs. The P&L pages through months
   * of orders back to back, so arriving to find the bucket empty is cheaper to
   * avoid than to recover from.
   */
  if (lastThrottle?.lastCost) {
    const wait = refillWaitMs(lastThrottle.lastCost, lastThrottle.status);
    if (wait) {
      log.info('shopify: waiting for the cost bucket before asking', { opName, waitMs: wait });
      await sleep(wait);
    }
  }

  return withRetry(
    'shopify.graphql',
    async () => {
      try {
        return await attempt(endpoint, s.shopifyAdminToken, query, variables, opName);
      } catch (e) {
        if (!e.throttled) throw e;
        /*
         * WAIT FOR EXACTLY AS LONG AS THE BUCKET NEEDS, ONCE, HERE.
         *
         * A throttled call NEVER EXECUTED, which is why waiting and retrying is
         * safe even for a mutation, and why this can live in the client rather
         * than being each caller's decision. withRetry's 300 ms then 600 ms is
         * not a fraction of the five seconds a 500-point query needs, so both
         * its attempts failed and the message came back 6 minutes later having
         * blocked its order's group throughout.
         */
        const need = e.need || lastThrottle?.lastCost || 0;
        const wait = refillWaitMs(need, e.throttleStatus || lastThrottle?.status) || 1_000;
        log.warn('shopify: throttled, waiting for the bucket to refill', { opName, waitMs: wait, need });
        metric('ShopifyThrottleWait', 1);
        await sleep(wait);
        // Once. Still throttled after a measured wait is a real problem and
        // belongs to withRetry's 429 handling, not to another wait here.
        return attempt(endpoint, s.shopifyAdminToken, query, variables, opName);
      }
    },
    { idempotent },
  );
}

// Fields the flows + classifier need. Validated against the live schema at Phase 5.
const ORDER_FIELDS = `
  id
  name
  note
  tags
  test
  createdAt
  cancelledAt
  displayFinancialStatus
  paymentGatewayNames
  discountCodes
  netPaymentSet { shopMoney { amount currencyCode } }
  currentTotalPriceSet { shopMoney { amount currencyCode } }
  totalPriceSet { shopMoney { amount currencyCode } }
  customAttributes { key value }
  customer { id firstName }
  shippingAddress { zip city }
  shippingLines(first: 10) { nodes { title originalPriceSet { shopMoney { amount } } } }
  fulfillments(first: 10) { status displayStatus createdAt trackingInfo { number company } }
  lineItems(first: 50) { nodes {
    id title quantity currentQuantity variantTitle
    product { id handle }
    variant { id selectedOptions { name value } }
    image { url width height }
    originalUnitPriceSet { shopMoney { amount } }
    discountAllocations { allocatedAmountSet { shopMoney { amount } } }
  } }
`;

async function getOrder(numericOrGid) {
  const id = String(numericOrGid).startsWith('gid://') ? numericOrGid : `gid://shopify/Order/${numericOrGid}`;
  const data = await graphql(`query GetOrder($id: ID!){ order(id:$id){ ${ORDER_FIELDS} } }`, { id }, { idempotent: true });
  return data.order;
}

/**
 * Find an order by the number a human reads off the admin ("#1214" or "1214").
 *
 * The owner knows an order by that number and by nothing else, so the owner
 * command has to start there. `name:#1214` is a search, not a lookup: it can
 * return a near miss, so the exact name is re-checked against what comes back
 * rather than trusting the first row.
 */
async function getOrderByName(name) {
  const num = String(name || '').trim().replace(/^#/, '');
  if (!/^\d+$/.test(num)) return null;
  const data = await graphql(
    `query OrderByName($q: String!){ orders(first: 5, query: $q, sortKey: CREATED_AT, reverse: true){ nodes { ${ORDER_FIELDS} } } }`,
    { q: `name:#${num}` },
    { idempotent: true },
  );
  return (data.orders?.nodes || []).find((o) => String(o.name).replace(/^#/, '') === num) || null;
}

/*
 * The consignee details a courier booking needs, read on their own.
 *
 * These fields are NOT in ORDER_FIELDS and must not be added to it. That
 * fragment is on the hot path of every flow, every poll and every reconcile
 * pass, and all of this is protected customer data: widening the shared query
 * would put a customer's name, street address and phone into the response of
 * every order read the service makes, including the ones that only wanted a
 * status. This asks for it once, at the only moment it is needed.
 *
 * Shopify returns `null` for these fields (rather than failing) when the app
 * has no approved protected-customer-data access, which is indistinguishable
 * from a genuinely empty address unless you look at `userErrors`. The caller
 * has to treat "no address1" as "stop and say what is missing", and
 * `scopeProblem` is set when the response carries the access error so the
 * owner is told that instead of hunting for a typo in the address.
 */
async function getShippingDetails(numericOrGid) {
  const id = String(numericOrGid).startsWith('gid://') ? numericOrGid : `gid://shopify/Order/${numericOrGid}`;
  const query = `query ShippingDetails($id: ID!){
    order(id:$id){
      id
      name
      phone
      shippingAddress {
        name firstName lastName
        address1 address2
        city province provinceCode
        zip country countryCodeV2
        phone
      }
      customer { id defaultPhoneNumber { phoneNumber } }
      lineItems(first: 50) { nodes {
        id
        sku
        quantity
        currentQuantity
        variant { id sku }
      } }
    }
  }`;
  let data;
  try {
    data = await graphql(query, { id }, { idempotent: true });
  } catch (e) {
    /*
     * An app without protected-customer-data approval gets an ACCESS_DENIED
     * style error for the whole query, not a null field, so the throw has to be
     * caught here or the owner sees a raw GraphQL error.
     */
    if (/access denied|not approved|protected customer data|unauthorized/i.test(e.message || '')) {
      return { scopeProblem: true, error: e.message, address: null, lines: [] };
    }
    throw e;
  }
  const o = data.order;
  if (!o) return null;
  const a = o.shippingAddress || null;
  return {
    scopeProblem: false,
    orderName: o.name,
    address: a
      ? {
          name: a.name || [a.firstName, a.lastName].filter(Boolean).join(' '),
          address1: a.address1 || '',
          address2: a.address2 || '',
          city: a.city || '',
          state: a.province || a.provinceCode || '',
          pin: a.zip || '',
          country: a.country || a.countryCodeV2 || 'India',
          phone: a.phone || o.phone || o.customer?.defaultPhoneNumber?.phoneNumber || '',
        }
      : null,
    lines: (o.lineItems?.nodes || []).map((l) => ({
      id: l.id,
      sku: l.sku || l.variant?.sku || '',
      quantity: l.quantity,
      currentQuantity: l.currentQuantity,
      variantId: l.variant?.id || null,
    })),
  };
}

/*
 * Every phone field an order carries, and nothing else.
 *
 * Its own query on purpose. ORDER_FIELDS is on the hot path of every flow,
 * every poll and every reconcile pass, and a phone number is protected
 * customer data: widening the shared fragment would put one into the response
 * of every order read the service makes, including the ones that only wanted a
 * status. This is called ONLY when the order has no COD King OTP number, which
 * is about one order in seven.
 *
 * Returns nulls rather than throwing when the app has no protected-customer-data
 * approval, for the same reason getShippingDetails does: the caller's answer to
 * "no number" is already a reason code, not an error.
 */
async function getOrderPhones(numericOrGid) {
  const id = String(numericOrGid).startsWith('gid://') ? numericOrGid : `gid://shopify/Order/${numericOrGid}`;
  const query = `query OrderPhones($id: ID!){
    order(id:$id){
      id
      phone
      shippingAddress { phone }
      billingAddress { phone }
      customer { id defaultPhoneNumber { phoneNumber } }
    }
  }`;
  let data;
  try {
    data = await graphql(query, { id }, { idempotent: true });
  } catch (e) {
    if (/access denied|not approved|protected customer data|unauthorized/i.test(e.message || '')) {
      return { scopeProblem: true, order: null, shipping: null, billing: null, customer: null };
    }
    throw e;
  }
  const o = data.order;
  if (!o) return null;
  return {
    scopeProblem: false,
    order: o.phone || null,
    shipping: o.shippingAddress?.phone || null,
    billing: o.billingAddress?.phone || null,
    customer: o.customer?.defaultPhoneNumber?.phoneNumber || null,
  };
}

/** Orders updated on/after sinceISO (id + createdAt + tags). Used by digest + reconcile. */
async function ordersUpdatedSince(sinceISO) {
  const out = [];
  let cursor = null;
  for (;;) {
    const data = await graphql(
      `query Iter($q: String!, $after: String){
         orders(first: 100, after: $after, query: $q, sortKey: UPDATED_AT){
           edges { cursor node { id createdAt tags } } pageInfo { hasNextPage endCursor }
         } }`,
      { q: `updated_at:>='${sinceISO}'`, after: cursor },
      { idempotent: true },
    );
    for (const e of data.orders.edges) out.push(e.node);
    if (!data.orders.pageInfo.hasNextPage) break;
    cursor = data.orders.pageInfo.endCursor;
  }
  return out;
}

async function tagsAdd(orderGid, tags) {
  if (config.dryRun) {
    log.info('shopify tagsAdd skipped (dry_run)', { orderGid, tags });
    return { skipped: 'dry_run' };
  }
  const data = await graphql(
    `mutation Add($id: ID!, $tags: [String!]!){ tagsAdd(id:$id, tags:$tags){ userErrors{ field message } } }`,
    { id: orderGid, tags },
  );
  const errs = data.tagsAdd.userErrors;
  if (errs.length) throw new Error(`tagsAdd errors: ${JSON.stringify(errs)}`);
  return { ok: true };
}

// ---- webhook subscription sync (used by scripts/shopify-webhooks-sync) -------
const TOPICS = [
  'ORDERS_CREATE',
  'ORDERS_UPDATED',
  'ORDERS_CANCELLED',
  'FULFILLMENTS_CREATE',
  'FULFILLMENTS_UPDATE',
  'FULFILLMENT_EVENTS_CREATE',
  /*
   * Flow R's source of record for a shopper who passed COD King's OTP.
   * Shopify stamps the cart's attributes onto the checkout, so
   * _otpVerifiedPhoneNumber reaches us signed and server to server, whoever
   * wrote it and from whichever frame, and long before Shopify decides to FILE
   * that checkout as abandoned. Both topics: create is the first sighting and
   * update is what keeps "last seen holding this bag" honest.
   */
  'CHECKOUTS_CREATE',
  'CHECKOUTS_UPDATE',
];

async function ensureWebhooks({ dryRun = true } = {}) {
  const callbackUrl = `${config.publicBaseUrl}/webhooks/shopify`;
  const existing = await graphql(
    `{ webhookSubscriptions(first:100){ edges{ node{ id topic endpoint{ __typename ... on WebhookHttpEndpoint{ callbackUrl } } } } } }`,
  );
  const nodes = existing.webhookSubscriptions.edges.map((e) => e.node);
  const results = [];
  for (const topic of TOPICS) {
    const match = nodes.find((w) => w.topic === topic && w.endpoint?.callbackUrl === callbackUrl);
    if (match) {
      results.push({ topic, status: 'exists' });
      continue;
    }
    if (dryRun) {
      results.push({ topic, status: 'would-create', callbackUrl });
      continue;
    }
    const data = await graphql(
      `mutation Sub($topic: WebhookSubscriptionTopic!, $url: String!){
         webhookSubscriptionCreate(topic:$topic, webhookSubscription:{ uri:$url, format:JSON }){
           userErrors{ field message } webhookSubscription{ id }
         } }`,
      { topic, url: callbackUrl },
    );
    const errs = data.webhookSubscriptionCreate.userErrors;
    results.push(errs.length ? { topic, status: 'error', errors: errs } : { topic, status: 'created' });
  }
  return results;
}

async function orderCancel(orderGid, { reason = 'CUSTOMER', staffNote = '' } = {}) {
  if (config.dryRun) {
    log.info('shopify orderCancel skipped (dry_run)', { orderGid, reason });
    return { skipped: 'dry_run' };
  }
  // COD has nothing captured, so no refund is issued (the deprecated `refund`
  // arg is omitted). Validated against the live schema before go-live.
  const data = await graphql(
    `mutation Cancel($orderId: ID!, $reason: OrderCancelReason!, $staffNote: String) {
       orderCancel(orderId: $orderId, reason: $reason, restock: true, notifyCustomer: false, staffNote: $staffNote) {
         orderCancelUserErrors { field message }
       }
     }`,
    { orderId: orderGid, reason, staffNote },
  );
  const errs = data.orderCancel?.orderCancelUserErrors || [];
  if (errs.length) throw new Error(`orderCancel errors: ${JSON.stringify(errs)}`);
  return { ok: true };
}

async function metafieldsSet(metafields) {
  if (config.dryRun) {
    log.info('shopify metafieldsSet skipped (dry_run)', { count: metafields.length });
    return { skipped: 'dry_run' };
  }
  const data = await graphql(
    `mutation Set($mf: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $mf) { userErrors { field message } } }`,
    { mf: metafields },
  );
  const errs = data.metafieldsSet?.userErrors || [];
  if (errs.length) throw new Error(`metafieldsSet errors: ${JSON.stringify(errs)}`);
  return { ok: true };
}

/**
 * COD -> prepaid Shopify accounting (spec section 7 step 8c-8f).
 *
 * The exact mutation sequence + payment-record method (orderMarkAsPaid vs
 * orderCreateManualPayment) MUST be chosen by TESTING on a real test order
 * first (DECISIONS C3). Until that verification is done and CONVERSION_VERIFIED
 * is set, the live path refuses to run so no half-verified money mutation ever
 * touches a real order. DRY_RUN returns the plan for the fixture replay.
 */
async function convertToPrepaid({ order, amounts, paymentId, linkId }) {
  const plan = {
    orderId: order.numericId,
    removeShippingLine: 'Cash on Delivery',
    addShippingLine: 'Standard @ 0',
    discountPaise: amounts.discountPaise,
    codFeeRemovedPaise: amounts.codFeePaise,
    expectedNewTotalPaise: amounts.newTotalPaise,
    paymentId,
    linkId,
    method: 'order_edit',
  };
  if (config.dryRun) {
    log.info('convertToPrepaid plan (dry_run)', plan);
    return { ...plan, applied: false, method: 'dry_run' };
  }
  if (process.env.CONVERSION_VERIFIED !== 'true') {
    throw new Error(
      'prepaid conversion not verified on a test order yet. Run the Phase 5 test-order verification ' +
        '(pick the working order-edit + payment-record option, confirm outstanding == amount paid), ' +
        'author the sequence here, then set CONVERSION_VERIFIED=true. See DECISIONS C3.',
    );
  }
  // Sequence verified by hand on real order #1150 (2026-09-23): outstanding went
  // 1199 -> 1149 (COD fee line removed) -> 1049 (Rs 100 line discount), matching
  // the Razorpay capture to the paisa.
  const begun = await graphql(
    `mutation Begin($id: ID!){
       orderEditBegin(id:$id){
         calculatedOrder{
           id
           totalPriceSet{ shopMoney{ amount } }
           lineItems(first:50){ nodes{ id quantity editableQuantity restockable originalUnitPriceSet{ shopMoney{ amount } } } }
           shippingLines{ id title }
         }
         userErrors{ field message }
       }
     }`,
    { id: order.gid },
  );
  const beginErrs = begun.orderEditBegin?.userErrors || [];
  if (beginErrs.length) throw new Error(`orderEditBegin: ${JSON.stringify(beginErrs)}`);
  const calc = begun.orderEditBegin.calculatedOrder;

  const paiseOf = (c) => Math.round(Number(c?.totalPriceSet?.shopMoney?.amount || 0) * 100);
  // The staged total, kept current by every step below. It is what the
  // pre-commit check reads, and on the CalculatedOrder it really does move
  // with the edit (on the Order type the same field name is a pre-edit
  // snapshot that does not: see changeLineItemVariant).
  let stagedPaise = paiseOf(calc);
  /*
   * A FULFILLED LINE CANNOT TAKE THE PREPAID DISCOUNT. Order #1258, 2026-11-18,
   * paid after pickup: Shopify reports editableQuantity 0 on a fulfilled line,
   * so the remove-and-re-add below left the old line in place and stacked a
   * second copy (staged Rs 2,148 against Rs 1,049 paid); a discount cannot be
   * added to a line that already has one ("The order has a discount which
   * prevents applying additional discounts"), and an automatic discount cannot
   * be removed. The guard caught it, but nothing could ever pass it.
   *
   * The owner's rule for that case: the COD fee comes off, and the order is
   * marked PAID IN FULL, so it reads prepaid everywhere. Shopify's total then
   * sits above the Razorpay capture by the saving it could not apply; that gap
   * is returned, written in the staff note, and stored with the conversion, so
   * the real figure is never lost.
   */
  let lineLocked = false;

  if (amounts.discountPaise > 0) {
    /*
     * WHICH LINE CARRIES THE PREPAID DISCOUNT.
     *
     * Picked from the ORDER and not from the calculated order, because only
     * the order knows what each line is already discounted by, and that
     * decides which of the two routes below is even possible.
     * CalculatedLineItem cannot answer it: its calculatedDiscountAllocations
     * additionally needs read_returns, which this app does not hold.
     *
     * A removed line stays on the order at currentQuantity 0 with its original
     * price intact and sorts first on a tie, so normalizeOrder's live-line
     * filter matters here. On #1182 both lines are the same price, and the
     * top-priced pick would otherwise have discounted the garment the customer
     * is not getting.
     */
    const top = (order.lineItems || [])
      .slice()
      .sort((a, b) => (b.unitPaise || 0) - (a.unitPaise || 0))[0];
    if (!top) throw new Error('convertToPrepaid: no line item to discount');
    // The calculated twin is LOOKED UP by the shared numeric suffix rather
    // than built by swapping the gid prefix: a lookup survives Shopify
    // changing the shape, a reconstruction sends a plausible id that names
    // nothing. Same technique as changeLineItemVariant.
    const suffix = String(top.id).split('/').pop();
    const calcTop = (calc.lineItems?.nodes || []).find((l) => String(l.id).split('/').pop() === suffix);
    if (!calcTop) {
      throw new Error(`convertToPrepaid: no calculated line matches ${top.id}; nothing was changed`);
    }
    lineLocked = calcTop.editableQuantity != null && calcTop.editableQuantity < (calcTop.quantity || 1);

    const addDiscount = async (lineItemId, paise, description) => {
      const r = await graphql(
        `mutation Disc($id: ID!, $lineItemId: ID!, $discount: OrderEditAppliedDiscountInput!){
           orderEditAddLineItemDiscount(id:$id, lineItemId:$lineItemId, discount:$discount){
             calculatedOrder{ totalPriceSet{ shopMoney{ amount } } }
             userErrors{ field message }
           }
         }`,
        {
          id: calc.id,
          lineItemId,
          discount: { description, fixedValue: { amount: (paise / 100).toFixed(2), currencyCode: 'INR' } },
        },
      );
      const e = r.orderEditAddLineItemDiscount?.userErrors || [];
      if (e.length) throw new Error(`orderEditAddLineItemDiscount: ${JSON.stringify(e)}`);
      stagedPaise = paiseOf(r.orderEditAddLineItemDiscount?.calculatedOrder) || stagedPaise;
    };

    if (lineLocked) {
      plan.method = 'cod_fee_only_fulfilled';
    } else if (!top.discountPaise) {
      await addDiscount(calcTop.id, amounts.discountPaise, 'Prepaid offer');
    } else {
      /*
       * THE LINE ALREADY HAS A DISCOUNT, so Shopify will not take another one:
       * "The order has a discount which prevents applying additional discounts
       * to this line item." There is no way to edit the one that is in the way
       * either. orderEditUpdateDiscount only touches a MANUAL line-level
       * discount, and the blocking discount is Shopify's own order-level
       * application, which the edit session cannot even see: CalculatedOrder
       * exposes addedDiscountApplications, meaning the ones added by THIS edit,
       * and has no field for the ones already on the order.
       *
       * IT COST A REAL PAYMENT. On #1252 (2026-11-13) a Rs 150 automatic
       * discount made the offer quote Rs 2,249 against a Rs 2,399 order. The
       * customer paid, this mutation was refused five times, and the record
       * dead-lettered: money in Razorpay, Shopify still PENDING at Rs 2,399,
       * the waybill still saying collect cash.
       *
       * So the line is re-added instead. A line added during an edit carries
       * no allocation, Shopify takes a discount on it, and the two discounts
       * become one: the share the line already had plus the prepaid discount.
       * The order then totals exactly what the customer paid, with the
       * difference showing as a discount rather than as money we never took.
       *
       * Automatic discounts are NOT re-run on an order edit, which is what
       * makes the arithmetic hold. Verified on #1252 end to end before this
       * was written: 2399 -> 50 (line removed) -> 2549 (re-added at 2499) ->
       * 2299 (Rs 250 discount) -> 2249 (COD line removed), against Rs 2,249
       * captured. The pre-commit check below is what enforces it from here on.
       *
       * restock, then re-add the same variant: the two cancel out, so
       * inventory ends where it started. Without the restock the garment the
       * customer IS getting would be counted out of stock twice.
       */
      if (!top.variantGid) {
        throw new Error(
          `convertToPrepaid: ${top.title || top.id} is discounted and has no variant to re-add, ` +
            'so the prepaid discount cannot be applied; nothing was changed',
        );
      }
      const removed = await graphql(
        `mutation Rm($id: ID!, $lineItemId: ID!, $restock: Boolean){
           orderEditSetQuantity(id:$id, lineItemId:$lineItemId, quantity:0, restock:$restock){
             calculatedOrder{ totalPriceSet{ shopMoney{ amount } } }
             userErrors{ field message }
           }
         }`,
        { id: calc.id, lineItemId: calcTop.id, restock: calcTop.restockable !== false },
      );
      const rmErrs = removed.orderEditSetQuantity?.userErrors || [];
      if (rmErrs.length) throw new Error(`orderEditSetQuantity: ${JSON.stringify(rmErrs)}`);

      const added = await graphql(
        `mutation Add($id: ID!, $variantId: ID!, $quantity: Int!){
           orderEditAddVariant(id:$id, variantId:$variantId, quantity:$quantity, allowDuplicates:true){
             calculatedLineItem{ id }
             calculatedOrder{ totalPriceSet{ shopMoney{ amount } } }
             userErrors{ field message }
           }
         }`,
        { id: calc.id, variantId: top.variantGid, quantity: top.quantity || 1 },
      );
      const addErrs = added.orderEditAddVariant?.userErrors || [];
      if (addErrs.length) throw new Error(`orderEditAddVariant: ${JSON.stringify(addErrs)}`);
      const newLineId = added.orderEditAddVariant?.calculatedLineItem?.id;
      if (!newLineId) throw new Error('convertToPrepaid: the re-added line came back without an id');
      stagedPaise = paiseOf(added.orderEditAddVariant?.calculatedOrder) || stagedPaise;

      await addDiscount(
        newLineId,
        top.discountPaise + amounts.discountPaise,
        `Discount carried over plus prepaid offer`,
      );
      plan.method = 'order_edit_line_replaced';
      plan.carriedDiscountPaise = top.discountPaise;
    }
  }

  /*
   * THE COD FEE LINE GOES LAST, because that is the order the whole sequence
   * was verified in on #1252: 2399 -> 50 (line removed) -> 2549 (re-added) ->
   * 2299 (discount) -> 2249 (this). The sum does not care, but an intermediate
   * state Shopify refuses would, and this is the one that was actually run.
   */
  const codLine = (calc.shippingLines || []).find((sl) => /cash on delivery/i.test(sl.title || ''));
  if (codLine) {
    const r = await graphql(
      `mutation RmShip($id: ID!, $lineId: ID!){
         orderEditRemoveShippingLine(id:$id, shippingLineId:$lineId){
           calculatedOrder{ totalPriceSet{ shopMoney{ amount } } }
           userErrors{ field message }
         }
       }`,
      { id: calc.id, lineId: codLine.id },
    );
    const e = r.orderEditRemoveShippingLine?.userErrors || [];
    if (e.length) throw new Error(`orderEditRemoveShippingLine: ${JSON.stringify(e)}`);
    stagedPaise = paiseOf(r.orderEditRemoveShippingLine?.calculatedOrder) || stagedPaise;
  }

  /*
   * THE CHECK THAT HAS TO HAPPEN BEFORE THE COMMIT.
   *
   * An order edit cannot be rolled back, and the next call settles the whole
   * outstanding, so the only safe place to find out that the arithmetic did
   * not land is while nothing has been applied. The check further down reads
   * the same number after the commit and says "reconcile by hand", which is a
   * worse place to learn it: the order is edited and the money is not
   * recorded.
   *
   * It catches the one thing the sequence above cannot control: the variant's
   * price moving between the order and the re-add, which would silently change
   * what the customer owes.
   */
  // Locked: the only staged change is the fee, so the total is known short of
  // the saving; the gap is reported below rather than refused.
  if (!lineLocked && stagedPaise !== amounts.newTotalPaise) {
    throw new Error(
      `convertToPrepaid: the staged edit totals ${stagedPaise} but the customer paid ` +
        `${amounts.newTotalPaise}; NOTHING was committed and nothing was marked paid`,
    );
  }

  const committed = await graphql(
    `mutation Commit($id: ID!, $note: String){
       orderEditCommit(id:$id, notifyCustomer:false, staffNote:$note){
         order{ id totalOutstandingSet{ shopMoney{ amount } } }
         userErrors{ field message }
       }
     }`,
    {
      id: calc.id,
      note:
        `WhatsApp prepaid conversion, razorpay ${paymentId || '(no payment id)'}` +
        (lineLocked
          ? `. Paid ${(amounts.newTotalPaise / 100).toFixed(2)} on Razorpay; the item was already fulfilled, so the ` +
            `${(amounts.discountPaise / 100).toFixed(2)} prepaid saving could not be applied in Shopify and the order is marked paid in full`
          : ''),
    },
  );
  const commitErrs = committed.orderEditCommit?.userErrors || [];
  if (commitErrs.length) throw new Error(`orderEditCommit: ${JSON.stringify(commitErrs)}`);

  // HARD CHECK before recording money: what is still owed must equal what was
  // captured. orderMarkAsPaid settles the WHOLE outstanding, so a mismatch here
  // would record the wrong amount against a real customer order.
  const outstandingPaise = Math.round(
    Number(committed.orderEditCommit.order.totalOutstandingSet.shopMoney.amount) * 100,
  );
  // Locked lines are marked paid above the capture, but ONLY by the one saving
  // that could not be applied: anything else (a line added, a price changed)
  // is a real mismatch and must not be settled in full.
  const expectedOutstanding = amounts.newTotalPaise + (lineLocked ? amounts.discountPaise : 0);
  if (outstandingPaise !== expectedOutstanding) {
    throw new Error(
      `convertToPrepaid: outstanding ${outstandingPaise} != expected ${expectedOutstanding} after edit; ` +
        'order edited but NOT marked paid, reconcile by hand',
    );
  }

  const paid = await graphql(
    `mutation MarkPaid($input: OrderMarkAsPaidInput!){
       orderMarkAsPaid(input:$input){
         order{ id displayFinancialStatus netPaymentSet{ shopMoney{ amount } } }
         userErrors{ field message }
       }
     }`,
    { input: { id: order.gid } },
  );
  const paidErrs = paid.orderMarkAsPaid?.userErrors || [];
  if (paidErrs.length) throw new Error(`orderMarkAsPaid: ${JSON.stringify(paidErrs)}`);

  return {
    ...plan,
    applied: true,
    outstandingPaise,
    // Shopify recorded more than Razorpay captured by this much (locked lines only).
    shopifyOverPaise: outstandingPaise - amounts.newTotalPaise,
    financialStatus: paid.orderMarkAsPaid.order.displayFinancialStatus,
  };
}

/**
 * Swap one line item onto another variant of the SAME product. Nothing else.
 *
 * NOT IDEMPOTENT: it removes a line and adds a line. The caller wraps it in
 * runOnce keyed by line AND target variant, and FIFO per-order serialization
 * keeps two taps from interleaving.
 *
 * The invariant check before the commit is the real guard, because an order
 * edit cannot be rolled back afterwards. It asserts on the CALCULATED order,
 * where totalPriceSet reflects the staged changes. Note the trap: on the Order
 * type the same field name is a pre-edit SNAPSHOT that does not move when a
 * line is removed (order #1182 reads totalPrice 2548.00 against
 * currentTotalPrice 1299.00), so asserting there would pass no matter what the
 * edit did. Same field name, opposite meaning.
 */
async function changeLineItemVariant({
  order,
  lineItemId,
  newVariantId,
  carryDiscountPaise = 0,
  staffNote,
  /*
   * What the order owed BEFORE this edit, in paise. Defaults to the order
   * total, which is right for an unpaid COD order and wrong for a prepaid one:
   * see the comment at the drift check below. The caller knows which.
   */
  expectedOutstandingPaise,
}) {
  const plan = { orderId: order.numericId, lineItemId, newVariantId };
  if (config.dryRun) {
    log.info('changeLineItemVariant plan (dry_run)', plan);
    return { ...plan, applied: false, method: 'dry_run' };
  }

  // The invariant fields. There is no root `calculatedOrder(id:)` query - that
  // field does not exist on QueryRoot - so the staged state is read from each
  // mutation's OWN response instead. The discount comes in as an argument,
  // read off the Order type by the caller: CalculatedLineItem's
  // calculatedDiscountAllocations additionally requires read_returns, which
  // this app does not hold.
  const CALC = `
    id
    totalPriceSet{ shopMoney{ amount } }
    shippingLines{ id title }
    lineItems(first:50){ nodes{ id quantity restockable variant{ id } } }
    addedLineItems(first:50){ nodes{ id quantity variant{ id } } }`;
  /*
   * addedLineItems IS PART OF THE COUNT. A staged addition does NOT appear in
   * calculatedOrder.lineItems, which only holds the order's original lines, so
   * counting lineItems alone saw the swap as "one line became zero" and the
   * invariant refused to commit EVERY time. The unit tests could not catch
   * that: it is a fact about Shopify's response shape, and only the first live
   * run on a throwaway order exposed it.
   */
  const snapshot = (c) => ({
    total: c.totalPriceSet.shopMoney.amount,
    lines:
      (c.lineItems?.nodes || []).filter((l) => (l.quantity ?? 0) > 0).length +
      (c.addedLineItems?.nodes || []).filter((l) => (l.quantity ?? 0) > 0).length,
    shipping: (c.shippingLines || []).map((sl) => `${sl.id}:${sl.title}`).sort().join('|'),
  });

  const begun = await graphql(
    `mutation Begin($id: ID!){ orderEditBegin(id:$id){ calculatedOrder{ ${CALC} } userErrors{ field message } } }`,
    { id: order.gid },
  );
  const beginErrs = begun.orderEditBegin?.userErrors || [];
  if (beginErrs.length) throw new Error(`orderEditBegin: ${JSON.stringify(beginErrs)}`);
  const calc = begun.orderEditBegin.calculatedOrder;
  const before = snapshot(calc);

  /*
   * orderEditSetQuantity wants the CALCULATED line item id, not the order's
   * line item id. Passing the order's id straight through is rejected with
   * "Invalid id ... RESOURCE_NOT_FOUND", which is exactly what the first live
   * attempt did. The two ids share a numeric suffix
   * (gid://shopify/LineItem/371675... <-> gid://shopify/CalculatedLineItem/371675...)
   * so the calculated line is LOOKED UP by that suffix rather than built by
   * swapping the prefix: a lookup survives Shopify changing the shape, and a
   * reconstruction would send a plausible id that silently names nothing.
   */
  const suffix = String(lineItemId).split('/').pop();
  const calcLine =
    (calc.lineItems?.nodes || []).find((l) => String(l.id).split('/').pop() === suffix) || null;
  if (!calcLine) {
    throw new Error(`changeLineItemVariant: no calculated line matches ${lineItemId}; nothing was changed`);
  }

  // Redelivery: the target is already on the order, so a previous attempt got
  // through. Nothing to do, and nothing to undo.
  const already = (calc.lineItems?.nodes || []).some(
    (l) => (l.quantity ?? 0) > 0 && l.variant?.id === newVariantId,
  );
  if (already) {
    log.info('changeLineItemVariant: target already on the order, treating as done', plan);
    return { ...plan, applied: true, method: 'already_applied' };
  }

  // restock returns the garment they are NOT taking to sellable stock. Without
  // it every swap quietly loses a unit of inventory. It is asked for only when
  // Shopify says the line is restockable, so a line that cannot be restocked
  // degrades to a plain removal instead of failing the whole change.
  const removed = await graphql(
    `mutation Rm($id: ID!, $lineItemId: ID!, $restock: Boolean){
       orderEditSetQuantity(id:$id, lineItemId:$lineItemId, quantity:0, restock:$restock){ userErrors{ field message } }
     }`,
    { id: calc.id, lineItemId: calcLine.id, restock: calcLine.restockable !== false },
  );
  const rmErrs = removed.orderEditSetQuantity?.userErrors || [];
  if (rmErrs.length) throw new Error(`orderEditSetQuantity: ${JSON.stringify(rmErrs)}`);

  const added = await graphql(
    `mutation Add($id: ID!, $variantId: ID!){
       orderEditAddVariant(id:$id, variantId:$variantId, quantity:1, allowDuplicates:true){
         calculatedLineItem{ id }
         calculatedOrder{ ${CALC} }
         userErrors{ field message }
       }
     }`,
    { id: calc.id, variantId: newVariantId },
  );
  const addErrs = added.orderEditAddVariant?.userErrors || [];
  if (addErrs.length) throw new Error(`orderEditAddVariant: ${JSON.stringify(addErrs)}`);
  const newLineId = added.orderEditAddVariant?.calculatedLineItem?.id;
  let latest = added.orderEditAddVariant.calculatedOrder;

  // Carry the old line's discount across. 9 of the last 15 orders had one, so
  // this is the normal case: without it a customer loses their discount by
  // changing size. A fixed amount is expressed by SETTING fixedValue; there is
  // no valueType enum on OrderEditAppliedDiscountInput.
  if (carryDiscountPaise > 0 && newLineId) {
    const disc = await graphql(
      `mutation Disc($id: ID!, $lineItemId: ID!, $discount: OrderEditAppliedDiscountInput!){
         orderEditAddLineItemDiscount(id:$id, lineItemId:$lineItemId, discount:$discount){
           calculatedOrder{ ${CALC} }
           userErrors{ field message }
         }
       }`,
      {
        id: calc.id,
        lineItemId: newLineId,
        discount: {
          description: 'Carried over on a size or colour change',
          fixedValue: { amount: (carryDiscountPaise / 100).toFixed(2), currencyCode: 'INR' },
        },
      },
    );
    const dErrs = disc.orderEditAddLineItemDiscount?.userErrors || [];
    if (dErrs.length) throw new Error(`orderEditAddLineItemDiscount: ${JSON.stringify(dErrs)}`);
    latest = disc.orderEditAddLineItemDiscount.calculatedOrder;
  }

  // Refuse to commit unless ONLY the variant moved. This check is the real
  // guard: an order edit cannot be rolled back once committed, and abandoning
  // an UNCOMMITTED edit leaves the order untouched, so returning here IS the
  // rollback.
  const after = snapshot(latest);
  const paise = (x) => Math.round(Number(x) * 100);
  const breaches = [];
  if (paise(after.total) !== paise(before.total)) breaches.push(`total ${before.total} -> ${after.total}`);
  if (after.lines !== before.lines) breaches.push(`active lines ${before.lines} -> ${after.lines}`);
  if (after.shipping !== before.shipping) breaches.push('shipping lines changed');
  if (breaches.length) {
    throw new Error(`changeLineItemVariant: invariant breach, NOT committed: ${breaches.join('; ')}`);
  }

  const committed = await graphql(
    `mutation Commit($id: ID!, $note: String){
       orderEditCommit(id:$id, notifyCustomer:false, staffNote:$note){
         order{ id currentTotalPriceSet{ shopMoney{ amount } } totalOutstandingSet{ shopMoney{ amount } } }
         userErrors{ field message }
       }
     }`,
    { id: calc.id, note: staffNote || 'WhatsApp size or colour change' },
  );
  const cErrs = committed.orderEditCommit?.userErrors || [];
  if (cErrs.length) throw new Error(`orderEditCommit: ${JSON.stringify(cErrs)}`);

  // Past this point we can only report. currentTotalPriceSet, NOT totalPriceSet:
  // on the Order type the latter is a pre-edit snapshot that does not move when
  // a line is removed (#1182 reads 2548.00 against a currentTotal of 1299.00),
  // so asserting on it would pass whatever the edit did.
  const o = committed.orderEditCommit.order;
  const currentTotal = o.currentTotalPriceSet.shopMoney.amount;
  const outstanding = o.totalOutstandingSet.shopMoney.amount;
  /*
   * The outstanding balance is compared to WHAT WAS OWED BEFORE, not to the
   * total.
   *
   * It read `outstanding !== before.total`, which is only the same thing on an
   * unpaid COD order, where nothing has been collected so the whole total is
   * owed. N8 lets a FULLY PAID prepaid order swap sizes, and there the
   * outstanding is 0 against a total of the full amount, so the old comparison
   * would have raised an URGENT "the total moved" alert on every single
   * prepaid swap, about an order that was perfectly correct.
   *
   * `expectedOutstandingPaise` is passed in by the caller, which knows what
   * the order had owed before it asked for the edit.
   */
  const expected = Number.isFinite(expectedOutstandingPaise) ? expectedOutstandingPaise : paise(before.total);
  const drifted = paise(currentTotal) !== paise(before.total) || paise(outstanding) !== expected;

  return { ...plan, applied: true, method: 'order_edit', currentTotal, outstanding, drifted };
}

// ---- Flow B: reviews + thank-you code --------------------------------------
/** Create a product_review metaobject (ACTIVE or DRAFT). Returns { id, status }. */
async function createReview({ productGid, orderName, rating, fit, body, authorName, consent, status, submittedAt }) {
  const fields = [
    { key: 'order_name', value: String(orderName || '') },
    { key: 'rating', value: String(rating) },
    { key: 'body', value: String(body) },
    { key: 'author_name', value: String(authorName) },
    { key: 'verified_buyer', value: 'true' },
    { key: 'consent', value: String(Boolean(consent)) },
    { key: 'source', value: 'whatsapp' },
    { key: 'submitted_at', value: submittedAt || new Date().toISOString() },
  ];
  if (productGid) fields.push({ key: 'product', value: productGid });
  if (fit) fields.push({ key: 'fit', value: fit });

  if (config.dryRun) {
    log.info('createReview skipped (dry_run)', { status, rating });
    return { id: 'dry_review', status };
  }
  const data = await graphql(
    `mutation MoCreate($m: MetaobjectCreateInput!){ metaobjectCreate(metaobject:$m){ metaobject{ id } userErrors{ field message code } } }`,
    { m: { type: 'tapi_review', capabilities: { publishable: { status } }, fields } },
  );
  const errs = data.metaobjectCreate?.userErrors || [];
  if (errs.length) throw new Error(`createReview errors: ${JSON.stringify(errs)}`);
  return { id: data.metaobjectCreate.metaobject.id, status };
}

/** Append a review metaobject gid to a product's custom.reviews list (ACTIVE only). */
async function appendProductReview(productGid, reviewGid) {
  if (config.dryRun) {
    log.info('appendProductReview skipped (dry_run)', { productGid });
    return { skipped: 'dry_run' };
  }
  const cur = await graphql(`query($id:ID!){ product(id:$id){ metafield(namespace:"custom", key:"reviews"){ value } } }`, { id: productGid });
  let list = [];
  try {
    list = JSON.parse(cur.product?.metafield?.value || '[]');
  } catch {
    list = [];
  }
  if (!list.includes(reviewGid)) list.push(reviewGid);
  return metafieldsSet([
    { ownerId: productGid, namespace: 'custom', key: 'reviews', type: 'list.metaobject_reference', value: JSON.stringify(list) },
  ]);
}

/** Create a single-use percentage code for any customer. Returns { id, code }. */
/*
 * A single-use, expiring, flat-rupee code.
 *
 * usageLimit 1 AND appliesOncePerCustomer: the first stops the code being
 * passed around, the second stops the same customer reusing it. endsAt is what
 * makes it expire; without it a code lives forever.
 *
 * discountAmount expresses a FIXED amount. There is no valueType enum on
 * DiscountCustomerGetsValueInput: a percentage and an amount are different
 * FIELDS, and setting the wrong one silently changes what the customer gets.
 */
async function createDiscountCode({ code, title, startsAt, endsAt, amountInr, minSubtotalInr }) {
  if (config.dryRun) {
    log.info('createDiscountCode skipped (dry_run)', { code });
    return { id: 'dry_discount', code };
  }
  const data = await graphql(
    `mutation Disc($basic: DiscountCodeBasicInput!){ discountCodeBasicCreate(basicCodeDiscount:$basic){ codeDiscountNode{ id } userErrors{ field message code } } }`,
    {
      basic: {
        title,
        code,
        startsAt,
        endsAt,
        usageLimit: 1,
        appliesOncePerCustomer: true,
        context: { all: 'ALL' },
        customerGets: { value: { discountAmount: { amount: String(amountInr), appliesOnEachItem: false } }, items: { all: true } },
        minimumRequirement: { subtotal: { greaterThanOrEqualToSubtotal: String(minSubtotalInr) } },
        combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
      },
    },
  );
  const errs = data.discountCodeBasicCreate?.userErrors || [];
  if (errs.length) throw new Error(`createDiscountCode errors: ${JSON.stringify(errs)}`);
  return { id: data.discountCodeBasicCreate.codeDiscountNode.id, code };
}

// ---- Flow R: abandoned checkouts, order lookback, public codes -------------
/*
 * Everything a checkout needs to be priced and described. Validated against the
 * live 2026-07 schema (read_orders + read_customers + read_products).
 *
 * `completedAt` is selected because a checkout CAN complete between the sweep
 * listing it and the worker picking it up, and `createdAt` because `updatedAt`
 * is not customer activity: a checkout created 3 Aug read updatedAt 12 Oct.
 * `image { width height }` is needed by heroImageUrl, which clamps the square
 * crop to the shorter side rather than letting Shopify refuse to upscale.
 */
/*
 * THIS IS A GRAPHQL DOCUMENT, SO IT TAKES NO JAVASCRIPT COMMENTS. A `/* *\/`
 * block in here is a syntax error at the slash, and the Admin API answers
 * HTTP 200 with a PARSE_ERROR body, which surfaces as the whole cart sweep
 * throwing. Comments inside a query are `#`; anything longer belongs here.
 *
 * The contact details exist for ONE reason: shopperKeys() matches this
 * checkout against orders placed since, and an order that did not go through
 * COD King's popup carries no _otpVerifiedPhoneNumber to match on. Read for
 * suppression only, never used to address a message (hard rule 1).
 */
const CHECKOUT_FIELDS = `
  id
  name
  createdAt
  completedAt
  abandonedCheckoutUrl
  totalPriceSet { shopMoney { amount } }
  totalDiscountSet { shopMoney { amount } }
  customAttributes { key value }
  customer { id firstName defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber } }
  shippingAddress { firstName phone }
  billingAddress { firstName phone }
  lineItems(first: 50) {
    nodes {
      title
      quantity
      originalUnitPriceSet { shopMoney { amount } }
      image { url width height }
      variant { id availableForSale selectedOptions { name value } }
    }
  }
`;

/**
 * One abandoned checkout, by numeric id or gid.
 *
 * Deliberately `node(id:)`. Both `abandonedCheckouts(query: "id:<n>")` and the
 * `id:>=` range form return NOTHING for a checkout that is definitely there,
 * so a query-by-id lookup would read as "this checkout is gone" and the flow
 * would skip every single one.
 */
async function getAbandonedCheckout(numericOrGid) {
  const id = String(numericOrGid).startsWith('gid://')
    ? numericOrGid
    : `gid://shopify/AbandonedCheckout/${numericOrGid}`;
  const data = await graphql(
    `query GetCheckout($id: ID!){ node(id:$id){ ... on AbandonedCheckout { ${CHECKOUT_FIELDS} } } }`,
    { id },
    { idempotent: true },
  );
  return data.node || null;
}

/*
 * The abandoned checkouts, memoised for two minutes.
 *
 * SAME PATTERN AS codeCache ABOVE, AND FOR A SHARPER REASON. abandonedCheckouts
 * cannot be filtered by customer, phone or id: the documented filter set is
 * default, created_at, email_state, id, recovery_state, status and updated_at
 * only, and the `id:` forms return nothing for a checkout that is definitely
 * there (see getAbandonedCheckout above). So Flow W's cart gate has to LIST and
 * match in JS, per candidate, and a seven-day list for up to maxPerRun (100)
 * candidates would be a hundred paginated reads in one worker and would time
 * the function out.
 *
 * A request for a LATER sinceISO is served by filtering the cached list, which
 * is a superset of it; only an EARLIER one re-reads. That is what makes the
 * memo hit for a whole sweep's worth of candidates rather than only for a
 * repeat of the identical argument. Flow R's five-minute sweep passes a
 * sinceISO that moves forward every run, so it keeps hitting the memo too and
 * its behaviour is unchanged either way (its own cadence is slower than this
 * TTL).
 *
 * Two minutes, not ten: a cart abandoned inside the last two minutes is not
 * yet eligible for Flow R (firstAfterMin is 20), so nothing actionable can be
 * missed by this window.
 */
let checkoutCache = { at: 0, sinceISO: '', checkouts: /** @type {any[]} */ ([]) };
const CHECKOUT_CACHE_MS = 2 * 60 * 1000;

/** Open (not completed) checkouts created on/after sinceISO, newest first. */
async function listAbandonedCheckouts(sinceISO, { now = Date.now() } = {}) {
  const fresh = checkoutCache.at && now - checkoutCache.at < CHECKOUT_CACHE_MS;
  if (fresh && Date.parse(sinceISO) >= Date.parse(checkoutCache.sinceISO)) {
    return checkoutCache.checkouts.filter((c) => Date.parse(c.createdAt) >= Date.parse(sinceISO));
  }
  const out = [];
  let cursor = null;
  for (;;) {
    const data = await graphql(
      `query Carts($q: String!, $after: String){
         abandonedCheckouts(first: 50, after: $after, query: $q, sortKey: CREATED_AT, reverse: true){
           edges { cursor node { ${CHECKOUT_FIELDS} } } pageInfo { hasNextPage endCursor }
         } }`,
      { q: `status:open created_at:>='${sinceISO}'`, after: cursor },
      { idempotent: true },
    );
    for (const e of data.abandonedCheckouts.edges) out.push(e.node);
    if (!data.abandonedCheckouts.pageInfo.hasNextPage) break;
    cursor = data.abandonedCheckouts.pageInfo.endCursor;
  }
  checkoutCache = { at: now, sinceISO, checkouts: out };
  return out;
}

/** Test-only: drop the abandoned-checkout memo. */
function _resetCheckoutCache() {
  checkoutCache = { at: 0, sinceISO: '', checkouts: [] };
}

/**
 * Orders CREATED on/after sinceISO, with what Flow R needs to attribute one.
 *
 * Separate from ordersUpdatedSince because the question is different: that one
 * asks "what moved", this one asks "did this person buy since they abandoned",
 * and an old order edited today must not answer yes to that.
 */
async function ordersCreatedSince(sinceISO) {
  const out = [];
  let cursor = null;
  for (;;) {
    const data = await graphql(
      `query Since($q: String!, $after: String){
         orders(first: 100, after: $after, query: $q, sortKey: CREATED_AT, reverse: true){
           edges { cursor node {
             id name createdAt discountCodes
             email phone
             customAttributes { key value }
             customer { id defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber } }
             shippingAddress { phone }
             billingAddress { phone }
             totalPriceSet { shopMoney { amount } }
           } } pageInfo { hasNextPage endCursor }
         } }`,
      { q: `created_at:>='${sinceISO}'`, after: cursor },
      { idempotent: true },
    );
    for (const e of data.orders.edges) out.push(e.node);
    if (!data.orders.pageInfo.hasNextPage) break;
    cursor = data.orders.pageInfo.endCursor;
  }
  return out;
}

/*
 * The codes any shopper could already be using, cached for ten minutes.
 *
 * A code counts as PUBLIC when anyone can type it: ACTIVE, buyer selection
 * "all", and NO usage limit. That last one is what excludes both the one-shot
 * THANKS-* review codes and every code this flow creates, since those are all
 * usageLimit 1. The title prefix check is a second line of defence only.
 *
 * `context` replaced the deprecated `customerSelection` in this API version and
 * is an object, so it needs a subselection; all three live public codes read
 * DiscountBuyerSelectionAll.
 */
let codeCache = { at: 0, codes: /** @type {any[]} */ ([]) };
const CODE_CACHE_MS = 10 * 60 * 1000;
/*
 * The titles this service gives the single-use codes it mints. Private, every
 * one of them: one customer, one code, and never a public offer.
 */
export const PRIVATE_CODE_TITLES = ['Cart recovery #', 'Subscriber offer #', 'Review thanks'];

export const CART_RECOVERY_TITLE = 'Cart recovery #';
/*
 * Flow W's titles, excluded below for exactly the same reason as Flow R's: the
 * first welcome code issued would otherwise become part of the floor every
 * later one has to beat, and the offer would climb itself out of existence.
 * usageLimit 1 already excludes them; this is the second line of defence.
 */
export const SUBSCRIBER_OFFER_TITLE = 'Subscriber offer #';

async function publicCodeDiscounts({ now = Date.now() } = {}) {
  if (codeCache.at && now - codeCache.at < CODE_CACHE_MS) return codeCache.codes;
  const out = [];
  let cursor = null;
  for (;;) {
    const data = await graphql(
      `query PublicCodes($after: String){
         discountNodes(first: 50, after: $after, query: "status:active"){
           edges { cursor node { id discount {
             __typename
             ... on DiscountCodeBasic {
               title status usageLimit appliesOncePerCustomer
               context { __typename }
               codes(first: 1) { nodes { code } }
               customerGets { value {
                 ... on DiscountPercentage { percentage }
                 ... on DiscountAmount { amount { amount } appliesOnEachItem }
               } }
               minimumRequirement {
                 ... on DiscountMinimumQuantity { greaterThanOrEqualToQuantity }
                 ... on DiscountMinimumSubtotal { greaterThanOrEqualToSubtotal { amount } }
               }
             }
           } } } pageInfo { hasNextPage endCursor }
         } }`,
      { after: cursor },
      { idempotent: true },
    );
    for (const e of data.discountNodes.edges) {
      const d = e.node.discount;
      if (d?.__typename !== 'DiscountCodeBasic') continue;
      if (d.status !== 'ACTIVE') continue;
      if (d.context?.__typename !== 'DiscountBuyerSelectionAll') continue;
      if (d.usageLimit != null) continue;
      if (String(d.title || '').startsWith(CART_RECOVERY_TITLE)) continue;
      if (String(d.title || '').startsWith(SUBSCRIBER_OFFER_TITLE)) continue;
      const v = d.customerGets?.value || {};
      const min = d.minimumRequirement || {};
      // Shopify returns every quantity and money field as a STRING.
      const code = {
        code: d.codes?.nodes?.[0]?.code || '',
        title: d.title,
        type: v.percentage != null ? 'percentage' : 'amount',
        percentage: v.percentage != null ? Number(v.percentage) : undefined,
        amountPaise: v.amount?.amount != null ? toPaise(v.amount.amount) : undefined,
        minQuantity: min.greaterThanOrEqualToQuantity != null ? Number(min.greaterThanOrEqualToQuantity) : undefined,
        minSubtotalPaise:
          min.greaterThanOrEqualToSubtotal?.amount != null ? toPaise(min.greaterThanOrEqualToSubtotal.amount) : undefined,
      };
      // A per-item fixed amount is not a whole-order saving we can compare, so
      // it is left out rather than guessed at.
      if (code.type === 'amount' && v.appliesOnEachItem) continue;
      out.push(code);
    }
    if (!data.discountNodes.pageInfo.hasNextPage) break;
    cursor = data.discountNodes.pageInfo.endCursor;
  }
  codeCache = { at: now, codes: out };
  return out;
}

/** How many times a discount has been used. The reminder must not chase a used code. */
async function discountUsageCount(discountId) {
  const data = await graphql(
    `query Usage($id: ID!){ discountNode(id:$id){ discount {
       ... on DiscountCodeBasic { asyncUsageCount status } } } }`,
    { id: discountId },
    { idempotent: true },
  );
  const d = data.discountNode?.discount;
  return { count: Number(d?.asyncUsageCount || 0), status: d?.status || null };
}

/** Test-only: drop the public-code cache. */
function _resetCodeCache() {
  codeCache = { at: 0, codes: [] };
}

/**
 * The product behind a line item, with everything the variant-change rules need.
 *
 * inventoryQuantity and availableForSale need nothing beyond read_products,
 * verified against the live 2026-07 schema; it is inventory LEVELS (per
 * location) that need read_inventory, and this app does not hold it.
 */
async function getProductVariants(productGid) {
  const data = await graphql(
    `query P($id: ID!){
       product(id:$id){
         id handle title
         options { name values }
         variants(first:100){ nodes{
           id title price availableForSale inventoryQuantity
           selectedOptions{ name value }
         } }
       }
     }`,
    { id: productGid },
    { idempotent: true },
  );
  return data.product || null;
}

/**
 * Variants by their OWN gids, with the price, availability and options a
 * captured cart needs.
 *
 * Separate from getProductVariants because a captured cart knows only the
 * variant ids the browser had, not the products behind them, and asking per
 * product would be one round trip per line. `nodes(ids:)` takes up to 250.
 *
 * THE PRICE READ HERE IS THE ONLY ONE FLOW R TRUSTS for a captured cart. The
 * browser payload is attacker-controlled and the offer is a percentage OF THE
 * BAG, so a client-supplied price is a client-supplied discount.
 */
async function getVariantsByIds(gids) {
  const ids = (gids || []).slice(0, 250);
  if (!ids.length) return [];
  const data = await graphql(
    `query V($ids: [ID!]!){
       nodes(ids: $ids){
         ... on ProductVariant {
           id title price availableForSale
           selectedOptions{ name value }
           image { url width height }
           product { id handle title featuredImage { url width height } }
         }
       }
     }`,
    { ids },
    { idempotent: true },
  );
  return (data.nodes || []).filter(Boolean);
}

/**
 * The customer behind an OTP-verified phone, for a captured cart.
 *
 * A captured cart carries a phone and variant ids and nothing else: there is
 * no customer object on it, because it never became a Shopify checkout. Left
 * at null, every captured cart is greeted "Hello there" and gets the VIP
 * fallback code instead of the shopper's own name, which on a recovery
 * message is the difference between a note and a mailshot.
 *
 * COD King creates a bare Shopify customer at OTP time, carrying the phone, so
 * this almost always finds one. customerByIdentifier is used rather than
 * customers(query:) because that search index lags creates by seconds and
 * these customers are minutes old.
 */
async function getCustomerByPhone(phone) {
  if (!phone) return null;
  const data = await graphql(
    `query C($p: String!){
       customerByIdentifier(identifier: { phoneNumber: $p }){ id firstName lastName createdAt updatedAt }
     }`,
    { p: phone },
    { idempotent: true },
  );
  return data.customerByIdentifier || null;
}

// ---- Flow W: new customers, their orders, the best sellers -----------------
/*
 * Everything Flow W's gates and copy need off a Customer. All four operations
 * below were validated against the current admin schema with
 * validate_graphql_codeblocks on 2026-10-24; the service pins 2026-07.
 *
 * `numberOfOrders` is an UnsignedInt64 and comes back as the STRING "0", which
 * is why normalizeCustomer casts it: `'0' === 0` is false and an order gate
 * written against the raw value passes every zero-order customer.
 *
 * `validFormat` is Shopify's own answer to "can this address receive at all",
 * and it is cheaper to believe than to re-derive: at one or two emails a day a
 * handful of bounces is a large share of the SES bounce rate, and SES judges
 * the rate rather than the count.
 */
const CUSTOMER_FIELDS = `
  id
  createdAt
  firstName
  lastName
  numberOfOrders
  tags
  defaultEmailAddress { emailAddress marketingState marketingUnsubscribeUrl validFormat }
  defaultPhoneNumber { phoneNumber }
`;

/** One customer, by numeric id or gid. The worker's re-read before any send. */
async function getCustomer(numericOrGid) {
  const id = String(numericOrGid).startsWith('gid://') ? numericOrGid : `gid://shopify/Customer/${numericOrGid}`;
  const data = await graphql(
    `query SubCustomer($id: ID!){ customer(id:$id){ ${CUSTOMER_FIELDS} } }`,
    { id },
    { idempotent: true },
  );
  return data.customer || null;
}

/*
 * IST WALL CLOCK WITH AN EXPLICIT +05:30, not a Z timestamp.
 *
 * This is the exact shape the owner ran against the live store on 2026-10-24,
 * which returned 5 customers for 23 Oct and correctly dropped the one who had
 * ordered. The instants are identical either way, but the proven form is the
 * one to send: the customers search index is the part of this that cannot be
 * reasoned about from the docs, and `preview --date` is how it gets checked.
 */
function istStamp(iso) {
  const p = istParts(new Date(iso));
  const two = (x) => String(x).padStart(2, '0');
  return `${p.y}-${two(p.mon + 1)}-${two(p.day)}T${two(p.h)}:${two(p.m)}:00+05:30`;
}

/** A value going into a Shopify search query, with its quotes neutralised. */
const quoted = (v) => `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

/**
 * One page of customers created inside [sinceISO, untilISO) who have never
 * ordered.
 *
 * `orders_count:0` is PROVEN, not assumed: the owner ran it live on
 * 2026-10-24 (5 returned, the one who had ordered dropped), so there is no
 * negated-order_date fallback here and there should not be one. It is a
 * SEARCH, and the index lags a create by seconds, which is why the sweep looks
 * at yesterday rather than at the last few minutes and why the worker re-reads
 * each customer with customer(id:) before it decides anything.
 *
 * @param {{sinceISO: string, untilISO: string, after?: string|null}} args
 * @returns {Promise<{nodes: any[], cursor: string|null}>}
 */
async function listNewCustomers({ sinceISO, untilISO, after = null }) {
  const q = `customer_date:>='${istStamp(sinceISO)}' AND customer_date:<'${istStamp(untilISO)}' AND orders_count:0`;
  const data = await graphql(
    `query SubNewCustomers($q: String!, $after: String){
       customers(first: 50, after: $after, query: $q, sortKey: CREATED_AT){
         edges { cursor node { ${CUSTOMER_FIELDS} } } pageInfo { hasNextPage endCursor }
       } }`,
    { q, after },
    { idempotent: true },
  );
  const edges = data.customers?.edges || [];
  return {
    nodes: edges.map((e) => e.node),
    cursor: data.customers?.pageInfo?.hasNextPage ? data.customers.pageInfo.endCursor : null,
  };
}

/**
 * Orders placed under this exact email address.
 *
 * The guest-checkout case: somebody orders without the account the signup
 * created, so numberOfOrders on the customer record stays 0 while they are
 * plainly a customer. Quoted and escaped, because an email address is a value
 * a stranger chose and this is a search syntax: an unquoted one would let
 * `a@b.com OR orders_count:>0` mean something.
 */
async function ordersByEmail(address) {
  if (!address) return [];
  const data = await graphql(
    `query SubOrdersByEmail($q: String!){ orders(first: 5, query: $q){ nodes { id name createdAt } } }`,
    { q: `email:${quoted(address)}` },
    { idempotent: true },
  );
  return data.orders?.nodes || [];
}

/**
 * A collection's best sellers, for the "most loved right now" line and the
 * header image.
 *
 * `availableForSale` does NOT exist on Product in the admin API (it is a
 * Storefront field), so buyability is read off the variants and flattened
 * here: one boolean is all the copy needs, and the alternative is every caller
 * re-deriving it. collectionByIdentifier and featuredMedia are the current
 * spellings; collectionByHandle and featuredImage both validate and both come
 * back from the validator as deprecated.
 *
 * @param {string} handle @param {number} [limit]
 */
async function collectionBestSellers(handle, limit = 6) {
  const data = await graphql(
    `query SubBestSellers($handle: String!, $first: Int!){
       collectionByIdentifier(identifier: { handle: $handle }){
         id handle
         products(first: $first, sortKey: BEST_SELLING){
           nodes {
             id title handle status
             featuredMedia { preview { image { url width height } } }
             variants(first: 50){ nodes { availableForSale } }
           }
         }
       } }`,
    { handle, first: limit },
    { idempotent: true },
  );
  const nodes = data.collectionByIdentifier?.products?.nodes || [];
  return nodes.map((p) => {
    const img = p.featuredMedia?.preview?.image || null;
    return {
      title: p.title,
      handle: p.handle,
      status: p.status,
      availableForSale: (p.variants?.nodes || []).some((v) => v?.availableForSale),
      imageUrl: img?.url || null,
      imageWidth: img?.width || null,
      imageHeight: img?.height || null,
    };
  });
}

/**
 * One code discount, looked up by its code string, with the TITLE.
 *
 * Exists to answer exactly one question: when discountCodeBasicCreate says a
 * code "has already been taken", is it a code WE created and then lost the
 * memo for, or somebody else's? Both flows put an identifying title on every
 * code they make (`Cart recovery #<id>`, `Subscriber offer #<id>`), so the
 * title is the answer, and it is the only field worth reading here.
 *
 * Needs read_discounts, which this service already requires for
 * publicCodeDiscounts(); there is no new scope. Returns null when nothing
 * holds that string, which is itself an answer (the create failed for some
 * other reason).
 *
 * @param {string} code
 * @returns {Promise<{id: string, title: string}|null>}
 */
/**
 * The expired PRIVATE codes old enough to delete.
 *
 * Every cart recovery, welcome offer and review thanks creates its own
 * DiscountCodeBasic. The store held 81 expired discounts on 2026-11-07, 72 of
 * them these, growing by two or three a day. Every discount listing pages
 * through the lot (sync-offers, publicCodeDiscounts) and the admin's own
 * discount list becomes unusable.
 *
 * THE TITLE TEST IS THE SAFETY, and it is not theoretical: the same expired
 * list contains OFF20 and WELCOME200, which are public codes with the same
 * type, the same status and a usage limit. Only a title this service wrote
 * qualifies.
 *
 * `endsAt` is also required to be present and past the cutoff, so a code with
 * no end date is never selected: that would be a code that has not expired.
 *
 * @param {{endedBeforeISO: string}} args
 * @returns {Promise<{id: string, title: string, endsAt: string}[]>}
 */
async function expiredPrivateCodes({ endedBeforeISO }) {
  const out = [];
  let cursor = null;
  for (;;) {
    const data = await graphql(
      `query ExpiredPrivate($after: String){
         discountNodes(first: 100, after: $after, query: "status:expired"){
           edges { cursor node {
             id
             discount { __typename ... on DiscountCodeBasic { title status endsAt } }
           } }
           pageInfo { hasNextPage endCursor }
         } }`,
      { after: cursor },
      { idempotent: true },
    );
    for (const e of data.discountNodes.edges) {
      const d = e.node.discount;
      if (d?.__typename !== 'DiscountCodeBasic') continue;
      if (d.status !== 'EXPIRED') continue;
      const title = String(d.title || '');
      if (!PRIVATE_CODE_TITLES.some((t) => title.startsWith(t))) continue;
      if (!d.endsAt || d.endsAt >= endedBeforeISO) continue;
      out.push({ id: e.node.id, title, endsAt: d.endsAt });
    }
    if (!data.discountNodes.pageInfo.hasNextPage) break;
    cursor = data.discountNodes.pageInfo.endCursor;
  }
  return out;
}

/**
 * Delete discounts by EXPLICIT ID, never by search.
 *
 * discountCodeBulkDelete accepts a `search` argument, and passing one would
 * mean Shopify deciding what matches rather than the caller: the selection
 * above is the only thing standing between this and a public code. Ids only.
 *
 * Asynchronous: the job id is returned and Shopify works through it.
 *
 * @param {string[]} ids
 */
async function deleteDiscounts(ids) {
  if (!ids.length) return { jobId: null, deleted: 0 };
  const data = await graphql(
    `mutation DeleteCodes($ids: [ID!]!){
       discountCodeBulkDelete(ids: $ids){
         job { id done }
         userErrors { field message code }
       } }`,
    { ids },
  );
  const errs = data.discountCodeBulkDelete.userErrors || [];
  if (errs.length) throw new Error(`discountCodeBulkDelete: ${JSON.stringify(errs)}`);
  return { jobId: data.discountCodeBulkDelete.job?.id || null, deleted: ids.length };
}

async function discountByCode(code) {
  const data = await graphql(
    `query SubCodeOwner($code: String!){
       codeDiscountNodeByCode(code: $code){
         id
         codeDiscount { __typename ... on DiscountCodeBasic { title } }
       } }`,
    { code: String(code) },
    { idempotent: true },
  );
  const node = data.codeDiscountNodeByCode;
  if (!node) return null;
  return { id: node.id, title: String(node.codeDiscount?.title || '') };
}

export const shopify = {
  graphql,
  getCustomer,
  discountByCode,
  expiredPrivateCodes,
  deleteDiscounts,
  getCustomerByPhone,
  listNewCustomers,
  ordersByEmail,
  collectionBestSellers,
  getOrder,
  getOrderByName,
  getShippingDetails,
  getProductVariants,
  getVariantsByIds,
  ordersUpdatedSince,
  tagsAdd,
  orderCancel,
  metafieldsSet,
  convertToPrepaid,
  changeLineItemVariant,
  createReview,
  appendProductReview,
  createDiscountCode,
  ensureWebhooks,
  getOrderPhones,
  getAbandonedCheckout,
  listAbandonedCheckouts,
  ordersCreatedSince,
  publicCodeDiscounts,
  discountUsageCount,
  _resetCodeCache,
  _resetCheckoutCache,
  ORDER_FIELDS,
  CHECKOUT_FIELDS,
  CUSTOMER_FIELDS,
};
