import './support/env';
import { BadRequestException, HttpException } from '@nestjs/common';
import fc from 'fast-check';
import {
  malformedSubscriptionEventArb,
  subscriptionEventTypeArb,
  validSubscriptionEventArb,
} from './support/arbitraries';
import { assertProperty } from './support/fuzzConfig';
import {
  billingRows,
  createWorld,
  dataViolations,
  silenceLogs,
  World,
} from './support/harness';
import { RabbitMQService } from '../../src/utils/rabbitmq.service';

silenceLogs();

const isNonEmpty = (v: unknown): boolean =>
  typeof v === 'string' && v.trim().length > 0;
const isFiniteNonNegative = (v: unknown): boolean =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isParseableDate = (v: unknown): boolean =>
  typeof v === 'string' && !Number.isNaN(new Date(v).getTime());

/**
 * Contract for a processable subscription.approved event (SubscriptionApprovedEvent
 * in entities/subscription-event.entity.ts): identifiers are non-empty strings, amount is a
 * finite non-negative number, startAt/expAt are parseable dates, tokensGranted is
 * optional but numeric when present.
 */
const isProcessableApproval = (payload: any): boolean =>
  payload !== null &&
  typeof payload === 'object' &&
  payload.eventType === 'subscription.approved' &&
  isNonEmpty(payload.eventId) &&
  isNonEmpty(payload.subscriptionId) &&
  isNonEmpty(payload.userId) &&
  typeof payload.planId === 'string' &&
  typeof payload.tier === 'string' &&
  isFiniteNonNegative(payload.amount) &&
  isNonEmpty(payload.currency) &&
  isParseableDate(payload.startAt) &&
  isParseableDate(payload.expAt) &&
  (payload.tokensGranted === undefined ||
    payload.tokensGranted === null ||
    isFiniteNonNegative(payload.tokensGranted));

async function settle(
  promise: Promise<void>,
): Promise<'resolved' | HttpException> {
  try {
    await promise;
    return 'resolved';
  } catch (error) {
    if (error instanceof HttpException) {
      return error;
    }
    throw new Error(
      `consumer rejected with an UNCONTROLLED error: ${String(error)}`,
    );
  }
}

describe('fuzz: SubscriptionEventConsumer (decoded message handling)', () => {
  let world: World;

  beforeEach(async () => {
    world = createWorld();
    await world.consumer.onModuleInit();
  });

  afterEach(() => world.dispose());

  it('handles arbitrary decoded payloads without crashing: malformed ones are rejected cleanly and persist nothing', async () => {
    await assertProperty(
      'consumer: malformed external payloads',
      fc.asyncProperty(malformedSubscriptionEventArb, async (payload) => {
        const w = createWorld();
        await w.consumer.onModuleInit();
        try {
          const rowsBefore = billingRows(w).length;
          const outcome = await settle(w.rabbit.deliver(payload));
          const rows = billingRows(w).length - rowsBefore;

          if (isProcessableApproval(payload)) {
            if (outcome !== 'resolved') {
              throw new Error(`valid approval rejected: ${outcome.message}`);
            }
            if (rows !== 1)
              throw new Error(`valid approval created ${rows} rows`);
          } else if (rows !== 0) {
            throw new Error(
              `non-processable payload created ${rows} billing row(s): ${JSON.stringify(payload).slice(0, 200)}`,
            );
          }
          if (
            payload !== null &&
            typeof payload === 'object' &&
            !Array.isArray(payload) &&
            typeof (payload as any).eventType === 'string' &&
            (payload as any).eventType !== 'subscription.approved' &&
            outcome !== 'resolved'
          ) {
            throw new Error(
              'unsupported event types must be ignored, not rejected',
            );
          }
          const violations = dataViolations(w);
          if (violations.length) throw new Error(violations.join('; '));
        } finally {
          w.dispose();
        }
      }),
      'service',
    );
  });

  it('ignores every unsupported event type without touching the database', async () => {
    await assertProperty(
      'consumer: unsupported event types are ignored',
      fc.asyncProperty(
        subscriptionEventTypeArb.filter(
          (type) => type !== 'subscription.approved',
        ),
        validSubscriptionEventArb,
        async (eventType, event) => {
          const queries = world.billingCol.queryCount;
          await world.rabbit.deliver({ ...event, eventType });
          if (
            world.billingCol.queryCount !== queries ||
            billingRows(world).length !== 0
          ) {
            throw new Error(`${eventType} touched the database`);
          }
        },
      ),
      'service',
    );
  });

  it('records every valid approval exactly once and ignores replays (sourceEventId / period idempotency)', async () => {
    await assertProperty(
      'consumer: duplicate subscription.approved events are idempotent',
      fc.asyncProperty(
        validSubscriptionEventArb,
        fc.integer({ min: 1, max: 10 }),
        async (event, copies) => {
          const w = createWorld();
          await w.consumer.onModuleInit();
          try {
            for (let i = 0; i < copies; i += 1) {
              await w.rabbit.deliver(event);
            }
            const rows = billingRows(w);
            if (rows.length !== 1)
              throw new Error(
                `${copies} deliveries produced ${rows.length} rows`,
              );
            if (rows[0].status !== 'PAID')
              throw new Error('approval must be recorded as PAID');
            if (
              rows[0].tokenBalance !== (event.tokensGranted ?? undefined) &&
              !(rows[0].tokenBalance == null && event.tokensGranted == null)
            ) {
              throw new Error(
                'recorded token balance differs from tokensGranted',
              );
            }
            if (w.rabbit.byKey('billing.status_changed').length !== 1) {
              throw new Error('status_changed must be published exactly once');
            }
          } finally {
            w.dispose();
          }
        },
      ),
      'service',
    );
  });

  it('never merges different subscriptions that share an eventId or a billing period', async () => {
    await assertProperty(
      'consumer: dedupe is per subscription+period, not global',
      fc.asyncProperty(
        validSubscriptionEventArb,
        validSubscriptionEventArb,
        async (a, b) => {
          fc.pre(a.subscriptionId !== b.subscriptionId);
          const w = createWorld();
          await w.consumer.onModuleInit();
          try {
            await w.rabbit.deliver(a);
            await w.rabbit.deliver({
              ...b,
              eventId: a.eventId,
              startAt: a.startAt,
            });
            if (billingRows(w).length !== 2) {
              throw new Error(
                'an event for another subscription was swallowed as a duplicate',
              );
            }
          } finally {
            w.dispose();
          }
        },
      ),
      'service',
    );
  });
});

