# Morpaankh codebase audit

Started 2026-11-14. Covers the storefront theme and the WhatsApp automation service.
Section 1 (the map) was written before any code was changed.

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

All 17 functions share one 2.2 MB / 131 file code asset, Node 24, arm64, 256 MB unless noted.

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

## 2. Baseline (before any change)

| Metric | Value |
|---|---|
| Automation tests | 3,055 passing in 75 files, 6.2 s |
| Typecheck | clean, 0.5 s |
| `synth:check` | all passed, 1.9 s |
| Linter | none configured |
| Lambda code asset | 2,192 KB, 131 files, shipped to 17 functions |
| P&L layer | 51 MB unpacked |
| Theme blocking CSS (raw) | `base.css` 78.7 KB + `theme-variables.css` 132.2 KB + `tapi-ux.css` 22.0 KB |
| Theme deferred JS on every page (raw) | about 170 KB across 9 files |
| Lighthouse | not measured yet: the keyless PageSpeed quota is exhausted and the storefront answers scripted fetches with 403 |

---

## 3. Findings so far (audit incomplete, nothing fixed yet)

Status on 2026-11-14: the session stopped at its usage limit partway through the audit.
Read so far: infrastructure, ingest, queue, store layer, send path, worker router, and the
first half of Flow A. Not yet read: Flows B, C, R, W, replacements, variant change, timers,
the Shopify and Delhivery clients, the P&L, and all of the theme's code.

"Verified" means confirmed by reading the code or by a scan. "Reasoned" means it follows
from the code but was not reproduced.

### High

1. **Strongly consistent profile reads never happen.** `table.get` is exported as
   `(pk, sk) => backend().get(pk, sk)` (`src/store/table.mjs:363`), which drops the options
   argument. `getProfile` passes `{ consistent: true }` (`src/store/phoneProfile.mjs:32`)
   and its comment calls that a deliberate decision, but the flag never reaches DynamoDB.
   The memory backend ignores the option, so no test can see it. Effect named by the code's
   own comment: English can go out seconds after a customer taps Hindi, and a STOP can be
   missed by a read moments later. Verified. Fix is one line plus a test.
2. **The DynamoDB client has no timeouts.** It is the only AWS client built without
   `awsTimeouts()` (`src/store/table.mjs:108`), and it is the most used one. A hung call
   holds an ingest for 30 s (Shopify gives up at 5 s) or blocks an order's queue group for
   6 minutes. Verified. Fix is one line.
3. **`patchFlowA`, `patchFlowB`, `patchFlowC` can drop fields.** Each reads the state,
   merges the nested map, then calls `update`, whose version check covers only its own
   second read (`src/store/orderState.mjs:63-78`). Order events queue under `order:<id>`
   but message statuses queue under `phone:+<n>`, and `onWaStatus` calls `patchFlowA` too,
   so the two can interleave. A dropped `codConfirmAt` would let the 10 minute sweep
   re-arm a confirmation. Reasoned, not reproduced.

### Medium

4. `awsBackend.update` reads with an eventually consistent get before its conditional put
   (`src/store/table.mjs:167`). Never loses data, but can throw a needless version conflict
   and fail the message. Reasoned.
5. One send reads the same profile row 3 to 6 times: `inHumanTakeover`, `isUndeliverable`,
   `langFor` in `tpl()`, plus `windowOpen` and a second `langFor` in `sendBest()`
   (`src/worker/send.mjs:272-309`, `463-472`). One read would do. Verified.
6. Tap handlers repeat work the router already did: `touchInbound` and `getState` run in
   `onWaInbound` and again in each Flow A handler (`src/worker/index.mjs:138`, `338`;
   `src/worker/flowA.run.mjs:745`). Verified.
7. Ingest marks an event seen before it enqueues (`src/ingest/base.mjs:74-80`). A crash
   between the two leaves the event marked and never queued, so the provider's retry is
   dropped as a duplicate. Narrow window, but nothing reconciles a lost
   `payment_link.paid`. Reasoned.
8. `src/clients/email.mjs:40` builds a new SES client for every send. Verified.

### Low

9. Unused code (scan result, confirm before deleting): `getPaylinkMap` is never called, so
   every `PAYLINK#` row is written and never read; also `sideDone`, `STATES`,
   `orderPhone`, `MAX_PER_ORDER`, `_resetLogistics`.
10. Duplicated helpers: `lowerHeaders` in 3 files, `allowedOrigins` and `json` in 2,
    `redirect` in 2, `cartRunOnce` identical to `subRunOnce`, `ttl` in 6, `nowOf` in 8,
    `attrMap` in 2, Delhivery `BASE` in 3 and `tag` in 2.
11. Every Lambda ships files it never loads: `package-lock.json` (164 KB),
    `src/domain/pnl/fixtures.mjs` (144 KB), `scripts/` (112 KB),
    `messages/golden.snapshot.json` (80 KB), the fake clients. About 500 KB of 2,192 KB.

### Not verified

- `src/worker/send.mjs:416` says Meta has billed utility templates inside the 24 hour
  window since 1 Oct 2026. The whole session-message saving rests on that. It needs
  checking against Meta's current pricing page.
- Per-order API call counts: the harness was not built, so there are no numbers.
- Storefront: nothing audited beyond the map, and no Lighthouse baseline.
