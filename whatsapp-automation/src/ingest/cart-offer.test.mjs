import { describe, it, expect, beforeEach } from 'vitest';
import { _resetMemory } from '../store/table.mjs';
import { ensureRec, patchRec, setCartCodeMap } from '../store/cartRecovery.mjs';
import { offerFor, cartOffer } from './cart-offer.mjs';
import { handler } from './cart-capture.mjs';

const ID = '66743166239092';
const CODE = 'MORPAANKHBHARTI47';
const ORIGIN = 'https://www.morpaankh.in';
const NOW = new Date('2026-11-15T10:00:00.000Z');
const ENDS = '2026-11-16T09:30:00.000Z';

async function seed(fields = {}) {
  await ensureRec(ID, { phone: '+919637361371', code: CODE, codeEndsAt: ENDS, offerPaise: 20000, ...fields });
  await setCartCodeMap(CODE, ID);
}

const get = (code, origin = ORIGIN) => ({
  routeKey: 'GET /cart-offer/{code}',
  pathParameters: { code },
  requestContext: { http: { method: 'GET' } },
  headers: origin ? { Origin: origin } : {},
});

beforeEach(() => _resetMemory());

describe('offerFor', () => {
  it('an open code answers with its saving, its real closing time and the server clock', async () => {
    await seed();
    expect(await offerFor(CODE, NOW)).toEqual({ live: true, savingInr: 200, endsAt: ENDS, now: NOW.toISOString() });
  });

  it('the countdown the page shows is the time left on the code itself', async () => {
    await seed();
    const o = await offerFor(CODE, NOW);
    expect(new Date(o.endsAt).getTime() - new Date(o.now).getTime()).toBe(23.5 * 3600 * 1000);
  });

  it('takes the code as the cookie holds it, in any case', async () => {
    await seed();
    expect((await offerFor(` ${CODE.toLowerCase()} `, NOW)).live).toBe(true);
  });

  it('is closed from the instant the code ends', async () => {
    await seed();
    expect(await offerFor(CODE, new Date(ENDS))).toEqual({ live: false });
    expect(await offerFor(CODE, new Date(new Date(ENDS).getTime() - 1))).toMatchObject({ live: true });
  });

  it('is closed once the cart has been ordered', async () => {
    await seed();
    await patchRec(ID, { orderId: '9001' });
    expect(await offerFor(CODE, NOW)).toEqual({ live: false });
  });

  it('never shows a saving it was not given', async () => {
    await seed({ offerPaise: undefined });
    expect(await offerFor(CODE, NOW)).toEqual({ live: false });
  });

  it('is closed for a code nobody was sent, a public code and no code', async () => {
    await seed();
    for (const c of ['MORPAANKHNOBODY11', 'BUY2', '', undefined, 'MORPAANKH/../x']) {
      expect(await offerFor(c, NOW)).toEqual({ live: false });
    }
  });

  it('does not trust a map that points at a cart holding another code', async () => {
    await seed({ code: 'MORPAANKHOTHER22' });
    expect(await offerFor(CODE, NOW)).toEqual({ live: false });
  });
});

describe('GET /cart-offer/{code}', () => {
  it('answers the storefront, uncached, and says nothing about the customer', async () => {
    await seed({ codeEndsAt: new Date(Date.now() + 3600 * 1000).toISOString() });
    const res = await cartOffer(get(CODE));
    expect(res.statusCode).toBe(200);
    expect(res.headers['Access-Control-Allow-Origin']).toBe(ORIGIN);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(Object.keys(JSON.parse(res.body)).sort()).toEqual(['endsAt', 'live', 'now', 'savingInr']);
    expect(res.body).not.toMatch(/9637361371|BHARTI|66743166239092/);
  });

  it('refuses any other origin', async () => {
    await seed({ codeEndsAt: new Date(Date.now() + 3600 * 1000).toISOString() });
    for (const origin of ['https://evil.example', '']) {
      const res = await cartOffer(get(CODE, origin));
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body)).toEqual({ live: false });
    }
  });

  it('is reached through the cart-capture function', async () => {
    await seed({ codeEndsAt: new Date(Date.now() + 3600 * 1000).toISOString() });
    const res = await handler(get(CODE));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).live).toBe(true);
  });
});
