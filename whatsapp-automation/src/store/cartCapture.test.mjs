/*
 * The capture row's one security property: a browser cannot talk its way into
 * the verification Shopify granted, or into the number that verification
 * covers. Both sources write the same primary key, which is what makes this
 * worth a test of its own.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { _resetMemory } from './table.mjs';
import { putCapture, getCapture } from './cartCapture.mjs';
import { RULES } from '../../messages/rules.mjs';
import { sequenceEnd, sequenceTimes } from '../domain/cart.mjs';

const TOKEN = 'Z2NwLWFzaWEtc291dGgx';
const SHOPPER = '+919637361371';
const STRANGER = '+918123456789';
const items = [{ id: 'gid://shopify/ProductVariant/1', qty: 1 }];

beforeEach(_resetMemory);

describe('putCapture', () => {
  it('marks a storefront write as one and leaves verifiedBy unset', async () => {
    const id = await putCapture({ token: TOKEN, phone: SHOPPER, items });
    const row = await getCapture(id);
    expect(row.source).toBe('storefront');
    expect(row.verifiedBy).toBeUndefined();
  });

  it('records the checkout webhook as proof', async () => {
    const id = await putCapture({
      token: TOKEN, phone: SHOPPER, items, source: 'checkout-webhook', verifiedBy: 'checkout-webhook',
    });
    expect((await getCapture(id)).verifiedBy).toBe('checkout-webhook');
  });

  it('refuses to let a later storefront post downgrade the verification or move the number', async () => {
    const id = await putCapture({
      token: TOKEN, phone: SHOPPER, items, source: 'checkout-webhook', verifiedBy: 'checkout-webhook',
    });
    // Same cart token, a stranger's number, through the public endpoint.
    await putCapture({ token: TOKEN, phone: STRANGER, items: [{ id: 'gid://shopify/ProductVariant/2', qty: 3 }] });
    const row = await getCapture(id);
    expect(row.verifiedBy).toBe('checkout-webhook');
    expect(row.phone).toBe(SHOPPER);
    // The bag and the clock still refresh: this is a real shopper's cart changing.
    expect(row.items).toEqual([{ id: 'gid://shopify/ProductVariant/2', qty: 3 }]);
  });

  it('still lets the webhook correct a number a storefront row guessed', async () => {
    const id = await putCapture({ token: TOKEN, phone: STRANGER, items });
    await putCapture({
      token: TOKEN, phone: SHOPPER, items, source: 'checkout-webhook', verifiedBy: 'checkout-webhook',
    });
    const row = await getCapture(id);
    expect(row.phone).toBe(SHOPPER);
    expect(row.verifiedBy).toBe('checkout-webhook');
  });

  it('outlives every message that reads the bag again, the code message included', async () => {
    // The latest a sequence can start: the bag was nearly too old when message 1 went.
    const capturedAt = new Date('2026-11-20T12:00:00Z');
    const seqAt = new Date(capturedAt.getTime() + RULES.cartRecovery.maxCheckoutAgeHours * 3600 * 1000);
    const { expiresAt } = await getCapture(await putCapture({ token: TOKEN, phone: SHOPPER, items, now: capturedAt }));
    expect(expiresAt * 1000).toBeGreaterThan(sequenceTimes(seqAt, RULES).thirdAt.getTime());
    expect(expiresAt * 1000).toBeGreaterThan(sequenceEnd({ seqAt: seqAt.toISOString() }, RULES).getTime());
  });

  it('keeps the bag they chose when COD King swaps it for an advance-priced one', async () => {
    const advance = { _codkAmountType: 'percentage', _codkAmountValue: '5.0' };
    const swapped = [{ id: 'gid://shopify/ProductVariant/99', qty: 1 }];
    const id = await putCapture({ token: TOKEN, phone: SHOPPER, items, now: new Date('2026-11-20T06:00:00Z') });
    await putCapture({
      token: TOKEN, phone: SHOPPER, items: swapped, attrs: advance, source: 'checkout-webhook', verifiedBy: 'checkout-webhook', now: new Date('2026-11-20T06:05:00Z'),
    });
    const row = await getCapture(id);
    expect(row.items).toEqual(items);
    expect(row.attrs).toEqual({});
    // Only the bag is kept: the clock moves and Shopify's proof is taken.
    expect(row.capturedAt).toBe('2026-11-20T06:05:00.000Z');
    expect(row.verifiedBy).toBe('checkout-webhook');

    // A full online payment is not an advance, and no earlier bag means nothing to keep.
    await putCapture({ token: TOKEN, phone: SHOPPER, items: swapped, attrs: { ...advance, _codkAmountValue: '100.0' } });
    expect((await getCapture(id)).items).toEqual(swapped);
    const alone = await putCapture({ token: `${TOKEN}b`, phone: SHOPPER, items: swapped, attrs: advance });
    expect((await getCapture(alone)).attrs).toEqual(advance);
  });
});
