# Morpaankh codebase audit

Done 2026-11-14. Covers the storefront theme and the WhatsApp automation service.
Section 1 (the map) was written before any code was changed. Sections 2 to 5 are the
results: what was measured, what was found, what was fixed and what is left for a decision.

**Everything is deployed** (2026-11-14, about 17:06 IST) and verified, see section 6. The
commits are local only: 10 on `feat/wa-language`, 1 theme commit on `main`. Nothing has
been pushed to GitHub.

Two worktrees of one repository hold the code:

| What | Path | Branch |
|---|---|---|
| Storefront theme (live) | `garment-seller/theme/` | `main` |
| WhatsApp automation (live) | `garment-seller-pnl/whatsapp-automation/` | `feat/wa-language` |
| Meta outcomes sync (live, separate Lambda) | `garment-seller/meta-outcomes/` | `main` |
| Shiprocket service (never deployed, superseded by Delhivery) | `garment-seller/shipping-integration/` | `main` |
| Admin scripts | `garment-seller/scripts/` | `main` |

`feat/wa-language` is 255 commits ahead of `main` and 33 behind. Its own `theme/` copy is
stale (33 files differ). The live theme is the one on `main`.

---

## 1. Map

### 1.1 WhatsApp automation: infrastructure

One CDK stack, `WaAutomation`, region ap-south-1. Source of truth: `iac/lib/stack.js`.

| Resource | Detail |
|---|---|
| DynamoDB `wa-automation` | Single table, `PK`/`SK`, on demand, PITR, TTL on `expiresAt`. GSI1 on `activeShipment`. GSI2 sparse on `kind` + `kindAt`. |
| SQS `wa-automation.fifo` | Content-based dedup on, visibility 360 s, DLQ after 5 receives. |
| SQS `wa-automation-dlq.fifo` | 14 day retention. |
| Secrets Manager `wa-automation/secrets` | One JSON blob, cached 5 minutes per container. |
| S3 `Reports` | Private, versioned. P&L workbooks, snapshots, uploaded ledgers. |
| HTTP API `wa-automation` | 11 routes. Per-route throttles on the 5 public ones. |
| EventBridge rules | 7 recurring (below). |
| EventBridge Scheduler | One-shot timers that enqueue onto the FIFO queue. |
| SNS `wa-automation-alerts` | Alarm email. |
| Lambda layer `PnlLayer` | `exceljs` only, 51 MB unpacked. Attached to `wa-pnl-report` alone. |

All 16 functions share one code asset (1.9 MB in 131 files at the start of this audit), Node 24, arm64, 256 MB unless noted.

### 1.2 Entry points

**HTTP (API Gateway)**

| Route | Function | Auth | Does |
|---|---|---|---|
| `POST /webhooks/shopify` | `wa-ingest-shopify` | HMAC + shop domain | orders, fulfillments, fulfillment events, checkouts |
| `GET, POST /webhooks/whatsapp` | `wa-ingest-whatsapp` | `X-Hub-Signature-256` | inbound messages, statuses, echoes, template and quality events |
| `POST /webhooks/razorpay` | `wa-ingest-razorpay` | HMAC | `payment_link.paid` |
| `POST /webhooks/delhivery` | `wa-ingest-delhivery` | shared secret header | tracking pushes |
| `GET /p/{token}` | `wa-pay-redirect` | opaque token | pay link redirect |
| `GET /r/{token}` | `wa-cart-redirect` | opaque token | cart recovery link, counts real taps |
| `GET /w/{token}` | `wa-w-redirect` | opaque token | subscriber offer link (no secret access) |
| `GET /onboarding`, `POST /onboarding/exchange` | `wa-onboarding` | one-time | WhatsApp embedded signup |
| `POST /subscribe` | `wa-subscribe` | origin allowlist, honeypot, rate limits | storefront signup popup |
| `POST /cart-capture` | `wa-cart-capture` | origin allowlist, rate limits (no secret access) | storefront cart snapshot |

Every signed webhook goes through `src/ingest/base.mjs`: verify, parse, map to items,
`markSeen` (conditional put on `EVENT#<provider>#<id>`, 7 day TTL), enqueue with an explicit
FIFO dedup id, answer 200. A failed enqueue un-marks and answers 502.

**Queue**

