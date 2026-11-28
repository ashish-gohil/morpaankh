/*
 * worker/index.mjs — the single SQS FIFO consumer (batch size 1, reserved
 * concurrency 5). Routes each message by kind, re-validating against a fresh
 * Shopify read before any side effect (in the flow handlers). Per-record
 * failures are reported so SQS redelivers only what threw.
 */
import { log, maskPhone, metric } from '../log.mjs';
import { config } from '../config.mjs';
import { RULES } from '../../messages/rules.mjs';
import { addHours, istDayKey } from '../lib/time.mjs';
import { realClients } from '../clients/index.mjs';
import { decodePayload, verifyToken } from '../lib/ids.mjs';
import { hasTag } from '../domain/order.mjs';
import { mapCourierStatus } from '../domain/courier-status.mjs';
import { getSecrets } from '../secrets.mjs';
import { getState, runOnce, updateMessageStatus, patchFlowA } from '../store/orderState.mjs';
import { getAwbMap, getWamidMap } from '../store/maps.mjs';
import {
  isOptedOut, setOptOut, touchInbound, setUndeliverable, clearUndeliverable, clearMarketing,
  listAwaiting, clearAwaiting, parkOffer, setHumanTakeover, countWaMessage,
  setMarketingOptOut,
} from '../store/phoneProfile.mjs';
import { langFromText } from '../../messages/lang.mjs';
import { TEMPLATES, LEGACY, NO_PRICE } from '../../messages/templates.mjs';
import { TEMPLATES_HI, PLAIN_HI } from '../../messages/templates.hi.mjs';
import { ownerAlert, isWindowDeliverable, sess } from './send.mjs';
import { soft } from '../lib/resilience.mjs';
import * as flowA from './flowA.run.mjs';
import * as flowB from './flowB.run.mjs';
import * as flowC from './flowC.run.mjs';
import * as variantChange from './variantChange.run.mjs';
import * as cartRecovery from './cartRecovery.run.mjs';
import { recordCartMessageStatus } from '../store/cartRecovery.mjs';
import * as subscriberOffer from './subscriberOffer.run.mjs';
import * as replace from './replace.run.mjs';
import * as pnl from './pnl.run.mjs';
import * as language from './language.run.mjs';

// Derived from the registry, never hand-listed, so adding a template without a
// legacy version cannot silently drop off this list.
const NO_FALLBACK = new Set(
  Object.keys(TEMPLATES).filter((k) => !LEGACY[k]).map((k) => TEMPLATES[k].name),
);

/** Every Meta name that belongs to the Hindi registries. */
const HI_NAMES = new Set([...Object.values(TEMPLATES_HI), ...Object.values(PLAIN_HI)].map((t) => t.name));

/**
 * Meta name -> registry key, across ALL FIVE registries.
 *
 * The reverse lookup searched TEMPLATES alone, so a Hindi name resolved to
 * nothing and fell through to the raw name. That mattered in one specific way:
 * URGENT_TEMPLATES is keyed by registry key, so Meta moving cod_confirm_hi_v1
 * to MARKETING would have been reported as an ordinary category change rather
 * than as the order confirmation becoming capped marketing.
 */
const KEY_BY_NAME = new Map();
for (const reg of [NO_PRICE, LEGACY, TEMPLATES, PLAIN_HI, TEMPLATES_HI]) {
  for (const [k, t] of Object.entries(reg)) if (t?.name) KEY_BY_NAME.set(t.name, k);
}

const OPT_OUT = new Set(['STOP', 'UNSUBSCRIBE', 'OPT OUT']);
const OPT_IN = new Set(['START']);

function deps() {
  return { clients: realClients, now: new Date() };
}

/*
  * ROUTED THROUGH sess(), which it used to be a hand-rolled copy of.
  *
  * The two bodies were identical, five branches each, and that was fine until
  * language resolution arrived: sess() reads the recipient's profile and
  * renders in their language, and this one did not, so the four messages that
  * went through here (optout_done, optin_done, the two-open-questions handoff,
  * and the owner's command replies) would have stayed English for a customer
  * who had chosen Hindi. Two chokepoints is one too many.
  *
  * Owner replies are unaffected either way: there are no Hindi twins for
  * ops_reply and the rest, so renderSession falls back to English for them.
  */
async function sendSessionTo(phone, key, vars = {}, ctx = {}) {
  return sess(deps(), phone, key, vars, ctx);
}

// ---- Shopify webhooks -------------------------------------------------------
async function onShopify(m) {
  const { topic, orderId, payload } = m;
  if (topic === 'orders/create') {
    /*
     * THE SOFT HOOKS RUN FIRST, and Flow A's result is still what this
     * returns. They used to come after, which coupled them to Flow A
     * succeeding: Flow A throws to make SQS redeliver an order it could not
     * read, so an order that exhausted its five attempts and reached the DLQ
     * never reached these at all, and its cart recovery sequence kept its
     * armed reminder. Both hooks only touch their own flows' rows and send
     * nothing to the customer, so running them first cannot affect the order
     * confirmation; they stay soft so neither can redeliver a record whose
     * message has already gone out.
     */
    await soft('cartRecovery:onOrderCreated', () => cartRecovery.onOrderCreated(payload, deps()), { orderId });
    // Flow W, for the same reason and with the same discipline: attributing a
    // welcome offer is bookkeeping and an order confirmation is not.
    await soft('subscriberOffer:onOrderCreated', () => subscriberOffer.onOrderCreated(payload, deps()), { orderId });
    return flowA.onOrderCreate(orderId, deps());
  }
  if (topic === 'orders/cancelled') return flowA.onStop(orderId, deps());
  if (topic === 'orders/updated') {
    const tags = String(payload?.tags || '').split(',').map((t) => t.trim());
    if (hasTag(tags, 'COD-Cancelled')) return flowA.onStop(orderId, deps());
    return;
  }
  // Both topics, because Shopify often creates a fulfillment first and attaches
  // the tracking number in a later update. Handling only create meant those
  // orders never got their AWB mapped and never got a dispatch message. The
  // handler is idempotent (setAwbMap is a put, the rest is runOnce-guarded).
  if (topic === 'fulfillments/create' || topic === 'fulfillments/update') {
    return flowA.onFulfillmentCreate(orderId, deps());
  }
  if (topic === 'fulfillment_events/create') {
    if (payload?.status === 'delivered') return flowB.onDelivered(orderId, payload.happened_at || payload.created_at || null, deps());
    /*
     * The ATTEMPT's own time, not now. Two sources report the same failed
     * attempt, this one and the Delhivery poller, and both have to agree on
     * which day it was or the customer gets two prompts for one attempt.
     */
    if (payload?.status === 'attempted_delivery' || payload?.status === 'failure') {
      return flowC.onNdr(orderId, deps(), { attemptAt: payload.happened_at || payload.created_at || null });
    }
    // The same nudge from Shopify's side. Keyed per waybill per IST day, so
    // whichever source reports it first is the only one that sends.
    if (payload?.status === 'out_for_delivery') return flowC.onOutForDelivery(orderId, deps());
  }
}

