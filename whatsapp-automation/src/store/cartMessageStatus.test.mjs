import { describe, it, expect, beforeEach } from 'vitest';
import { _resetMemory, table } from './table.mjs';
import { recordCartMessage, recordCartMessageStatus } from './cartRecovery.mjs';

beforeEach(() => _resetMemory());

describe('each cart message keeps its own delivery history (2026-11-19 audit)', () => {
  it('moves forward only, keeps every event, and leaves the other message alone', async () => {
    await recordCartMessage('cap_T', 'wamid.ONE', { key: 'cart_reminder' });
    await recordCartMessage('cap_T', 'wamid.TWO', { key: 'cart_reminder_two' });
    await recordCartMessageStatus('cap_T', 'wamid.ONE', 'delivered');
    await recordCartMessageStatus('cap_T', 'wamid.ONE', 'read');
    await recordCartMessageStatus('cap_T', 'wamid.ONE', 'delivered'); // late, out of order
    await recordCartMessageStatus('cap_T', 'wamid.TWO', 'failed', [{ code: 131049 }]);
    const one = await table.get('CART#cap_T', 'MSG#wamid.ONE');
    const two = await table.get('CART#cap_T', 'MSG#wamid.TWO');
    expect(one).toMatchObject({ key: 'cart_reminder', status: 'read' });
    expect(one.history.map((h) => h.status)).toEqual(['delivered', 'read', 'delivered']);
    expect(two).toMatchObject({ key: 'cart_reminder_two', status: 'failed', errors: [{ code: 131049 }] });
    expect(one.expiresAt).toBeGreaterThan(0);
  });
});