`wa-worker` (60 s, batch size 1, partial batch failures) routes by `message.kind`:
`shopify`, `checkout`, `cart`, `suboffer`, `wa_inbound`, `wa_status`, `wa_echo`,
`wa_template_status`, `wa_template_category`, `wa_template_quality`, `wa_phone_quality`,
`wa_user_preference`, `razorpay`, `delhivery`, `timer`.

Message groups: `order:<id>`, `phone:+<n>`, `checkout:<token>`, `template:<name>`,
`waba:phone`, `awb:<n>`, `paylink:<id>`. Ordering holds inside a group only.

**Schedules**

| Rule | When (IST) | Target | Does |
|---|---|---|---|
| `PollRule` | hourly 08:00 to 22:00 | `wa-poll-delhivery` | track active AWBs |
| `ReconcileRule` | 02:30 daily | `wa-reconcile` mode `full` | order sweep, webhook subscriptions, re-track, review sweep, code cleanup |
| `ReconcileOrdersRule` | every 10 min | `wa-reconcile` mode `orders` | re-arm orders with no confirmation |
| `CartSweepRule` | every 5 min | `wa-reconcile` mode `carts` | abandoned cart sweep (self-gated to its send window) |
| `SubscriberSweepRule` | 11:00 daily | `wa-reconcile` mode `subscribers` | welcome offer for yesterday's signups |
| `DigestRule` | 09:30 daily | `wa-digest` | owner digest |
| `PnlMonthlyRule` | 7th, 09:00 | `wa-pnl-report` (10 min, 1024 MB) | monthly P&L workbook |

**Out of band**: `wa-error-reporter` receives two CloudWatch subscription filters per
function log group and emails the error lines.

**Owner commands** (WhatsApp, admin phones only): `/size-change`, `/replace` (+ `status`,
`cancel`, `paid`, `retry`, `list`), `/pnl`, `/pnl-ledger`, `/lang`, `/help`.

### 1.3 Flows

| Flow | Trigger | Runner | Customer messages |
|---|---|---|---|
| A: order confirmation and COD to prepaid | `orders/create`, timers `cod`, `lang_wait`, `reminder`, `fallback`, `highrisk`, taps, `payment_link.paid` | `src/worker/flowA.run.mjs` | `language_select`, `cod_confirm` or `order_confirmed`, reminder, prepaid offer, shipped |
| Language picker | inside Flow A, taps, keywords `HINDI`/`ENGLISH` | `src/worker/language.run.mjs` | picker, acknowledgement |
| Variant change | tap on a confirmation, `/size-change` | `src/worker/variantChange.run.mjs` | list pickers, confirm |
| B: delivered and review | delivered event, timers `review_ask`, `review_reminder`, Flow submit | `src/worker/flowB.run.mjs` | review ask, reminder, thank-you code |
| C: NDR and RTO | failed attempt, out for delivery, RTO, taps, free text | `src/worker/flowC.run.mjs` | NDR action, address capture, RTO reason |
| R: cart recovery | `checkouts/*`, storefront `/cart-capture`, sweep, timer `final` | `src/worker/cartRecovery.run.mjs` | first nudge, final nudge |
| W: subscriber welcome offer | daily sweep, timer `first` | `src/worker/subscriberOffer.run.mjs` | welcome offer (WhatsApp, else email) |
| Replacement shipments | `/replace` | `src/worker/replace.run.mjs` | pickup booked, label, payment ask |
| P&L | `/pnl`, schedule | `src/worker/pnl.run.mjs`, `src/pnl/*`, `src/domain/pnl/*` | none (owner only) |
| Ops | alarms, digest, error reporter | `src/timers/digest.mjs`, `src/ops/error-reporter.mjs` | none (owner only) |

All customer copy lives in `messages/` (65 template definitions: 41 English, 24 Hindi; 17
marketing, 48 utility; plus free-form session twins).

Live switches (`iac/cdk.json`): `dryRun=false`, no send allowlist, flows A, B, C, R, W on,
conversion verified, variant change on, replace mode `live`, P&L on.

### 1.4 Integrations