// ---- WhatsApp inbound (taps + keywords) -------------------------------------
async function onWaInbound(m) {
  const phone = m.from;
  await touchInbound(phone);

  const msg = m.msg || {};
  const text = (msg.text?.body || '').trim().toUpperCase();
  if (OPT_OUT.has(text)) {
    await setOptOut(phone, true);
    return sendSessionTo(phone, 'optout_done', {});
  }
  if (OPT_IN.has(text)) {
    await setOptOut(phone, false);
    return sendSessionTo(phone, 'optin_done', {});
  }

  /*
   * A slash command from an admin phone is US, not a customer.
   *
   * WhatsApp buttons are tappable only by the person who received them, and our
   * own outbound messages are not echoed back to this webhook, so a button we
   * press in the Business app reaches nothing at all. This is the keyboard way
   * in, and it is gated on the phone rather than on the order: the command
   * names someone else's order and messages their handset.
   *
   * Checked before everything below, which all reads the text as a customer's,
   * and before the opt-out gate on purpose: the opt-out is about MARKETING to
   * customers, not about us talking to ourselves, so an admin who once sent
   * STOP must still be able to run a command and get an answer back.
   */
  /*
   * A caption counts as typing. `/pnl-ledger 2026-10` arrives as the CAPTION on
   * an attached statement, not as a text message, so a gate that reads only
   * msg.text.body would never see it and the command would appear to do
   * nothing at all. The document is passed through so the handler can fetch
   * the bytes by media id.
   */
  const typed = (msg.text?.body || msg.document?.caption || msg.image?.caption || '').trim();
  if (typed.startsWith('/')) {
    if (isAdminPhone(phone)) return onOwnerCommand(phone, typed, msg.document || null);
    /*
     * A slash command from a phone that is not an admin is still DROPPED
     * silently, on purpose: answering would confirm to a stranger that the
     * command exists. But it is now LOGGED, because the silence used to be
     * total and that cost real time.
     *
     * On 2026-11-05 the owner ran /pnl and got nothing back. Every check of the
     * report itself passed, and the actual cause was that the sending handset
     * is not the number in OWNER_ALERT_PHONES: the command fell through this
     * branch, wrote no log line of any kind, and the only evidence it had
     * happened at all was a single WorkerHandled metric. The command name and a
     * masked phone are enough to see it immediately and give away nothing.
     */
    log.warn('owner command from a phone that is not an admin, dropped', {
      cmd: typed.split(/\s+/)[0].toLowerCase(),
      phone: maskPhone(phone),
    });
    return;
  }

  /*
   * OPT-OUT STOPS WHAT WE START. IT DOES NOT STOP WHAT THEY DO.
   *
   * This return used to sit here, above everything, so a customer who had ever
   * sent STOP vanished from their own conversation: they tapped "Yes, cancel"
   * and nothing happened, no cancel, no reply, no log, and the order shipped.
   * Same for a review form submission and for the text answering our own NDR
   * address question. STOP is a marketing instruction, and reading it as "we
   * will also ignore you" is how an opt-out turns into a delivered parcel
   * nobody wanted.
   *
   * So it now guards exactly the two hooks that START something: the parked
   * cart recovery and the parked welcome offer, both of which are marketing
   * this inbound message would otherwise unlock. Taps, nfm_reply and awaiting
   * replies below run for an opted-out phone, and every business-initiated
   * send keeps the opt-out check it already had.
   *
   * Their message just opened a 24 hour service window, and that window is the
   * only thing that lifts Meta's per-user MARKETING cap for us. If a cart
   * recovery was refused with 131049 and parked against this phone, it can go
   * now, free-form and uncapped. soft() because this is opportunistic: it must
   * never cost them the reply they actually wrote in for.
   */
  if (!(await isOptedOut(phone))) {
    await soft('cartOnWindowOpen', () => cartRecovery.onWindowOpen(phone, deps()), {});
    // Flow W parks on 131049 as well, against the same phone row's sibling sort
    // key, so an inbound message has to offer both flows their chance at it.
    await soft('subscriberOnWindowOpen', () => subscriberOffer.onWindowOpen(phone, deps()), {});
    // And Flow A, which parks a prepaid_offer Meta refused. It was the one flow
    // that threw a refused marketing send away and then reported the customer
    // as never having been told.
    await soft('flowAOnWindowOpen', () => flowA.onWindowOpen(phone, deps()), {});
  }

  /*
   * THE LANGUAGE KEYWORDS.
   *
   * Placed here deliberately: AFTER the window-open hooks above, and before
   * the awaiting-answer branch below.
   *
   * After the hooks, because this branch RETURNS. It sat above them, so a
   * customer whose first word back to us was "HINDI" switched language and
   * left a parked cart recovery, welcome offer or prepaid offer sitting
   * unreleased, when their message had just opened the one window that could
   * have delivered it.
   *
   * Before `awaiting`, because a customer who was asked for their address and
   * types HINDI is asking to switch languages, not giving us "HINDI" as a
   * street.
   *
   * Matched on the WHOLE trimmed message, never a substring: "HINDI" inside a
   * sentence is somebody talking about Hindi.
   *
   * Gated on the feature being enabled. With it off, langFor returns English
   * regardless, so accepting a switch would reply "we will write to you in
   * Hindi from now on" and then never do it.
   */
  if (RULES.language?.enabled) {
    const asked = langFromText(msg.text?.body);
    if (asked === 'pick') return language.onShowPicker(phone, deps());
    if (asked) return language.onKeyword(phone, asked, deps());
  }

  // WhatsApp Flow completion (review form): the signed flow_token carries the order.
  const nfm = msg.interactive?.nfm_reply;
  if (nfm) {
    let data;
    try {
      data = JSON.parse(nfm.response_json || '{}');
    } catch {
      return;
    }
    const s = await getSecrets();
    /*
     * NO FALLBACK KEY, and this is the half that mattered.
     *
     * Both sides used the literal 'dev-flow-key' when the secret was unset, so
     * a deploy with no key accepted a token anybody who had read this file
     * could forge, on the one message that writes a public product review. An
     * unset key now rejects every nfm_reply instead.
     */
    if (!s.flowTokenKey) return log.error('nfm_reply: FLOW_TOKEN_KEY is not set, refusing every submission');
    const claims = data.flow_token ? verifyToken(data.flow_token, s.flowTokenKey) : null;
    if (!claims) return log.warn('nfm_reply: bad or expired flow token');
    const st = await getState(claims.orderId);
    if (st?.verifiedPhone && st.verifiedPhone !== phone) return log.warn('nfm_reply: phone mismatch, ignoring');
    return flowB.onReviewSubmit(claims.orderId, data, deps());
  }

  // list_reply joins the SAME expression on purpose. A separate branch would
  // skip the ownsOrder gate below, which is the one thing standing between a
  // clear-text payload and someone else's order.
  const rawPayload = msg.button?.payload || msg.interactive?.button_reply?.id || msg.interactive?.list_reply?.id;
  const p = rawPayload ? decodePayload(rawPayload) : null;

  if (p) {
    /*
     * Flow P (/replace) is dispatched BEFORE the ownership gate, and it is the
     * only one that is. ownsOrder compares the tapping phone to the order's
     * stored verified phone, and a P tap is an ADMIN confirming a replacement
     * on a CUSTOMER's order, so that gate would refuse every Confirm there is.
     * replace.route re-checks admission itself, strictly, against the admin
     * list and the nonce stored on the request. Every other tap keeps the gate
     * exactly as it was.
     */
    if (p.flow === 'P') {
      const rp = replace.route(p.orderId, p.action, deps(), phone);
      if (rp) return rp;
      return log.warn('replace: unknown P tap action', { action: p.action });
    }
    /*
     * Flow L is the second one dispatched before the ownership gate, and for
     * the opposite reason to P's.
     *
     * ownsOrder compares the tapping phone to the order's stored verified
     * phone, and it FAILS OPEN on an order it has never seen. Neither
     * behaviour is what a language tap wants: the picker goes out at the
     * confirmation moment, which is before any tap has been recorded, and the
     * answer belongs to the PHONE rather than to the order at all.
     *
     * onPick sets the language of the phone that pressed the button and of no
     * other, and re-checks the order's own stored phone strictly before it
     * touches that order. So a forged payload carrying a stranger's order id
     * sets the FORGER's language, which is theirs to set, and moves the
     * stranger's order not at all.
     */
    /*
     * Only while the feature is ON. A tap can arrive from a picker sent before
     * a rollback, and honouring it then would store a language, reply "we will
     * write to you in Hindi from now on", and then send English for ever,
     * because langFor returns English when the feature is off. Stored choices
     * survive a rollback; new ones are not accepted during one.
     */
    if (p.flow === 'L') {
      if (!RULES.language?.enabled) return log.info('language: tap ignored, the feature is off', { action: p.action });
      return language.onPick(phone, p.action, p.orderId, deps());
    }
    // Button payloads are "v1|A|<orderId>|cancel_yes" in CLEAR TEXT: unlike the
    // Flow token they carry no signature, and the order id is the plain Shopify
    // number. The review path right above already refuses a phone that does not
    // own the order; the taps did not, so one of them (cancel_yes) would cancel
    // a stranger's order for anyone who could get a payload in front of us.
    // Same check, same place in the flow.
    if (!(await ownsOrder(p.orderId, phone))) {
      return log.warn('tap: phone does not own this order, ignoring', { flow: p.flow, action: p.action });
    }
    /*
     * The owner tapping "Got it" on a digest or an alert. It does nothing
     * except exist: touchInbound at the top of this handler has already
     * reopened their 24 hour window, which is the entire purpose of the button
     * (see ownerSend). Without a branch here it would fall through to the
     * ownership gate and be logged as a stranger tapping someone's order.
     */
    if (p.flow === 'O') return log.info('owner acknowledged', { action: p.action });
    if (p.flow === 'A') {
      const out = await routeFlowATap(p.orderId, p.action, phone);
      /*
       * Plan B's trigger, and it does nothing unless askMode is 'session'.
       * Their tap just opened a 24 hour window, which is the first moment a
       * free-form picker can reach them. soft, and AFTER the handler: they
       * tapped for an answer, and an extra question must never cost them it.
       */
      await soft('langOfferAfterTap', () => language.offerPickerAfterTap(phone, deps()), {});
      return out;
    }
    if (p.flow === 'C') return routeFlowCTap(p.orderId, p.action);
    /*
     * Flow R re-checks ownership STRICTLY inside onTap. ownsOrder above fails
     * open on an id it has never seen, and a Flow R payload carries a CHECKOUT
     * id, so there is never a STATE row for it and that gate always passes.
     */
    if (p.flow === 'R') return cartRecovery.onTap(p.orderId, p.action, phone, deps());
    /*
     * Flow W re-checks ownership strictly inside onTap too, and it has to: its
     * payload carries a CUSTOMER id, so ownsOrder above has never seen that id
     * and fails open on it.
     */
    if (p.flow === 'W') return subscriberOffer.onTap(p.orderId, p.action, phone, deps());
    return;
  }

  // No payload: if the phone is in an "awaiting" state, this text is the answer
  // (NDR address / RTO other reason). Otherwise a human handles it.
  const rawText = msg.text?.body;
  if (!rawText) return;

  /*
   * TWO OPEN QUESTIONS MEAN WE DO NOT GUESS.
   *
   * The awaiting slot used to be one per phone, so a customer with two orders
   * in trouble lost one question silently and their reply was read as the
   * answer to whichever survived. On the address path that is an address
   * pushed to the courier against the wrong waybill.
   *
   * Keyed by order now, and with more than one open there is no safe reading of
   * a free-text reply. Rather than ask the customer to disambiguate, which
   * needs a list, a routed payload and a parser for the answer, both questions
   * are closed and a person takes it: at one or two orders a day the owner
   * phoning is faster than the machinery, and it cannot act on the wrong order.
   */
  const open = await listAwaiting(phone);
  if (open.length > 1) {
    const orders = open.map((a) => a.orderId).join(', ');
    await soft('awaitingAmbiguous', () => sendSessionTo(phone, 'ndr_handoff', {}), {});
    await soft('awaitingAmbiguousAlert', () =>
      ownerAlert(deps(), orders, 'this customer has two open questions at once, so their reply could not be matched to an order. Call them'), {});
    await clearAwaiting(phone);
    return log.warn('awaiting: two questions open at once, handed to a person', { orders });
  }

  const awaiting = open[0];
  if (awaiting) {
    if (awaiting.type === 'address') return flowC.onAddressText(awaiting.orderId, rawText, deps());
    if (awaiting.type === 'rto_other') return flowC.onRtoOtherText(awaiting.orderId, rawText, deps());
  }
}

