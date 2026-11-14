/*
 * The AWS backend's own condition expressions.
 *
 * Every other store test runs the memory backend, which is a separate
 * implementation. That is fine for behaviour, but the LEASE is different: the
 * memory version compares two strings in JS, while production sends a
 * ConditionExpression to DynamoDB, and nothing was asserting what that
 * expression says. Replacing it with `attribute_not_exists(PK)` alone would
 * have left the whole suite green and silently blocked every customer who
 * abandoned more than cooldownDays ago until DynamoDB's TTL sweeper caught up,
 * which routinely runs days late.
 *
 * The client is stubbed, so this reaches no AWS account.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { marshall, unmarshall } from '@aws-sdk/util-dynamodb';
import { config } from '../config.mjs';
import { lockPhone } from './cartRecovery.mjs';
import { table } from './table.mjs';
import { getProfile } from './phoneProfile.mjs';
import { patchFlowA } from './orderState.mjs';

const PHONE = '+919637361371';
const NOW = new Date('2026-10-12T06:30:00Z');

describe('the AWS lease condition', () => {
  let sent;
  let spy;
  let backend;

  beforeEach(async () => {
    sent = [];
    const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
    spy = vi.spyOn(DynamoDBClient.prototype, 'send').mockImplementation(async (c) => {
      sent.push(c.input);
      return {};
    });
    backend = config.dynamoBackend;
    config.dynamoBackend = 'aws';
  });

  afterEach(() => {
    config.dynamoBackend = backend;
    spy.mockRestore();
  });

  it('honours an expired lockUntil rather than waiting for the TTL', async () => {
    const taken = await lockPhone(PHONE, {
      checkoutId: '66743166239092',
      until: new Date('2026-11-11T06:30:00Z'),
      now: NOW,
    });
    expect(taken).toBe(true);

    const put = sent.at(-1);
    expect(put.ConditionExpression).toBe('attribute_not_exists(PK) OR #f <= :now');
    // lockUntil, NOT expiresAt: the TTL attribute is 180-day retention and
    // says nothing about whether the lease is still held.
    expect(put.ExpressionAttributeNames).toEqual({ '#f': 'lockUntil' });
    expect(put.ExpressionAttributeValues[':now'].S).toBe(NOW.toISOString());
    expect(put.Item.lockUntil.S).toBe('2026-11-11T06:30:00.000Z');
    expect(put.Item.SK.S).toBe('LOCK');
  });

  it('reports a live lease as taken instead of throwing', async () => {
    spy.mockImplementation(async () => {
      const e = new Error('The conditional request failed');
      e.name = 'ConditionalCheckFailedException';
      throw e;
    });
    await expect(
      lockPhone(PHONE, { checkoutId: '1', until: new Date('2026-11-11T06:30:00Z'), now: NOW }),
    ).resolves.toBe(false);
  });
});

/*
 * A DynamoDB small enough to read in one screen: Get, and a Put that honours
 * the version condition the real one is sent. `afterGet` lets a test land a
 * second writer between a read and the write that follows it, which is the
 * one thing the memory backend can never do.
 */
function fakeDynamo() {
  const rows = new Map();
  const key = (k) => `${k.PK.S} ${k.SK.S}`;
  const sent = [];
  let afterGet = null;
  const send = async (c) => {
    const i = c.input;
    sent.push({ op: c.constructor.name, input: i });
    if (c.constructor.name === 'GetItemCommand') {
      const Item = rows.get(key(i.Key));
      const hook = afterGet;
      afterGet = null;
      if (hook) await hook();
      return Item ? { Item } : {};
    }
    if (c.constructor.name === 'PutItemCommand') {
      const k = key(i.Item);
      if (i.ConditionExpression) {
        const cur = rows.get(k);
        const want = unmarshall(i.ExpressionAttributeValues)[':v'];
        if (cur && cur.version && Number(cur.version.N) !== want) {
          const e = new Error('The conditional request failed');
          e.name = 'ConditionalCheckFailedException';
          throw e;
        }
      }
      rows.set(k, i.Item);
      return {};
    }
    return {};
  };
  return {
    send,
    sent,
    row: (PK, SK) => { const r = rows.get(`${PK} ${SK}`); return r ? unmarshall(r) : null; },
    seed: (item) => rows.set(`${item.PK} ${item.SK}`, marshall(item)),
    onNextGet: (fn) => { afterGet = fn; },
  };
}