| System | Direction | Client | Used for |
|---|---|---|---|
| Meta WhatsApp Cloud API (Graph v25.0) | out | `src/clients/whatsapp.mjs` | templates, session messages, media, template list |
| Meta webhooks | in | `src/ingest/whatsapp.mjs` | messages, statuses, template and quality events |
| Meta Marketing API | out | `src/pnl/sources/meta.mjs` | ad spend for the P&L |
| Shopify Admin GraphQL | out | `src/clients/shopify.mjs` (1,684 lines) | orders, tags, metafields, edits, refunds, discounts, customers, abandoned checkouts, webhook subscriptions |
| Shopify webhooks | in | `src/ingest/shopify.mjs` | orders, fulfillments, checkouts |
| Razorpay | out + in | `src/clients/razorpay.mjs`, `src/ingest/razorpay.mjs` | payment links, paid webhook |
| Delhivery | out + in | `src/clients/courier.mjs`, `src/clients/logistics/delhivery.mjs`, `src/ingest/delhivery.mjs` | tracking, NDR actions, bookings, labels, charges |
| AWS SES v2 | out | `src/clients/email.mjs` | subscriber offer email, digest, P&L workbook |
| Cloudflare Turnstile | out | `src/ingest/subscribe.mjs` | optional signup check (secret not set) |
| COD King (Shopify app) | none (reads its cart attributes) | `src/domain/order.mjs`, `src/lib/phone.mjs` | OTP-verified phone, COD fee, partial payment |

### 1.5 Data paths (DynamoDB)

| Key | Holds | Written by |
|---|---|---|
| `ORDER#<id>` / `STATE` | per-order flow state, optimistic `version` | all flows |
| `ORDER#<id>` / `SIDE#<action>` | run-once record + result | `runOnce` |
| `ORDER#<id>` / `MSG#<wamid>` | one sent message and its status history | `recordMessage`, `onWaStatus` |
| `PHONE#<n>` / `PROFILE` | opt-out, window, language, undeliverable, marketing cap, awaiting | `src/store/phoneProfile.mjs` |
| `PHONE#<n>` / `OFFERWAIT` | parked prepaid offer | Flow A |
| `EVENT#<provider>#<id>` / `DEDUP` | webhook dedupe, 7 days | ingest |
| `WAMID#<id>` / `MAP`, `AWB#<n>` / `MAP`, `PAYLINK#<id>` / `MAP`, `PAYTOKEN#<t>` / `MAP` | reverse lookups | senders |
| `CART#`, `CAPCART#`, `CARTLINK#`, `CARTREC#*` | cart recovery | Flow R |
| `SUBOFFER#*`, `SUBLINK#`, `SUBCODE#` | subscriber offer | Flow W |
| `REPL#*`, `REPLAWB#` | replacements | `/replace` |
| `PNL#<month>` / `LOCK` | P&L run lock | P&L |
| `RATE#*` | per-IP and per-phone limits | public intake |
| `WACOUNT#<month>` | billed, free and refused message counters | `onWaStatus`, `sendBest` |
| `ERRALERT#*` | error email throttle | error reporter |
| `DELHIVERY#PUSH` / `LAST` | last push heartbeat | Delhivery ingest |

### 1.6 Storefront theme

Dawn-based Liquid theme, 219 assets, 75 sections, 53 snippets, 21 templates. Live theme id
`189198631284`, store `yaaijv-6p.myshopify.com`, domain `www.morpaankh.in`. Shopify renders
every page on its servers; there is no build step, no bundler and no SSR or ISR choice to
make. Caching is Shopify's CDN.

**Every page** (`layout/theme.liquid`): blocking CSS `base.css`, `theme-variables.css`,
`tapi-ux.css`; deferred JS `constants`, `pubsub`, `global`, `details-disclosure`,
`details-modal`, `search-form`, `tapi-motion`, `tapi-ux`, `tapi-analytics`; Google Fonts
(Cormorant Garamond, Marcellus, Inter) loaded async; cart drawer or notification; trust
marquee; mobile bottom nav.

**Templates**: home (`index.json`), product, collection (+ `all`, `best-sellers`),
list-collections, cart, search, page (+ contact, fabric-guide, sign-in, track-order,
wishlist), blog, article, customer pages, 404, password, gift card.

**Browser to network**

| Script | Calls | Why |
|---|---|---|
| `tapi-subscribe.js` | `POST <api>/subscribe` | signup popup save |
| `tapi-cart-capture.js` | `GET /cart.js`, `POST <api>/cart-capture` | cart snapshot for Flow R |
| `tapi-offers.js` | `POST /cart/update.js` | apply a discount code |
| `tapi-ux.js` | `GET /cart.js`, `POST /cart/add` | bottom nav count, wishlist add |
| `tapi-story.js` | `POST /cart/add`, `GET /cart.js` | Watch and Buy |
| `tapi-analytics.js` | `GET /cart.js` | GA4 and Meta events |
| `cart.js`, `product-form.js`, `global.js` | Shopify cart and section rendering APIs | Dawn stock |