/*
 * Owner commands.
 *
 * This was one entry and a comment saying a map of one entry is a registry for
 * a future that has not asked for anything yet. /replace is that future asking,
 * and it brings its own verbs, so the dispatch is a map now. The two
 * /size-change spellings behave exactly as they did: same argument string, same
 * handler, same reply.
 */
const COMMANDS = {
  '/size-change': (phone, args) => variantChange.onOwnerRequest(args, deps(), phone),
  '/size-change-request': (phone, args) => variantChange.onOwnerRequest(args, deps(), phone),
  // The WHOLE line, not just the arguments: /replace has sub-verbs and flags,
  // and its parser matches the alias itself so one parser answers all three
  // spellings. /size-change takes the argument string it always took.
  '/replace': (phone, args, typed) => replace.onOwnerRequest(typed, deps(), phone),
  '/replace-order': (phone, args, typed) => replace.onOwnerRequest(typed, deps(), phone),
  '/rp': (phone, args, typed) => replace.onOwnerRequest(typed, deps(), phone),
  '/pnl': (phone, args, typed) => pnl.onOwnerRequest(typed, deps(), phone),
  // The only command that needs the attachment: it arrives as a caption on the
  // statement file itself.
  '/pnl-ledger': (phone, args, typed, document) => pnl.onLedgerUpload(typed, deps(), phone, document),
  /*
   * For the phone call that ends "just send it to me in Hindi". Sets it
   * against the ORDER'S customer, not the owner's own handset.
   */
  '/lang': async (phone, args) => {
    const r = await language.onOwnerRequest(args, deps(), phone);
    return sendSessionTo(phone, 'ops_reply', { text: r.reply });
  },
};

