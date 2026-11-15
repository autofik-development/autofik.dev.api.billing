import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { SubscriptionApprovedEvent } from '../../src/entities/subscription-event.entity';
import { BillingService } from '../../src/service/billing.service';
import { RabbitMQService } from '../../src/utils/rabbitmq.service';
import { SubscriptionEventConsumer } from '../../src/consumer/subscription-event.consumer';

describe('SubscriptionEventConsumer', () => {
  let consumer: SubscriptionEventConsumer;
  let rabbitMQService: jest.Mocked<RabbitMQService>;
  let billingService: jest.Mocked<BillingService>;
  let handler: (payload: unknown) => Promise<void>;

  const baseEvent: SubscriptionApprovedEvent = {
    eventType: 'subscription.approved',
    eventId: 'evt-1',
    subscriptionId: 'sub-1',
    userId: 'user-1',
    planId: 'plan-1',
    tier: 'Standard',
    amount: 20,
    currency: 'USD',
    transactionId: 'txn-1',
    startAt: '2026-08-01T00:00:00.000Z',
    expAt: '2026-09-01T00:00:00.000Z',
    approvedBy: 'admin-1',
    approvedAt: '2026-08-01T00:00:00.000Z',
  };

  beforeEach(async () => {
    rabbitMQService = {
      subscribe: jest.fn(),
      publish: jest.fn(),
    } as unknown as jest.Mocked<RabbitMQService>;

    billingService = {
      recordFromApproval: jest.fn(),
    } as unknown as jest.Mocked<BillingService>;

    consumer = new SubscriptionEventConsumer(rabbitMQService, billingService);
    await consumer.onModuleInit();

    handler = rabbitMQService.subscribe.mock.calls[0][2] as (
      payload: unknown,
    ) => Promise<void>;
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('binds to the billing.subscription-events queue with the subscription.* pattern', () => {
    expect(rabbitMQService.subscribe).toHaveBeenCalledWith(
      'billing.subscription-events',
      'subscription.*',
      expect.any(Function),
      { isPermanentError: expect.any(Function) },
    );
  });

  it('treats a rejected (4xx) event as permanent - dead queue, no retry - and anything else as retryable', () => {
    const [, , , { isPermanentError }] = (
      rabbitMQService.subscribe as jest.Mock
    ).mock.calls[0] as [unknown, unknown, unknown, { isPermanentError: (e: unknown) => boolean }];

    expect(isPermanentError(new BadRequestException('bad event'))).toBe(true);
    expect(isPermanentError(new ServiceUnavailableException())).toBe(false);
    expect(isPermanentError(new Error('mongo down'))).toBe(false);
  });

  it('dispatches subscription.approved to recordFromApproval', async () => {
    await handler(baseEvent);

    expect(billingService.recordFromApproval).toHaveBeenCalledWith(baseEvent);
  });

  it('ignores unhandled event types without throwing', async () => {
    await expect(
      handler({ ...baseEvent, eventType: 'subscription.rejected' }),
    ).resolves.toBeUndefined();

    expect(billingService.recordFromApproval).not.toHaveBeenCalled();
  });

  it('propagates errors from recordFromApproval instead of swallowing them', async () => {
    billingService.recordFromApproval.mockRejectedValue(
      new Error('billingRepository.createIfNotExists failed'),
    );

    await expect(handler(baseEvent)).rejects.toThrow(
      'billingRepository.createIfNotExists failed',
    );
  });
});