`<api>` is `https://dqpboq7r05.execute-api.ap-south-1.amazonaws.com`.

Third parties injected outside the theme: COD King (OTP popup, partial payment), Shopify
`content_for_header` (wallet buttons, perf kit, analytics), the GA4 customer-events pixel,
Meta's channel pixel.

### 1.7 Sibling services

- `meta-outcomes/`: Lambda, 11:00 and 17:00 IST. Reads Shopify orders, sends
  `DeliveredPurchase` to Meta CAPI and maintains two custom audiences. Has its own alarms.
- `shipping-integration/`: Shiprocket-era Node service, last touched 2026-07-03, never
  deployed. Delhivery replaced it.
- `scripts/`: one-off catalogue setup scripts plus three live helpers
  (`sync-offers.mjs`, `check-subscribe-popup.mjs`, `check-cart-capture.mjs`).

---

## 2. Measured, before and after

| Metric | Before | After |
|---|---|---|
| Automation tests | 3,055 in 75 files | 3,069 in 76 files, all passing |
| Typecheck | clean | clean |
| Linter | none | `npm run lint`: 125 files, nothing unused (it found 20 on its first run) |
| `synth:check` | 11 checks | 14 checks, all passing |
| Lambda code bundle (each of 16 functions) | 1,936 KB, 131 files | 1,448 KB, 103 files |
| DynamoDB reads for one COD order, order to delivery | 36 | 26 |
| DynamoDB writes for the same order | 19 | 20 (one added on purpose, see finding 7) |
| Full-table scans per order webhook | 1 | 0 |
| Shopify calls for the same order | 6 | 6 |
| Billed WhatsApp templates for the same order | 1 | 1 |
| Storefront cart requests per page view, empty cart | 2 | 0 |
| Storefront cart requests per page view, cart with items | 2 | 1 |
| Render-blocking CSS as Shopify serves it (minified, gzip) | 29.5 KB | 29.5 KB |

The per-order numbers come from `src/callBudget.test.mjs`, which drives one ordinary COD
order through the real handlers (order webhook, confirmation, delivery receipt, Confirm tap,
dispatch, delivered) and now fails if the counts rise.

**Live table, the 7 days to 2026-11-14 (before any of this is deployed):** 1,180 Scan calls
against 379 Query calls; about 12,000 read units a day against about 250 write units. A scan
of the 660 KB table costs roughly 80 read units, so scans were almost all of the read bill.
The "after" figure for the live table cannot exist until the changes are deployed.

**Lighthouse was not run.** The keyless PageSpeed quota was exhausted and the storefront
answers scripted fetches with 403. After the deploy the live homepage was measured once in
desktop Chrome instead (section 6). That is one load on one connection, not a mobile lab
test.

**Honest scale.** The AWS bill for this service is about USD 1.50 a month, and the read
savings are cents today. They matter because scan cost grows with the table and the scans ran
on a timer. The money that is actually spent is Meta's per-message charge, and there the
service was already doing the right thing (finding 6).

---

## 3. Findings, ranked by impact

Status is one of **fixed** (committed, with a test that fails on the old code), **open**
(left on purpose, reason given) or **decision** (needs yours, listed again in section 5).

### Reliability

1. **Profile reads were never strongly consistent.** fixed, `44f3af3`.
   `table.get` dropped its options argument, so the `{ consistent: true }` that the profile
   store passes on purpose never reached DynamoDB. The memory backend ignores the flag, so
   no test could see it. The effect is the one the code's own comment warns about: English
   sent seconds after a customer taps Hindi, and a STOP missed by a read moments later.
2. **A nested state patch could drop a field.** fixed, `44f3af3`.
   `patchFlowA/B/C` read the state, merged, then wrote, and the version check covered only
   the write's own second read. Order events queue by order and message statuses queue by
   phone, so two handlers can write one order's state at once. Reproduced in a test against
   a fake DynamoDB: the later writer overwrote the earlier one's field. A lost
   `codConfirmAt` lets the 10 minute sweep re-arm a confirmation. `setAwaiting` and
   `clearAwaiting` had the same shape. All now go through a new atomic `table.mutate`.