const OWNER_HELP = [
  'What I understand:',
  '',
  '/size-change 1214',
  'Asks the customer on order #1214 to pick a new size or colour.',
  '',
  '/replace 1214 noor m xl',
  'Books a reverse pickup of the size M and sends size XL instead. A size change is the customer s own choice, so I tell you the two-way freight, tell them the QR code and amount are coming, and book nothing until you send /replace paid 1214. Add pays:us to skip that. Also /replace status, cancel, retry, list.',
  '',
  '/pnl',
  'Last month profit and loss, as a workbook. Also /pnl 2026-10, /pnl oct, /pnl oct 2026, /pnl mtd.',
  '',
  '/pnl-ledger 2026-10',
  'Send the Delhivery statement as a file with this as its caption, to lock the actual courier charges.',
  '',
  '/lang 1214 hi',
  'Writes to that order s customer in Hindi from now on. Use en to put them back. They can also switch themselves by sending HINDI or ENGLISH.',
].join('\n');

/**
 * Who may type a command.
 *
 * The UNION of the owner alert phones and the /replace admin list, never just
 * the latter. isReplaceAdmin answers "replaceAdminPhones when it is set,
 * otherwise the owner phones", so gating this on it alone meant that setting
 * REPLACE_ADMIN_PHONES to one person silently took /size-change away from every
 * other owner phone: their command fell through to the customer branches and
 * was answered by nothing at all. /replace re-checks isReplaceAdmin itself, so
 * narrowing that list still narrows /replace and only /replace.
 */
const isAdminPhone = (phone) => config.ownerAlertPhones.includes(phone) || replace.isReplaceAdmin(phone);

async function onOwnerCommand(phone, typed, document = null) {
  const [cmd, ...rest] = typed.split(/\s+/);
  const name = cmd.toLowerCase();
  log.info('owner command', { cmd: name });
  const fn = COMMANDS[name];
  if (fn) return fn(phone, rest.join(' '), typed, document);
  return sendSessionTo(phone, 'ops_reply', {
    text: name === '/help' ? OWNER_HELP : `I do not know ${name}.\n\n${OWNER_HELP}`,
  });
}

/**
 * Does this phone own this order?
 *
 * Unknown order, or an order whose verified phone we never stored, is allowed
 * through: those predate the state row and refusing them would break real
 * customers. A STORED phone that disagrees is refused.
 */
async function ownsOrder(orderId, phone) {
  const st = await getState(orderId);
  return !st?.verifiedPhone || st.verifiedPhone === phone;
}

function routeFlowCTap(orderId, action) {
  const d = deps();
  if (action === 'ndr_reattempt') return flowC.onNdrReattempt(orderId, d);
  if (action === 'ndr_address') return flowC.onNdrAddressStart(orderId, d);
  if (action === 'ndr_cancel') return flowC.onNdrCancel(orderId, d);
  if (action.startsWith('rto_')) return flowC.onRtoReason(orderId, action.slice(4), d);
  log.info('flowC: unknown tap action', { action });
}

function routeFlowATap(orderId, action, phone) {
  const d = deps();
  // The vc* steps re-check ownership STRICTLY, where ownsOrder above fails
  // open on an order whose verified phone was never stored. Fail-open is
  // defensible for a read; these edit the order.
  const vc = variantChange.route(orderId, action, d, phone);
  if (vc) return vc;
  switch (action) {
    case 'confirm':
      return flowA.onConfirm(orderId, d);
    case 'pay_online':
      return flowA.onPayOnline(orderId, d);
    case 'cancel':
      return flowA.onCancel(orderId, d);
    case 'cancel_yes':
      return flowA.onCancelYes(orderId, d);
    case 'cancel_no':
      return flowA.onCancelNo(orderId, d);
    case 'keep_cod':
      return flowA.onKeepCod(orderId, d);
    default:
      log.info('flowA: unknown tap action', { action });
  }
}