// ---------------------------------------------------------------------------
// Transport layer: RabbitMQService.subscribe with a fake channel
// ---------------------------------------------------------------------------

describe('fuzz: RabbitMQService.subscribe (raw message handling)', () => {
  interface FakeMessage {
    content: Buffer;
  }

  function build() {
    const service = new RabbitMQService();
    const acked: FakeMessage[] = [];
    const nacked: Array<{
      message: FakeMessage;
      allUpTo: boolean;
      requeue: boolean;
    }> = [];
    // Failed messages are re-routed to <queue>.retry / <queue>.dead.
    const sent: Array<{ queue: string; headers: Record<string, unknown> }> =
      [];
    let onMessage!: (message: FakeMessage | null) => void;
    (service as any).channel = {
      assertQueue: async () => undefined,
      bindQueue: async () => undefined,
      consume: async (_queue: string, cb: typeof onMessage) => {
        onMessage = cb;
        return { consumerTag: 'tag' };
      },
      sendToQueue: (
        queue: string,
        _content: Buffer,
        options: { headers: Record<string, unknown> },
      ) => sent.push({ queue, headers: options.headers }),
      ack: (message: FakeMessage) => acked.push(message),
      nack: (message: FakeMessage, allUpTo: boolean, requeue: boolean) =>
        nacked.push({ message, allUpTo, requeue }),
    };
    return {
      service,
      acked,
      nacked,
      sent,
      deliver: (m: FakeMessage | null) => onMessage(m),
    };
  }

  const rawContentArb: fc.Arbitrary<Buffer> = fc.oneof(
    fc
      .constantFrom(
        '',
        ' ',
        '{',
        '}',
        '{"a":',
        'null',
        'undefined',
        'NaN',
        "{'a':1}",
        '{"a":1}garbage',
        '\u0000',
        '[1,2',
        '"unterminated',
      )
      .map((s) => Buffer.from(s)),
    fc.uint8Array({ maxLength: 64 }).map((bytes) => Buffer.from(bytes)),
    fc.string({ maxLength: 200 }).map((s) => Buffer.from(s)),
    fc.jsonValue().map((value) => Buffer.from(JSON.stringify(value))),
    fc.constant(
      Buffer.from('{"eventType":"subscription.approved","eventId":"e"}'),
    ),
    fc
      .integer({ min: 100_000, max: 400_000 })
      .map((n) => Buffer.from(`"${'x'.repeat(n)}"`)),
  );

  it('never throws out of the consume callback and settles every message exactly once (poison messages are dropped, not retried)', async () => {
    await assertProperty(
      'transport: poison messages cannot kill the consumer',
      fc.asyncProperty(
        rawContentArb,
        fc.boolean(),
        async (content, handlerFails) => {
          const { service, acked, nacked, sent, deliver } = build();
          await service.subscribe('q', 'subscription.*', async () => {
            if (handlerFails) throw new Error('boom');
          });
          const message = { content };

          // amqplib does NOT catch exceptions thrown by a consumer callback: they tear the connection down.
          let thrown: unknown;
          try {
            deliver(message);
          } catch (error) {
            thrown = error;
          }
          if (thrown) {
            throw new Error(
              `consume callback threw synchronously (${String(thrown)}) - amqplib would drop the connection`,
            );
          }

          await new Promise((resolve) => setImmediate(resolve));
          const settled = acked.length + nacked.length;
          if (settled !== 1)
            throw new Error(`message settled ${settled} times`);
          if (nacked.length === 1 && nacked[0].requeue) {
            throw new Error(
              'failed message was requeued - a poison message would loop forever',
            );
          }
          // A message that could not be handled is never just dropped: it is
          // moved to q.retry or q.dead (exactly once) before the ack.
          let parsed = true;
          try {
            JSON.parse(content.toString());
          } catch {
            parsed = false;
          }
          const failed = !parsed || handlerFails;
          if (sent.length !== (failed ? 1 : 0))
            throw new Error(
              `${failed ? 'failed' : 'handled'} message re-routed ${sent.length} times`,
            );
          if (!parsed && sent[0].queue !== 'q.dead')
            throw new Error('a non-JSON message must go straight to q.dead');
        },
      ),
      'cheap',
    );
  });

  describe('retry and dead-letter routing', () => {
    const fail = new Error('mongo down');
    const message = (retryCount?: number) => ({
      content: Buffer.from('{"eventType":"subscription.approved"}'),
      fields: { routingKey: 'subscription.approved' },
      properties: {
        headers: retryCount === undefined ? {} : { 'x-retry-count': retryCount },
      },
    });
    const settle = () => new Promise((resolve) => setImmediate(resolve));

    it('declares q.retry (delay, then back to q) and q.dead', async () => {
      const service = new RabbitMQService();
      const asserted: Array<[string, any]> = [];
      (service as any).channel = {
        assertQueue: async (queue: string, options: unknown) => {
          asserted.push([queue, options]);
        },
        bindQueue: async () => undefined,
        consume: async () => ({ consumerTag: 'tag' }),
      };
      await service.subscribe('q', 'subscription.*', async () => undefined);

      expect(asserted).toEqual([
        ['q', { durable: true }],
        [
          'q.retry',
          {
            durable: true,
            arguments: {
              'x-message-ttl': 10_000,
              'x-dead-letter-exchange': '',
              'x-dead-letter-routing-key': 'q',
            },
          },
        ],
        ['q.dead', { durable: true }],
      ]);
    });

    it('a first failure goes to q.retry with x-retry-count 1, then the original is acked', async () => {
      const { service, acked, sent, deliver } = build();
      await service.subscribe('q', 'subscription.*', async () => {
        throw fail;
      });

      deliver(message() as any);
      await settle();

      expect(sent).toEqual([
        {
          queue: 'q.retry',
          headers: {
            'x-retry-count': 1,
            'x-original-routing-key': 'subscription.approved',
          },
        },
      ]);
      expect(acked).toHaveLength(1);
    });

    it('still failing after 3 retries: parked in q.dead with the reason', async () => {
      const { service, sent, deliver } = build();
      await service.subscribe('q', 'subscription.*', async () => {
        throw fail;
      });

      deliver(message(3) as any);
      await settle();

      expect(sent[0]).toMatchObject({
        queue: 'q.dead',
        headers: { 'x-retry-count': 3, 'x-dead-reason': 'mongo down' },
      });
    });

    it('a permanent failure (bad event) goes straight to q.dead, no retry', async () => {
      const { service, sent, deliver } = build();
      await service.subscribe(
        'q',
        'subscription.*',
        async () => {
          throw new BadRequestException('amount must be a number');
        },
        {
          isPermanentError: (error) =>
            error instanceof HttpException && error.getStatus() < 500,
        },
      );

      deliver(message() as any);
      await settle();

      expect(sent[0]).toMatchObject({
        queue: 'q.dead',
        headers: { 'x-retry-count': 0 },
      });
    });
  });

  it('ignores consumer-cancel notifications (null message)', async () => {
    const { service, acked, nacked, deliver } = build();
    await service.subscribe('q', 'subscription.*', async () => undefined);
    expect(() => deliver(null)).not.toThrow();
    expect(acked).toHaveLength(0);
    expect(nacked).toHaveLength(0);
  });
});