describe('the AWS read-modify-write', () => {
  let db;
  let spy;
  let backend;

  beforeEach(async () => {
    db = fakeDynamo();
    const { DynamoDBClient } = await import('@aws-sdk/client-dynamodb');
    spy = vi.spyOn(DynamoDBClient.prototype, 'send').mockImplementation((c) => db.send(c));
    backend = config.dynamoBackend;
    config.dynamoBackend = 'aws';
  });

  afterEach(() => {
    config.dynamoBackend = backend;
    spy.mockRestore();
  });

  it('a profile read really is strongly consistent', async () => {
    await getProfile('+919637361371');
    expect(db.sent[0].op).toBe('GetItemCommand');
    // The wrapper used to drop this option, so the flag never left the process.
    expect(db.sent[0].input.ConsistentRead).toBe(true);
  });

  it('an ordinary read stays eventually consistent', async () => {
    await table.get('ORDER#1', 'STATE');
    expect(db.sent[0].input.ConsistentRead).toBeUndefined();
  });

  it('update reads consistently before its conditional write', async () => {
    await table.update('ORDER#1', 'STATE', { a: 1 });
    expect(db.sent.map((s) => s.op)).toEqual(['GetItemCommand', 'PutItemCommand']);
    expect(db.sent[0].input.ConsistentRead).toBe(true);
  });

  it('a nested patch is one read and one write', async () => {
    db.seed({ PK: 'ORDER#7', SK: 'STATE', version: 3, flowA: { step: 'confirm_sent' } });
    await patchFlowA('7', { confirmedAt: 'now' });
    expect(db.sent.map((s) => s.op)).toEqual(['GetItemCommand', 'PutItemCommand']);
    expect(db.row('ORDER#7', 'STATE').flowA).toEqual({ step: 'confirm_sent', confirmedAt: 'now' });
  });

  it('keeps BOTH fields when a second writer lands between the read and the write', async () => {
    db.seed({ PK: 'ORDER#7', SK: 'STATE', version: 3, flowA: { step: 'confirm_sent' } });
    // The status handler, on another container, stamping the same order while
    // this patch is between its read and its write.
    db.onNextGet(() => {
      db.seed({ PK: 'ORDER#7', SK: 'STATE', version: 4, flowA: { step: 'confirm_sent', offerFailed: 131049 } });
    });
    await patchFlowA('7', { codConfirmAt: '2026-11-14T10:00:00Z' });
    const row = db.row('ORDER#7', 'STATE');
    expect(row.flowA).toEqual({ step: 'confirm_sent', offerFailed: 131049, codConfirmAt: '2026-11-14T10:00:00Z' });
    expect(row.version).toBe(5);
    // Read, refused write, read again, write.
    expect(db.sent.map((s) => s.op)).toEqual(['GetItemCommand', 'PutItemCommand', 'GetItemCommand', 'PutItemCommand']);
  });

  it('gives up rather than spinning when it can never win', async () => {
    db.seed({ PK: 'ORDER#7', SK: 'STATE', version: 1, flowA: {} });
    let v = 1;
    spy.mockImplementation(async (c) => {
      if (c.constructor.name === 'GetItemCommand') return { Item: marshall({ PK: 'ORDER#7', SK: 'STATE', version: v, flowA: {} }) };
      v += 1;
      const e = new Error('The conditional request failed');
      e.name = 'ConditionalCheckFailedException';
      throw e;
    });
    await expect(patchFlowA('7', { a: 1 })).rejects.toThrow(/version conflict/);
    expect(v).toBe(5); // four attempts, then it surfaces
  });
});

/*
 * Every AWS client in src/ is built with a deadline.
 *
 * The SDK's default is no request timeout at all. lib/timeout.mjs exists
 * because of that, and when it was added the DynamoDB client, the busiest one
 * here, was the one that got missed. A source check rather than a behaviour
 * test, because the failure it guards against is a client nobody thought to
 * look at.
 */
describe('no AWS client without a timeout', () => {
  const walk = (dir) =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) return walk(full);
      return name.endsWith('.mjs') && !name.includes('.test.') ? [full] : [];
    });

  it('every `new XxxClient(` passes awsTimeouts', () => {
    const src = new URL('..', import.meta.url).pathname;
    const offenders = [];
    for (const file of walk(src)) {
      const text = readFileSync(file, 'utf8');
      for (const m of text.matchAll(/new\s+[\w.]*Client\(([^\n]*)/g)) {
        if (!m[1].includes('awsTimeouts(')) offenders.push(`${file.replace(src, '')}: ${m[0].slice(0, 60)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});