// ---- WhatsApp delivery statuses --------------------------------------------
async function onWaStatus(m) {
  const st = m.status || {};
  const code = st.errors?.[0]?.code;
  // The delivery outcome is the ONLY evidence a send reached a handset. Without
  // this line a message Meta "accepted" but never delivered is invisible: the
  // send logs success, the order is tagged, and nothing anywhere says it failed.
  const err = st.errors?.[0];
  /*
   * HANDLED, in the one place that decides it. The log level below and the
   * alarm metric above it read the SAME predicate, so the two can never drift
   * into saying different things about the same failure.
   */
  const handled = isWindowDeliverable(code) || code === 131026;
  /*
   * Feeds the wa-whatsapp-failures alarm. Emitted with NO dimensions so it
   * matches the alarm's dimensionless metric.
   *
   * ONLY THE FAILURES THIS SERVICE DID NOT RECOVER FROM COUNT HERE.
   *
   * The three codes below already had their log level demoted for being
   * handled outcomes, but the metric kept counting them, so the alarm went on
   * emailing the owner for every one of them. Meta refuses roughly a third of
   * this store's sends with 131049 or 130472, each of which parks for the next
   * window and falls back to email, and 131026 parks the number and raises its
   * own send-failed owner alert naming the order. That is several incident
   * emails a day for behaviour that is working, which is exactly the
   * crying-wolf the log levels were demoted to stop: it taught the owner to
   * ignore the mail, and the one that matters arrives looking identical.
   *
   * Threshold 1 on what is left is deliberately kept, for the reason it was
   * set on 26 Sept: at this volume one customer we could neither reach nor
   * recover is worth an email.
   *
   * The handled ones are still counted, under their own name, so the share of
   * sends Meta refuses stays visible on a dashboard without being an incident.
   */
  if (st.status === 'failed') metric(handled ? 'MessageFailedHandled' : 'MessageFailed', 1);
  /*
   * 131049 is a WARN, not an ERROR, because it is now a HANDLED outcome rather
   * than a fault: onCartStatus parks the checkout and delivers it through the
   * next service window. The alert wiring fires an incident email on any
   * `level = "error"` line (iac/lib/stack.js), and that email reads "that step
   * did not complete, it retries automatically, then parks in the dead letter
   * queue" - all three untrue here. The step completed, nothing retries, the
   * DLQ stays empty.
   *
   * It matters because Meta refuses roughly half of this store's cart sends,
   * so leaving it at ERROR pages the owner several times a day for working
   * behaviour. Crying wolf that often is how the genuinely dead worker went
   * unnoticed for ten hours.
   *
   * Nothing is hidden: MessageFailed still feeds the wa-whatsapp-failures
   * alarm, and the WARN carries the same code, title and detail.
   */
  /*
   * 131026 joins it, for the same reason and with the same reasoning.
   * "Message undeliverable" means that handset cannot take a WhatsApp message:
   * no account on the number, or the terms never accepted. It is not a fault in
   * this service and there is nothing here to fix, so the incident email reads
   * as a dead worker when the worker is fine.
   *
   * It is also the failure we handle MOST completely: setUndeliverable parks
   * the number below, clearMarketing gives the eligibility back, and the
   * send-failed owner alert already goes out naming the order and asking the
   * owner to phone the customer. That alert is the one worth acting on, and the
   * incident email arriving beside it for the same event taught the owner to
   * ignore both.
   */
  /*
   * 130472 joins them, for the same reason. Meta holds a small share of numbers
   * out of marketing messages to measure incrementality, so a held-out number
   * refuses every marketing template and the send is not billed. Both flows now
   * park the offer against that phone and fall back to email, which makes it a
   * handled outcome like the two above; before 2026-10-26 it was neither
   * handled nor quiet, and the two it refused that day paged the owner with an
   * incident email describing retries and a dead letter queue that never
   * happened.
   */
  const level = st.status !== 'failed' ? 'info' : handled ? 'warn' : 'error';
  log[level]('wa status', {
    status: st.status,
    phone: st.recipient_id ? `+${st.recipient_id}` : undefined,
    code,
    title: err?.title,
    detail: err?.error_data?.details,
  });
  if (st.recipient_id) {
    const ph = `+${st.recipient_id}`;
    if (st.status === 'failed' && code === 131026) await setUndeliverable(ph);
    /*
     * Any failure, not just 131026: Meta accepted the message and then did not
     * deliver it, so the customer received nothing and the marketing stamp
     * written at send time is now describing a message that does not exist.
     * Rolled back for exactly the reason Flow R already gives back the phone
     * lock further down this same path.
     *
     * This does NOT re-open the message that failed. Flow R's REC row keeps
     * firstSentAt and Flow A's order state keeps its own one-shot guard, so
     * neither flow can retry into a loop against a throttle that is still on.
     * Only the person's FUTURE eligibility is restored.
     */
    if (st.status === 'failed') await soft('clearMarketing', () => clearMarketing(ph), {});
    // Delivery is the one fact that outranks a past bounce: this handset just
    // took a message. Let it undo the block rather than waiting out the expiry.
    if (st.status === 'delivered') await soft('clearUndeliverable', () => clearUndeliverable(ph), {});
  }

  /*
   * N9. WHAT THIS COSTS, counted as Meta reports it.
   *
   * Nothing said what the service spends on WhatsApp. The owner could read it
   * in WhatsApp Manager, a screen they do not otherwise use, so the largest
   * variable cost in the automation was invisible beside freight and COGS.
   *
   * READ DEFENSIVELY. `status.pricing` is Meta's field and this code has not
   * seen a live one: the push is read through optional chaining with a
   * fallback, so a shape that differs from the documentation produces an
   * `unknown` bucket rather than an exception on the delivery path. A wrong
   * count is a wrong number on a digest; a throw here is a delivery outcome
   * lost, which is the thing onWaStatus exists to record.
   *
   * Only `delivered` is billed, and only `failed` is refused, so those are the
   * only two counted.
   */
  const month = istDayKey(new Date()).slice(0, 7);
  if (st.status === 'delivered') {
    const pricing = st.pricing || {};
    const category = String(pricing.category || 'unknown').toLowerCase();
    /*
     * 11 of the first 21 deliveries counted in November 2026 landed under
     * `unknown`, which the digest then prices at nothing. Meta documents a
     * category on every billed status, so a receipt without one is a shape
     * this code does not know yet. FIELD NAMES ONLY, never values: this is
     * here to learn the shape, and a status carries the customer's number.
     */
    if (!pricing.category) {
      log.warn('wa status: delivered with no pricing category', {
        statusKeys: Object.keys(st).sort().join(','),
        pricingKeys: Object.keys(pricing).sort().join(','),
        pricingType: pricing.type,
        origin: st.conversation?.origin?.type,
      });
    }
    // `billable` is a boolean in the docs; absent means we cannot tell, and
    // assuming billable is the safe direction for a cost meter.
    const billable = pricing.billable === false ? 'free' : 'billable';
    await soft('countWaDelivered', () => countWaMessage(month, `${category}#${billable}`), {});
  } else if (st.status === 'failed' && code) {
    await soft('countWaRefused', () => countWaMessage(month, `REFUSED#${code}`), {});
  }
  if (!st.id) return;

  // EVERY outcome is recorded, not just failures. Only failures used to be, so
  // a message that reached a customer looked exactly like one that never left:
  // both had a MSG# row with no status at all. There was no way to answer "did
  // they get it?" for any order, which is why a run of silent bounces read as
  // "the confirmation job stopped working" instead of "these two numbers are
  // not on WhatsApp". updateMessageStatus only moves the status forward.
  const map = await getWamidMap(st.id);
  /*
   * A cart message's WAMID row carries cartId and no orderId, so it has to be
   * handled before the return below, and separately: everything past that
   * point tags an order and names it to the owner, and a checkout has no order
   * to tag.
   */
  if (map?.cartId) {
    /*
     * map.key is what tells the flow WHICH cart message this outcome belongs
     * to. Without it a failed reminder was handled as a failed message 1, so
     * the next inbound sent message 1 again and the 30-day lock was released.
     */
    await soft('cartMessageStatus', () => recordCartMessageStatus(map.cartId, st.id, st.status, st.errors), { wamid: st.id });
    await soft('cartStatus', () => cartRecovery.onCartStatus(map.cartId, st, new Date(), map.key), { wamid: st.id });
    return;
  }
  /*
   * A welcome offer's WAMID row carries customerId and no orderId, for the
   * same reason: everything past this point tags an order and names it to the
   * owner, and a customer id is not an order id.
   *
   * This is also where 131049 lands for Flow W: Meta accepts the send with a
   * 200 and reports the per-user cap seconds later, here, by which time both
   * lifetime locks are already written. onSubStatus gives them back.
   */
  if (map?.customerId) {
    await soft('subscriberStatus', () => subscriberOffer.onSubStatus(map.customerId, st, new Date(), deps()), { wamid: st.id });
    return;
  }
  if (!map?.orderId) return;
  await soft('updateMessageStatus', () => updateMessageStatus(map.orderId, st.id, st.status, st.errors), { wamid: st.id });
  if (st.status !== 'failed') return;

  // A send that Meta ACCEPTED is only queued. When it later fails, the order has
  // already been marked sent (codConfirmAt, reviewAsked, ...) and nothing ever
  // revisits it, so on 23 Sept every message failed 131042 "no payment method"
  // while the orders all read as confirmed. The log named a phone and a code and
  // no order, so there was no list of who to make good with afterwards.
  // Resolve the wamid, record the failure on the order, and name it to the owner.
  const d = deps();
  const stateRow = await getState(map.orderId);
  const orderName = stateRow?.name || map.orderId;

  /*
   * A REFUSED MARKETING OFFER IS NOT A CUSTOMER WHO WAS NOT TOLD.
   *
   * Everything below treats any failure on an order wamid the same way: tag the
   * order wa-undeliverable and tell the owner "This customer has not been told.
   * Contact them." For the OPTIONAL prepaid_offer that is simply untrue. The
   * cod_confirm reached them; it was the discount that bounced, and Meta
   * refuses roughly a third of this store's marketing sends with 131049 or
   * 130472. #1251 and #1249 carry wa-cod-sent AND wa-undeliverable with no
   * confirm tap, which is this shape.
   *
   * So it is recorded on the order and PARKED against the phone, the way Flows
   * R and W already park theirs, and delivered free-form the moment the
   * customer writes in. Nothing is hidden: offerFailed keeps the code.
   *
   * A UTILITY key with an unhandled code is untouched by this and still tags
   * and alerts, which is the case that matters: cod_confirm failing 131026 IS
   * a customer who heard nothing.
   */
  /*
   * A PICKER THAT FAILED IS NOT A CUSTOMER WHO WAS NOT TOLD.
   *
   * Everything below tags the order wa-undeliverable and tells the owner "this
   * customer has not been told, contact them". For language_select that is
   * simply false: nothing has been said about the order yet, and the thing
   * that matters is that the CONFIRMATION now goes out without waiting five
   * minutes for an answer that cannot arrive.
   *
   * langAskFailed is what makes languageGate return 'go' on the next pass, so
   * the confirmation leaves in English immediately and is not asked again for
   * this order. No tag, no alert, no owner action needed.
   */
  if (map.key === 'language_select') {
    await soft('langAskFailed', () => patchFlowA(map.orderId, { langAskFailed: code || 'unknown' }), {
      orderId: map.orderId,
    });
    await soft('langAskFailedConfirm', () => flowA.onCodTimer(map.orderId, d), { orderId: map.orderId });
    metric('LangAskUndelivered', 1, {});
    log.warn('wa status: the language picker did not arrive, confirming in English now', {
      orderId: map.orderId,
      code,
    });
    return;
  }

  if (map.key === 'prepaid_offer' || isWindowDeliverable(code)) {
    await soft('flowAOfferFailed', () => patchFlowA(map.orderId, { offerFailed: code || 'unknown' }), {
      orderId: map.orderId,
    });
    const ph = st.recipient_id ? `+${st.recipient_id}` : stateRow?.verifiedPhone;
    if (map.key === 'prepaid_offer' && ph) {
      const link = await flowA.currentPaylink(map.orderId);
      await soft('parkOffer', () => parkOffer(ph, map.orderId, link?.expiresAt ? link.expiresAt * 1000 : null), {
        orderId: map.orderId,
      });
    }
    log.warn('wa status: marketing offer refused, parked for the next window', {
      orderId: map.orderId,
      key: map.key,
      code,
    });
    return;
  }

  // The order carries a tag saying we messaged this customer (wa-cod-sent,
  // wa-order-confirmed). That tag is written when Meta ACCEPTS the send, and
  // acceptance is not delivery, so the Shopify admin showed "messaged" for
  // customers who got nothing and the daily digest counted them as reached.
  // One tag, on the order, is what makes this recoverable by a human: the owner
  // can filter the admin for it and phone them.
  await soft(
    'tagsAdd:wa-undeliverable',
    () => d.clients.shopify.tagsAdd(`gid://shopify/Order/${map.orderId}`, ['wa-undeliverable']),
    { orderId: map.orderId },
  );
  // Stamped as well as tagged, so the digest counts the customers who were not
  // reached YESTERDAY rather than every order that still carries the tag.
  await soft('stampUndeliverable', () => patchFlowA(map.orderId, { undeliverableAt: new Date().toISOString() }), {
    orderId: map.orderId,
  });
  // Once per order per message kind: a template that failed for an account-wide
  // reason fails for every order at once, and the owner needs one line each, not
  // one per retry.
  await soft('sendFailedAlert', () =>
    runOnce(map.orderId, `send-failed:${map.key || 'unknown'}`, async () => {
      await ownerAlert(
        d,
        orderName,
        `the ${map.key || 'WhatsApp'} message was accepted by WhatsApp and then FAILED to deliver (${code || 'no code'}: ${err?.title || 'unknown'}). This customer has not been told. Contact them and resend once the cause is fixed`,
      );
      return { alerted: true };
    }),
    { orderId: map.orderId, wamid: st.id },
  );
}

