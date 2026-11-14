/*
 * queue.mjs — enqueue work onto the SQS FIFO queue.
 *
 *   memory : pushes onto an in-process array (tests + DRY_RUN replay read it).
 *   aws    : SendMessageCommand with MessageGroupId (ordering per order/phone)
 *            and MessageDeduplicationId (source event id).
 *
 * A message is { kind, ...payload }. groupId serializes work for one order
 * (or one phone when the event is not order-scoped); dedupId lets SQS drop a
 * duplicate within its 5-minute window as a second line of defence.
 */
import { config } from './config.mjs';
import { awsTimeouts } from './lib/timeout.mjs';

const isAws = () => config.queueBackend === 'aws';
const sent = []; // memory backend buffer

let sqs = null;
async function aws() {
  if (sqs) return sqs;
  const c = await import('@aws-sdk/client-sqs');
  sqs = {
    client: new c.SQSClient({ region: config.region, ...awsTimeouts({ ingest: true }) }),
    SendMessageCommand: c.SendMessageCommand,
    GetQueueAttributesCommand: c.GetQueueAttributesCommand,
  };
  return sqs;
}

/**
 * How many events are parked in the dead-letter queue.
 *
 * `null` means it cannot be known from here (no DLQ_URL, or the memory
 * backend), which is not the same as zero and must never be reported as zero.
 *
 * Both counts are added. A message being looked at by someone is "not
 * visible" for a while, and it is still parked.
 *
 * @returns {Promise<number|null>}
 */
export async function dlqDepth() {
  if (!isAws() || !config.dlqUrl) return null;
  const a = await aws();
  const r = await a.client.send(
    new a.GetQueueAttributesCommand({
      QueueUrl: config.dlqUrl,
      AttributeNames: ['ApproximateNumberOfMessages', 'ApproximateNumberOfMessagesNotVisible'],
    }),
  );
  const at = r.Attributes || {};
  return (Number(at.ApproximateNumberOfMessages) || 0) + (Number(at.ApproximateNumberOfMessagesNotVisible) || 0);
}

/**
 * @param {object} message  must include a `kind`
 * @param {{groupId:string, dedupId:string}} opts
 */
export async function enqueue(message, { groupId, dedupId }) {
  if (!groupId) throw new Error('enqueue requires a groupId (FIFO MessageGroupId)');
  if (isAws()) {
    const a = await aws();
    await a.client.send(
      new a.SendMessageCommand({
        QueueUrl: config.queueUrl,
        MessageBody: JSON.stringify(message),
        MessageGroupId: groupId,
        MessageDeduplicationId: dedupId || undefined,
      }),
    );
    return;
  }
  sent.push({ message, groupId, dedupId });
}

/** Test/DRY_RUN helpers for the memory backend. */
export function _drainQueue() {
  return sent.splice(0, sent.length);
}
export function _peekQueue() {
  return sent.slice();
}