3. **The DynamoDB client had no timeout.** fixed, `44f3af3`.
   It was the only AWS client built without one, and the busiest. A hung call held an ingest
   for 30 seconds (Shopify gives up at 5) or blocked an order's queue group for 6 minutes. A
   source check now refuses any AWS client without a timeout.
4. **A finished shipment lost its expiry.** fixed, `77fceff`.
   Taking a waybill out of the tracking index rewrote its row without `expiresAt`, so the
   row then lived for ever. One such row is on the live table.
5. **A parked event could sit unseen.** fixed, `ed5d3af`.
   The dead-letter alarm notifies once and is silent while it stays in alarm; on 13 Nov a
   paid-link webhook sat for 21 hours. The daily digest now opens with the count whenever
   the queue is not empty. One additive, read-only IAM statement.

### Cost per message and per run

6. **Meta's pricing claim checked, and it holds.** no change needed.
   Meta's own pricing page confirms that since 1 Oct 2026 a utility template inside an open
   24 hour window is billed again, and each number gets 1,000 free free-form messages a
   month. The service already sends free-form inside the window and a template only outside
   it. In the measured journey 2 of 3 customer messages are free.
7. **The free-message allowance was undercounted.** fixed, `8807acd`.
   The counter sat in one caller of the send function. Every reply to a tap and every owner
   alert in an open window was missed, so the digest's "N of 1,000 free" showed a fraction
   of the truth. Counted at the single exit point now, at the cost of one write.
8. **Five scan fallbacks were most of the read bill.** fixed, `894c475`.
   Each was a full-table scan kept "until the index backfill has run", and each fired on
   every empty query result. A dry run on the live table found the backfill complete (139
   of 139 rows), so they were deleted.
9. **One send read the same profile row up to four times.** fixed, `20e0326`.
   Now one read per send. Also one SES client per container where there was one per email.
10. **Reconcile's owner alerts were always a billed template.** fixed, `5c77807`.
    They now use the same owner channel as every other alert: free-form in the window.
11. **A quarter of every Lambda bundle was never loaded.** fixed, `c25a90e`.
    Scripts, the lockfile, test doubles, fixtures. A new synth check walks every handler's
    imports through the built bundle, so a wrong exclude fails before deploy.

### Duplication and dead code

12. **Duplicated helpers folded, unused code removed.** fixed, `4a89f73`, `c6cf733`.
    Four HTTP helpers copied across up to three handlers, three identical run-once
    functions, the Delhivery staging switch repeated in three clients (under a comment
    saying the copies must never differ), six dead exports, one dead function and twenty
    unused imports. Behaviour unchanged.

### Storefront

13. **Two cart requests on every page view.** fixed, `58ee7f5`, live.
    The bottom nav re-fetched a cart count the server had already printed, and the cart
    capture script read the cart on every view although an empty cart can never be captured.
    The same commit makes the bubble follow cart changes made on the page; it was stale
    after a quantity change or a quick add.
14. **The theme's performance basics are already in place.** no change needed.
    Scripts are deferred, listeners are passive, the hero image is eager with a priority
    hint, cards are lazy with responsive sizes, fonts load without blocking.
15. **Dead CSS in the blocking stylesheet.** open.
    53 rules in `theme-variables.css`, 7.1 KB minified, target classes no template or
    script uses (`tapi-customer*`, `reset__button`, `field__submit`). Not removed: class
    names are also built at runtime (`template-…`, `animate--hover-…`), so an automated
    purge is unsafe, and without a browser the result could not be checked by eye. Those
    rules compress to about 1.5 KB.
16. **29 sections no template uses, and 4 orphaned snippets.** decision.
    None of it reaches a shopper. The sections are choices in the theme editor.

### Left open on purpose

17. **Sends are at-least-once.** open.
    A run-once record is written after its effect. If the write that follows a successful
    send fails for several seconds, the redelivered message sends again. Writing the record
    first would instead lose the message for good. The first is the better failure.
18. **A crash between "mark seen" and "enqueue" loses the event.** open.
    The window is milliseconds and needs the process to die, not merely fail: a failed
    enqueue is already handled. Closing it costs a read on every webhook.
19. **Nothing reconciles a payment whose webhook never arrives.** decision.
    No case in 21 days of logs. It would be a paid-link check in the order sweep.
