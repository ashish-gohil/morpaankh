import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { handler } from './pin.mjs';

const ORIGIN = 'https://www.morpaankh.in';
const ev = (pin, origin = ORIGIN) => ({ headers: { Origin: origin }, pathParameters: { pin } });
let calls;
let codes;
let tat;
const tokenWas = process.env.DELHIVERY_TOKEN;

beforeEach(() => {
  calls = [];
  process.env.DELHIVERY_TOKEN = 'test-token';
  codes = { delivery_codes: [{ postal_code: { pre_paid: 'Y', cod: 'Y', is_oda: 'N', district: 'New Delhi', state_code: 'DL', remarks: '' } }] };
  tat = { success: true, data: { tat: 4 } };
  vi.stubGlobal('fetch', async (url) => {
    const u = String(url);
    calls.push(u);
    const body = u.includes('/pin-codes/') ? codes : tat;
    if (body instanceof Error) throw body;
    return { ok: true, status: 200, json: async () => body };
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  process.env.DELHIVERY_TOKEN = tokenWas;
});

describe('GET /pin/{pin}: the delivery card pincode check', () => {
  it('answers serviceability, COD and Delhivery transit days from Surat', async () => {
    const res = await handler(ev('110011'));
    expect(res.statusCode).toBe(200);
    expect(res.headers['Access-Control-Allow-Origin']).toBe(ORIGIN);
    expect(JSON.parse(res.body)).toEqual({ ok: true, pin: '110011', serviceable: true, cod: true, oda: false, district: 'New Delhi', state: 'DL', tatDays: 4 });
    expect(calls.some((u) => u.includes('expected_tat?origin_pin=395010&destination_pin=110011&mot=S&pdt=B2C'))).toBe(true);
  });

  it('a pincode Delhivery does not list is not serviceable', async () => {
    codes = { delivery_codes: [] };
    expect(JSON.parse((await handler(ev('999990'))).body)).toEqual({ ok: true, pin: '999990', serviceable: false });
  });

  it('an embargoed pincode is not serviceable, and prepaid-only is reported as no COD', async () => {
    codes.delivery_codes[0].postal_code.remarks = 'Embargo';
    expect(JSON.parse((await handler(ev('110012'))).body).serviceable).toBe(false);
    codes.delivery_codes[0].postal_code.remarks = '';
    codes.delivery_codes[0].postal_code.cod = 'N';
    expect(JSON.parse((await handler(ev('110013'))).body)).toMatchObject({ serviceable: true, cod: false });
  });

  it('a missing or odd transit answer leaves tatDays null instead of guessing', async () => {
    tat = new Error('timeout');
    expect(JSON.parse((await handler(ev('110014'))).body).tatDays).toBeNull();
    tat = { data: { tat: 'x' } };
    expect(JSON.parse((await handler(ev('110015'))).body).tatDays).toBeNull();
  });

  it('remembers a pincode, so a re-check makes no Delhivery call', async () => {
    await handler(ev('110016'));
    const n = calls.length;
    expect((await handler(ev('110016'))).statusCode).toBe(200);
    expect(calls.length).toBe(n);
  });

  it('refuses other origins and malformed pincodes without calling Delhivery', async () => {
    expect((await handler(ev('110017', 'https://evil.example'))).statusCode).toBe(403);
    for (const p of ['011001', '11001', '1100170', 'abcdef', '']) expect((await handler(ev(p))).statusCode).toBe(400);
    expect(calls).toEqual([]);
  });

  it('answers 502 when Delhivery fails, so the card keeps the general range', async () => {
    codes = new Error('down');
    const res = await handler(ev('110018'));
    expect(res.statusCode).toBe(502);
    expect(JSON.parse(res.body)).toEqual({ ok: false });
  });
});
