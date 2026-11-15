#!/usr/bin/env node
/*
 * cart-recovery — inspect and hand-run Flow R against one checkout.
 *
 *   node scripts/cart-recovery.mjs preview <checkoutId>
 *   node scripts/cart-recovery.mjs send    <checkoutId> --live [--force]
 *   node scripts/cart-recovery.mjs second  <checkoutId> --live
 *   node scripts/cart-recovery.mjs third   <checkoutId> --live
 *
 * `preview` writes NOTHING and sends nothing: it reads the checkout, prices it
 * against the live public codes, shows the code the third message would make
 * and all three messages as the customer would read them, and prints the
 * link. Use it first, always.
 *
 * The live commands go through the REAL onFirst / onSecond / onThird, so what they
 * exercise is production and not a copy of it. They refuse outright unless the
 * checkout's phone is in FLOW_R_ALLOWLIST, which is what keeps this tool from
 * ever reaching a customer by accident.
 *
 * The ONLY thing `send --live` relaxes is the twenty-minute wait: it advances
 * its own clock to the moment the checkout becomes old enough, which can only
 * move time FORWARD, and it still refuses if that moment is outside the send
 * window. Nothing else is bypassed.
 */
import { config } from '../src/config.mjs';
import { RULES } from '../messages/rules.mjs';
import { realClients } from '../src/clients/index.mjs';
import { normalizeCheckout, cartEligible, computeCartOffer, personalCodeName, cartCode, sequenceTimes, formatExpiresAt } from '../src/domain/cart.mjs';
import { itemLine, heroImageUrl } from '../src/domain/order.mjs';
import { formatINR } from '../src/lib/money.mjs';
import { withinWindow, addHours } from '../src/lib/time.mjs';
import { TEMPLATES } from '../messages/templates.mjs';
import { getRec, releasePhoneLock, getPhoneLock } from '../src/store/cartRecovery.mjs';
import * as cartRecovery from '../src/worker/cartRecovery.run.mjs';
import { maskPhone } from '../src/log.mjs';

const [cmd, arg] = process.argv.slice(2);
const live = process.argv.includes('--live');
const force = process.argv.includes('--force');

if (!['preview', 'send', 'second', 'third'].includes(cmd) || !arg) {
  console.error('usage: cart-recovery.mjs <preview|send|second|third> <checkoutId> [--live] [--force]');
  process.exit(1);
}

const raw = await realClients.shopify.getAbandonedCheckout(arg);
const n = normalizeCheckout(raw);
if (!n) {
  console.error(`no abandoned checkout ${arg}. Note this reads node(id:), not a query: a query by id returns nothing for a checkout that is definitely there.`);
  process.exit(2);
}

const now = new Date();
const fill = (body, vars) => body.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? `[${k}]`);

/*
 * The NUMERIC id, never the gid the operator may have pasted. The sweep
 * enqueues n.numericId and every row is keyed CART#<numeric>, so passing a gid
 * here used to write a second record the sweep could never see, and a checkout
 * could end up with two rows and two codes.
 */
const checkoutId = n.numericId;
console.log(`\ncheckout ${n.name}  (${checkoutId})`);
console.log(`  created   ${n.createdAt}  (${Math.round((now - new Date(n.createdAt)) / 60000)} min ago)`);
console.log(`  phone     ${n.verifiedPhone ? maskPhone(n.verifiedPhone) : 'NONE (not messageable)'}`);
console.log(`  name      ${n.firstName}`);
console.log(`  bag       ${formatINR(n.bagPaise)} over ${n.quantity} item(s), already off: ${formatINR(n.ownDiscountPaise)}`);
console.log(`  item      ${itemLine(n)}`);
console.log(`  photo     ${heroImageUrl(n) ? 'yes' : 'NO (the plain template would be used)'}`);
console.log(`  codk      ${n.codkAmountType}/${n.codkAmountValue}`);

const eligible = cartEligible(n, { now, startAt: config.flows.R.startAt, rules: RULES });
console.log(`  eligible  ${eligible.ok ? 'yes' : `NO (${eligible.reason})`}`);
console.log(`  flow R    ${config.flows.R.enabled ? 'on' : 'OFF'}, startAt ${config.flows.R.startAt || '(unset: nothing qualifies)'}`);
console.log(`  allowlist ${config.cartRecoveryAllowlist.length ? config.cartRecoveryAllowlist.map(maskPhone).join(' ') : '(empty: live to everyone)'}`);
console.log(`  window    ${RULES.cartRecovery.sendWindow.start} to ${RULES.cartRecovery.sendWindow.end} IST, now ${withinWindow(now, RULES.cartRecovery.sendWindow) ? 'inside' : 'OUTSIDE'}`);

let publicCodes = [];
try {
  publicCodes = await realClients.shopify.publicCodeDiscounts();
  console.log(`  public    ${publicCodes.map((c) => c.code).join(', ') || '(none)'}`);
} catch (e) {
  console.log(`  public    FAILED to read: ${e.message.slice(0, 160)}`);
  console.log('            Flow R refuses to offer blind, so every checkout would be skipped as no-public-codes.');
  console.log('            The app needs read_discounts.');
}