20. **11 of 21 delivery receipts this month carried no pricing category.** explained, no change.
    The digest prices those at nothing. The cause is unknown, so nothing was changed to fit
    a guess: the worker now logs the field names of such a receipt. One day of logs after a
    deploy will show the shape.
    *Read 2026-11-16:* 7 such receipts from 14 to 16 November. Each holds only `id`,
    `recipient_id`, `recipient_user_id`, `status`, `timestamp`: no `pricing` and no
    `conversation` object at all. They are not receipts for this service's sends. On 14 Nov
    (12:29 to 12:32 UTC) the service sent nothing in the 40 minutes before. On 16 Nov the
    service's two templates (04:35 and 04:40 UTC) got their own priced receipts at 04:37 and
    04:44; the three unpriced ones came at 05:03, in the middle of a customer's chat. They
    are messages a person typed in the business app. Inside a customer's open window those
    are free, so pricing them at nothing is right.
21. **A payment link is created before the undeliverable check.** open.
    The link is unused and costs nothing, but it is clutter in Razorpay.

---

## 4. What was not audited

Read line by line: infrastructure, ingest, queue, store layer, send path, worker router,
timers, and the first half of Flow A. Checked by scan only (unused code, duplicates, send
call sites, client construction): Flows B, C, R, W, replacements, variant change, the Shopify
and Delhivery clients, the P&L. `meta-outcomes/` and `shipping-integration/` were mapped and
not audited.

---

## 5. Decisions needed

1. ~~Deploy the automation.~~ Done, see section 6.
2. ~~Push the theme change live.~~ Done, see section 6.
3. **Check the WhatsApp account's billing currency.** Meta's pricing page says an India
   account not billed in INR stops delivering on 1 Jan 2027. This could not be checked
   from the code.
4. **Paid-webhook reconciliation** (finding 19): build it or leave it.
5. **Unused theme sections and snippets** (finding 16): delete or keep.
6. **`shipping-integration/`**: a Shiprocket service that was never deployed. Delete or keep.
7. **Branches.** `feat/wa-language` is 265 commits ahead of `main` and 36 behind, and
   carries a stale copy of the theme at its root and under `theme/`. Merging is overdue.

---

## 6. Deployment, 2026-11-14

**Before deploying:** all gates passed (3,069 tests, typecheck, lint, 14 synth checks), and
the new atomic update was run against the real table on one throwaway row: three concurrent
nested patches all survived, a stale version was refused, the expiry was kept, and the row
was deleted afterwards.

**Automation.** `cdk diff` showed new code for all 16 functions, `DLQ_URL` on the digest and
one IAM statement, nothing replaced or deleted. Deployed in 42 seconds; `cdk diff` reports no
differences since.

| Check after the deploy | Result |
|---|---|
| Functions on the new code | 16 of 16, one code hash |
| Public routes, each sent a request it must refuse | 401, 403 or a redirect from every one |
| Worker, a record of a kind it does not handle | handled, no failure |
| Order sweep and cart sweep, invoked as their timers invoke them | both `ok`; 8 orders checked, 2 captures read through the index |
| Real traffic in the first minutes | 2 inbound messages and 1 delivery receipt handled |
| Error lines and crashes, all 16 log groups | 0 |
| Alarms | 7 of 7 OK |
| Dead-letter queue | 0 |
| Digest's new permission | may read the queue's depth; receive, delete and send are denied |

Not exercised: the daily digest itself (it runs at 09:30 and invoking it would send an extra
one), and any path that messages a customer.

**Theme.** The four live files were pulled first and matched the base of the change, so the
push overwrote nothing else. Three files pushed to the live theme, pulled back, and identical
to the commit. In Chrome on the live homepage: 0 cart requests on load (it was 2); a cart
event carrying a count set the bubble with no request; one without a count read the cart once
and restored the true figure.

**Live homepage, one desktop load:** first byte 410 ms, DOM ready 1.3 s, load 2.2 s, largest
paint 1.5 s (the hero image), layout shift 0, 215 requests, about 3.4 MB.

22. **Three desktop hero slides weigh 841 KB and all load up front.** open.
    They are PNG sources (`Gemini_Generated_Image_*.png`) of 316, 297 and 228 KB. They sit
    stacked in the viewport, so lazy loading cannot defer the second and third. Re-exporting
    the three as JPEG is the cheap fix and is an asset change, not a code one.
    *Corrected 2026-11-16:* re-exporting would save nothing. Measured on the CDN, the three
    are already served as WebP to any browser that accepts it: 860 KB at 2000 px, 611 KB at
    1600 px; `format=pjpg` is ignored for those browsers. The only lever left is not to fetch
    slides 2 and 3 until the page has loaded (a hero script change, about 500 KB off a
    desktop first load). Not done: it changes the live hero, so it waits for the owner.