// ---- Delhivery courier events (poll or push) --------------------------------
async function onDelhivery(m) {
  const map = await getAwbMap(m.awb);
  if (!map) return log.info('delhivery: unknown AWB', {});
  const orderId = map.orderId;
  /*
   * Two message shapes reach here. The push webhook nests everything under
   * `shipment`; the poller sends the mapper's inputs flat. Read flat first and
   * fall back, so neither source loses a field: reading ONLY the nested shape
   * meant every polled event arrived with statusType undefined, and the poller
   * is the only live source (the push is still not enabled by Delhivery, 2
   * invocations in 30 days against the poller's 312).
   */
  const state = mapCourierStatus({
    status: m.status,
    statusType: m.statusType ?? m.shipment?.Status?.StatusType,
    instructions: m.instructions ?? m.shipment?.Status?.Instructions,
    statusCode: m.statusCode ?? m.shipment?.Status?.StatusCode,
  });
  if (state === 'DELIVERED') return flowB.onDelivered(orderId, m.at || null, deps());
  if (state === 'NDR') return flowC.onNdr(orderId, deps(), { attemptAt: m.at || null });
  // N1. The last moment an NDR is preventable: the parcel is with the rider.
  if (state === 'OUT_FOR_DELIVERY') return flowC.onOutForDelivery(orderId, deps(), { awb: m.awb });
  /*
   * RTO_DELIVERED routes here too. It is the same event one leg later, and the
   * poller drops an AWB from the GSI as soon as it turns terminal, so whichever
   * of the two we observe first is the only one we will ever see. Landing on
   * RTO_DELIVERED with no branch meant a return that completed inside a polling
   * gap was never asked about at all. onRto is idempotent (runOnce on the tag,
   * a deterministic timer name, and onRtoTimer guards on rtoReasonAskedAt), so
   * seeing both legs still asks once.
   */
  if (state === 'RTO_INITIATED' || state === 'RTO_DELIVERED') return flowC.onRto(orderId, deps());
  /*
   * LOST was silent in both directions. Delhivery has lost the parcel, which
   * needs a claim raised and a reshipment decided, and nothing anywhere said it
   * had happened: no alert, no tag, and the AWB dropped out of tracking because
   * LOST is terminal. The customer is NOT messaged from here, because what
   * happens next is the owner's decision, not a template.
   */
  if (state === 'LOST') {
    const d = deps();
    const st = await getState(orderId);
    return soft('courierLost', () =>
      runOnce(orderId, 'courier-lost', async () => {
        await d.clients.shopify.tagsAdd(`gid://shopify/Order/${orderId}`, ['wa-courier-lost']);
        await ownerAlert(d, st?.name || orderId, 'lost in transit: raise a Delhivery claim and reship');
        return { alerted: true };
      }),
      { orderId, awb: m.awb },
    );
  }
}