const offer = computeCartOffer({
  bagPaise: n.bagPaise, ownDiscountPaise: n.ownDiscountPaise, quantity: n.quantity, publicCodes, rules: RULES,
});
console.log(`\noffer`);
console.log(`  floor     ${formatINR(offer.floorPaise)}  (best public ${formatINR(offer.publicBestPaise)}, already applied ${formatINR(n.ownDiscountPaise)})`);
console.log(`  want/cap  ${formatINR(offer.wantPaise)} / ${formatINR(offer.capPaise)}`);
console.log(`  OFFER     ${formatINR(offer.offerPaise)} ${offer.ok ? '' : '-> NOT SENT (public-offer-better)'}`);
console.log(`  min cart  Rs ${offer.minSubtotalInr}`);

const rec = await getRec(checkoutId);
const lock = n.verifiedPhone ? await getPhoneLock(n.verifiedPhone) : null;
console.log(`\nstate`);
console.log(`  record    ${rec ? `yes (outcome ${rec.outcome || 'none'}, firstSentAt ${rec.firstSentAt || 'none'}, clicks ${rec.clicks || 0})` : 'none'}`);
console.log(`  phone lock ${lock ? `held until ${lock.lockUntil} by checkout ${lock.checkoutId}` : 'free'}`);

if (cmd === 'preview') {
  const times = sequenceTimes(now, RULES);
  // The code is made when the third message goes, and lives codeValidHours from then.
  const codeEndsAt = addHours(times.thirdAt, RULES.cartRecovery.codeValidHours);
  const vars = {
    customer_name: n.firstName,
    item_line: itemLine(n) || 'your bag',
    code: rec?.code || cartCode(personalCodeName(n.rawFirstName, RULES), 2, RULES),
    saving: formatINR(offer.offerPaise),
    expires_at: formatExpiresAt(codeEndsAt, times.thirdAt),
  };
  console.log(`\nfirst message   now, a plain reminder`);
  console.log(`second message  ${times.secondAt.toISOString()}, a plain reminder`);
  console.log(`third message   ${times.thirdAt.toISOString()}, with the code`);
  console.log(`code would be   ${vars.code}   (name part from "${n.rawFirstName || '(none)'}" -> ${personalCodeName(n.rawFirstName, RULES)})`);
  console.log(`code closes     ${codeEndsAt.toISOString()}  (${vars.expires_at})`);
  console.log(`link            ${config.publicBaseUrl}/r/<token>`);
  for (const key of ['cart_reminder', 'cart_reminder_two', 'cart_recovery']) {
    console.log(`\n--- ${TEMPLATES[key].name} ---`);
    console.log(fill(TEMPLATES[key].body, vars));
    console.log(`(footer) ${TEMPLATES[key].footer}`);
  }
  console.log('\npreview only: nothing was created, sent or written.');
  process.exit(0);
}

// ---- live commands ---------------------------------------------------------
if (!live) {
  console.error(`\nrefusing: ${cmd} needs --live. Run preview first.`);
  process.exit(1);
}
if (!n.verifiedPhone) {
  console.error('\nrefusing: this checkout has no OTP-verified phone, which is the only number this service may message.');
  process.exit(3);
}
if (!config.cartRecoveryAllowlist.includes(n.verifiedPhone)) {
  console.error(`\nrefusing: ${maskPhone(n.verifiedPhone)} is not in FLOW_R_ALLOWLIST. This tool will not message anyone outside it.`);
  process.exit(3);
}

if (cmd === 'send') {
  /*
   * Advance the clock only as far as the twenty-minute wait, and only forward.
   * Everything else, including the send window, is then checked against this
   * same moment, so nothing is skipped, only brought forward.
   */
  const ready = new Date(new Date(n.createdAt).getTime() + RULES.cartRecovery.firstAfterMin * 60000 + 1000);
  const when = ready > now ? ready : now;
  if (when > now) console.log(`\nclock advanced ${Math.round((when - now) / 1000)}s to clear the ${RULES.cartRecovery.firstAfterMin} minute wait`);
  if (!withinWindow(when, RULES.cartRecovery.sendWindow)) {
    console.error('refusing: that moment is outside the send window.');
    process.exit(4);
  }
  if (force && lock) {
    console.log(`--force: releasing the phone lock held by checkout ${lock.checkoutId}`);
    await releasePhoneLock(n.verifiedPhone);
  }
  const out = await cartRecovery.onFirst(checkoutId, { clients: realClients, now: when });
  console.log('\nonFirst ->', JSON.stringify(out));
  const after = await getRec(checkoutId);
  console.log('record  ->', JSON.stringify({
    firstSentAt: after?.firstSentAt, secondAt: after?.secondAt, thirdAt: after?.thirdAt, outcome: after?.outcome,
  }));
  if (after?.token) console.log('link    ->', `${config.publicBaseUrl}/r/${after.token}`);
  process.exit(0);
}

if (cmd === 'second' || cmd === 'third') {
  const run = cmd === 'second' ? cartRecovery.onSecond : cartRecovery.onThird;
  const out = await run(checkoutId, { clients: realClients, now });
  console.log(`\n${cmd} ->`, JSON.stringify(out));
  const after = await getRec(checkoutId);
  console.log('record  ->', JSON.stringify({
    secondSentAt: after?.secondSentAt, secondSkipped: after?.secondSkipped,
    thirdSentAt: after?.thirdSentAt, thirdSkipped: after?.thirdSkipped,
    code: after?.code, codeEndsAt: after?.codeEndsAt, outcome: after?.outcome,
  }));
}