**Scans, for the record.** The fallback ran about 176 times a day from 6 to 13 November. It
stopped on its own at noon on the 14th, because a cart capture landed inside the sweep's
window and the query stopped coming back empty. So the hour before the deploy shows no drop
to compare against. The expected steady state is a handful of scans a day (the digest, the
nightly review sweep, the tracking poller). Check `Scan` on the table's metrics after a day.
*Checked 2026-11-16:* 18 scans on 15 November and 15 by 19:15 IST on the 16th, in a steady
2, 6, 6, 4 pattern across each day. Down from about 176 a day.

## 7. Cart recovery rebuilt, 2026-11-15

**Why.** From 16 October to 14 November, 56 carts reached the flow and 27 were messaged. Meta
refused 11 of those under its per-person marketing limit, 15 arrived, 7 tapped the link, and
one order used a code (#1239, later cancelled). Each shopper got exactly one attempt, and the
code went out in it.

**Owner's decisions (2026-11-14).** Two plain reminders, then the offer. The first stays at
about 20 minutes, because 4 of the 7 taps came inside 10 minutes; the next two follow at 24
and 72 hours. No stock counts on the storefront, since Shopify inventory here is placeholder
stock.

**Built.**

| Part | Commit | State |
| --- | --- | --- |
| Three messages; the private code is minted only for the third | `b4a209a` (feat/wa-language) | deployed 2026-11-15, 22:28 IST |
| `GET /cart-offer/{code}`: is this code open, what it saves, when it ends | `9ec475c` (feat/wa-language) | deployed 2026-11-15, 22:28 IST |
| Saved-bag bar with a server-timed countdown; struck total on the cart | `8566fd3` (main) | pushed to the live theme 2026-11-15 |
| Eight `cart_reminder` templates, English and Hindi, with and without a photo | submitted 2026-11-15 | all APPROVED, MARKETING |

**What holds it in place.** 3,184 service tests, including the two the spec asked for: the
countdown equals the time left on the code itself, and an ended code reports closed.
`node scripts/check-cart-offer.mjs` (12 checks) covers the storefront side: no request unless
a private code is in the cookie, the clock is the server's, a closed code shows nothing.

**Things worth knowing.**

- The copy says "saved", never "reserved". Nothing holds stock.
- The endpoint runs inside the cart-capture function: public, storefront origin only, no API
  secret. It never logs the code and returns nothing about the customer.
- The private code is a fixed amount with a minimum order, so the bar shows only when the bag
  is not empty.
- `tapi-offers.js` already left a private code alone. No change was needed there.
- `cart_final_v1` is no longer sent by anything. Its definitions are still in the registries.

**Live, 2026-11-15.** Owner's instruction: deploy everything and push the theme if there are
no errors. The diff was the code bundle, one route and API Gateway's permission to invoke
cart-capture for it.

- Service: 16 of 16 functions on the new code, alarms 9 of 9 OK, dead-letter queue 0, no
  function errors in the 45 minutes after.
- Endpoint: an unknown code answers `{"live":false}` to the storefront origin, uncached; any
  other origin, or none, gets 403. `/cart-capture` still refuses a bad post.
- Theme: the six live files were pulled first and matched the repository, then pushed and
  pulled back identical. The live page prints the offer endpoint and serves the new script.
- The bar, seen on the live theme: pinned above the header while scrolled, 44 px tall, digits
  ticking, no script errors. This was a simulation in one browser tab (a test cookie, a
  remembered answer, a non-empty bag), cleaned up afterwards.

**Not yet seen.** A real third message with a real code, tapped by a real shopper. The first
one is at least 72 hours away. When it happens, check that the code shows on the cart and
that the bar's time matches the code's end time in Shopify.

*2026-11-16, 19:15 IST:* no cart has entered the flow since go-live. That is the store, not
the capture: Shopify shows no order since #1255 (14 Nov, 12:22 IST) and no new abandoned
checkout, and the same silence ran from 7 to 12 November. Alarms 9 of 9 OK, dead-letter queue
0, no error lines. The 72-hour clock for a real third message starts at the first captured
cart, not at the deploy.