// ---- Razorpay ---------------------------------------------------------------
async function onRazorpay(m) {
  if (m.event !== 'payment_link.paid') return; // expired/cancelled: link lifecycle already handled
  const orderId = m.entity?.notes?.shopify_order_id;
  if (!orderId) {
    log.warn('razorpay paid without order id in notes');
    return;
  }
  return flowA.onPaymentPaid(orderId, m.entity, deps());
}

// ---- timers -----------------------------------------------------------------
async function onTimer(m) {
  const d = deps();
  if (m.flow === 'A') {
    switch (m.step) {
      case 'cod':
        return flowA.onCodTimer(m.orderId, d);
      /*
       * The language wait is up. Same handler: onCodTimer re-reads the order,
       * finds langAskAt stamped and the deadline passed, and sends the
       * confirmation in whatever language the customer did or did not choose.
       */
      case 'lang_wait':
        return flowA.onCodTimer(m.orderId, d);
      case 'reminder':
        return flowA.onReminder(m.orderId, d);
      case 'fallback':
        return flowA.onFallback(m.orderId, d);
      case 'highrisk':
        return flowA.onHighRisk(m.orderId, d);
      default:
        return log.info('timer: unknown A step', { step: m.step });
    }
  }
  if (m.flow === 'B') {
    if (m.step === 'review_ask') return flowB.onReviewTimer(m.orderId, d);
    if (m.step === 'review_reminder') return flowB.onReviewReminder(m.orderId, d);
    return log.info('timer: unknown B step', { step: m.step });
  }
  if (m.flow === 'C') {
    if (m.step === 'ndr') return flowC.onNdr(m.orderId, d, { attemptAt: m.attemptAt || null });
    if (m.step === 'rto_reason') return flowC.onRtoTimer(m.orderId, d);
    return log.info('timer: unknown C step', { step: m.step });
  }
  // Flow R carries the CHECKOUT id in the orderId slot: a timer is named
  // (flow, id, step) and an abandoned checkout has no order to name it after.
  if (m.flow === 'R') {
    if (m.step === 'second') return cartRecovery.onSecond(m.orderId, d);
    if (m.step === 'third') return cartRecovery.onThird(m.orderId, d);
    // 'final' was the two-message flow's reminder. Nothing arms it any more;
    // one that was already armed when the sequence changed is acked and dropped.
    return log.info('timer: R step not handled', { step: m.step });
  }
  // Flow W carries the CUSTOMER id in the orderId slot, for the same reason
  // Flow R carries a checkout id: a timer is named (flow, id, step) and a
  // welcome offer has no order to name itself after. Its one timer is the
  // deferred first message, armed when the sweep lands outside the window.
  if (m.flow === 'W') {
    if (m.step === 'first') return subscriberOffer.onFirst(m.orderId, d);
    return log.info('timer: unknown W step', { step: m.step });
  }
}

// ---- WhatsApp template status changes ---------------------------------------
/**
 * Meta approved, rejected, paused or disabled one of our templates.
 *
 * A paused or rejected template stops customer messages, and for the keys with
 * no LEGACY fallback (order_shipped, delivered_review, review_reminder) it stops
 * them silently. This is the only advance warning Meta gives, so it goes
 * straight to the owner rather than into a log nobody reads.
 */
const TEMPLATE_BAD = new Set(['REJECTED', 'PAUSED', 'DISABLED', 'FLAGGED', 'PENDING_DELETION']);

async function onTemplateStatus(m) {
  const bad = TEMPLATE_BAD.has(String(m.event || '').toUpperCase());
  log[bad ? 'error' : 'info']('wa template status', { name: m.name, event: m.event, reason: m.reason, language: m.language });
  metric('TemplateStatus', 1, { event: m.event || 'unknown' });
  if (!bad) return;
  const noFallback = NO_FALLBACK.has(m.name);
  /*
   * A HINDI TEMPLATE IS A DIFFERENT PIECE OF NEWS, and gets said differently.
   *
   * "those messages stop completely" and "the previous version is being sent"
   * are both wrong for Hindi: there is no previous Hindi version, and nothing
   * stops, because send.mjs sends the ENGLISH template for exactly the codes a
   * rejected or paused template produces. The customer gets the message, in
   * the other language. Reporting that in the same words as a dead order
   * confirmation is how an owner learns to ignore both.
   */
  const consequence = HI_NAMES.has(m.name)
    ? ' This is the HINDI version. English is being sent to those customers meanwhile, so nothing has stopped: they get the message, in the other language.'
    : noFallback
      ? ' This one has NO older version to fall back on, so those messages stop completely until it is fixed.'
      : ' The previous version is being sent meanwhile.';
  await soft('templateStatusAlert', () =>
    ownerAlert(deps(), m.name || 'template',
      `WhatsApp has set the ${m.name} template to ${m.event}${m.reason ? ` (${m.reason})` : ''}.${consequence}`),
    { name: m.name, event: m.event },
  );
}

/*
 * N10. The three Meta health fields, and the customer preference one.
 *
 * All four were acked and thrown away, so each of these changed silently:
 *
 *   a template MOVED TO MARKETING, which costs about seven times more per send
 *     and brings the per-user cap behind 131049 with it. On cod_confirm that is
 *     the order confirmation becoming capped marketing.
 *   a template's QUALITY dropping, which is the step before Meta pauses it.
 *   the NUMBER's quality or messaging limit changing, which caps how many
 *     distinct people a day can be reached at all.
 *   a customer turning marketing off IN WHATSAPP, having never sent us STOP.
 */
const URGENT_TEMPLATES = new Set(['cod_confirm', 'order_confirmed', 'order_shipped', 'ndr_action']);

async function onTemplateCategory(m) {
  const to = String(m.to || '').toUpperCase();
  const name = String(m.name || '');
  // The registry key, not the versioned name: cod_confirm_v3 -> cod_confirm,
  // and cod_confirm_hi_v1 -> cod_confirm, which is the half that was missing.
  const key = KEY_BY_NAME.get(name) || name;
  const urgent = to === 'MARKETING' && URGENT_TEMPLATES.has(key);
  log[urgent ? 'error' : 'warn']('wa template category changed', { name, from: m.from, to: m.to });
  metric('TemplateCategoryChanged', 1, { to: to || 'unknown' });
  await soft('templateCategoryAlert', () =>
    runOnce(`tplcat:${name}`, `cat:${to}:${istDayKey(new Date())}`, () =>
      ownerAlert(
        deps(),
        name || 'template',
        `${urgent ? 'URGENT: ' : ''}Meta moved the ${name} template from ${m.from || 'unknown'} to ${m.to || 'unknown'}.` +
          (to === 'MARKETING'
            ? ' MARKETING costs about seven times more per message and is capped per customer, so some of these will now be refused outright.'
            : ''),
      )), {});
}

async function onTemplateQuality(m) {
  const score = String(m.score || '').toUpperCase();
  const bad = score === 'RED' || score === 'YELLOW';
  log[bad ? 'error' : 'info']('wa template quality', { name: m.name, score, previous: m.previous });
  metric('TemplateQuality', 1, { score: score || 'unknown' });
  if (!bad) return;
  await soft('templateQualityAlert', () =>
    runOnce(`tplq:${m.name}`, `q:${score}:${istDayKey(new Date())}`, () =>
      ownerAlert(deps(), m.name || 'template', `the ${m.name} template's quality is ${score} at Meta. RED is the step before they pause it, which stops those messages completely`)), {});
}

async function onPhoneQuality(m) {
  log.error('wa phone quality', { event: m.event, limit: m.limit });
  metric('PhoneQuality', 1, { event: String(m.event || 'unknown') });
  await soft('phoneQualityAlert', () =>
    runOnce('waba:phone', `pq:${m.event}:${m.limit}:${istDayKey(new Date())}`, () =>
      ownerAlert(deps(), 'WhatsApp number', `Meta reports ${m.event || 'a change'} on the business number, messaging limit now ${m.limit || 'unknown'}. This caps how many different people a day we can reach at all`)), {});
}

async function onUserPreference(m) {
  const off = String(m.value || '').toLowerCase() === 'stop';
  if (String(m.category || 'marketing').toLowerCase() !== 'marketing') return;
  await setMarketingOptOut(m.from, off);
  log.info('wa user preference', { phone: maskPhone(m.from), marketing: off ? 'off' : 'on' });
  metric('UserPreference', 1, { value: off ? 'stop' : 'resume' });
}

async function onCart(m) {
  if (m.step === 'second') return cartRecovery.onSecond(m.checkoutId, deps());
  if (m.step === 'third') return cartRecovery.onThird(m.checkoutId, deps());
  return cartRecovery.onFirst(m.checkoutId, deps());
}

async function onSubOffer(m) {
  return subscriberOffer.onFirst(m.customerId, deps());
}

const routes = {
  shopify: onShopify,
  /*
   * A checkout, not an order. It carries the COD King verified number in
   * note_attributes and is how Flow R learns about a shopper without having to
   * watch COD King's user interface for it.
   */
  checkout: (m) => cartRecovery.onCheckoutSeen(m.payload, deps()),
  cart: onCart,
  suboffer: onSubOffer,
  wa_inbound: onWaInbound,
  wa_status: onWaStatus,
  /*
   * N2. The owner answered this customer by hand, from the WhatsApp Business
   * app. Hold every business-initiated template to that number for a while:
   * nothing is more jarring than an automated message landing in the middle of
   * a real conversation, and the service cannot see that conversation except
   * through these echoes.
   *
   * Deliberately does NOT touchInbound. The customer did not write to us, our
   * own colleague did, and treating it as a 24 hour window would let a template
   * go out on the strength of our own message.
   */
  wa_echo: async (m) => {
    if (!m.to) return;
    const until = addHours(new Date(), RULES.humanTakeoverHours).toISOString();
    await setHumanTakeover(m.to, until);
    log.info('human takeover: the owner replied by hand', { phone: maskPhone(m.to), until });
  },
  wa_template_status: onTemplateStatus,
  wa_template_category: onTemplateCategory,
  wa_template_quality: onTemplateQuality,
  wa_phone_quality: onPhoneQuality,
  wa_user_preference: onUserPreference,
  razorpay: onRazorpay,
  delhivery: onDelhivery,
  timer: onTimer,
};

async function handleMessage(message) {
  const fn = routes[message.kind];
  if (!fn) {
    log.info('worker: no handler for kind, acking', { kind: message.kind });
    return;
  }
  await fn(message);
  metric('WorkerHandled', 1, { kind: message.kind });
}

/**
 * The error boundary. One record at a time (batch size 1), so a failure is
 * always reported back as exactly that record and SQS redelivers only it.
 *
 * Nothing is swallowed here: a throw means the work did not complete, and the
 * flow handlers are written so that redelivering is safe. After
 * maxReceiveCount attempts the record lands in the DLQ, which is alarmed.
 */
export const handler = async (event) => {
  const failures = [];
  for (const record of event.Records || []) {
    let message;
    try {
      message = JSON.parse(record.body);
    } catch (e) {
      // Unparseable: redelivering it would fail identically forever, so it is
      // dropped rather than left to poison its message group.
      log.error('worker: bad message body, dropping', { err: e.message, body: String(record.body).slice(0, 300) });
      metric('WorkerError', 1, { kind: 'unparseable' });
      continue;
    }
    try {
      await handleMessage(message);
    } catch (e) {
      // Everything a human needs to act on this without opening the console
      // first. attempt says how close this is to the DLQ.
      const attempt = Number(record.attributes?.ApproximateReceiveCount || 0);
      log.error('worker: message failed', {
        kind: message.kind,
        orderId: message.orderId || message.entity?.notes?.shopify_order_id,
        flow: message.flow,
        step: message.step,
        topic: message.topic,
        attempt,
        lastAttempt: attempt >= 5,
        err: e.message,
        stack: String(e.stack || '').split('\n').slice(0, 4).join(' | '),
      });
      metric('WorkerError', 1, { kind: message.kind || 'unknown' });
      failures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: failures };
};

export { routes };
