import { ObjectId } from 'mongodb';
import { successResponse } from '../../src/utils/response.util';
import {
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Billing } from '../../src/entities/billing.entity';
import { PaymentTransaction } from '../../src/entities/payment.entity';
import { SubscriptionApprovedEvent } from '../../src/entities/subscription-event.entity';
import { BillingRepository } from '../../src/repository/billing.repository';
import { RabbitMQService } from '../../src/utils/rabbitmq.service';
import { RedisService } from '../../src/utils/redis.service';
import { BillingService } from '../../src/service/billing.service';
import { PlanService } from '../../src/service/plan.service';
import { PaymentService } from '../../src/service/payment.service';
import { OneSignalService } from '../../src/utils/one-signal.service';

describe('BillingService', () => {
  let service: BillingService;
  let billingRepository: jest.Mocked<BillingRepository>;
  let redisService: jest.Mocked<RedisService>;
  let rabbitMQService: jest.Mocked<RabbitMQService>;
  let planService: jest.Mocked<PlanService>;
  let paymentService: jest.Mocked<PaymentService>;
  let oneSignalService: jest.Mocked<OneSignalService>;

  const baseBilling: Billing = {
    id: '507f1f77bcf86cd799439011',
    userId: 'user-1',
    userRole: 'GARAGE',
    subscriptionId: 'sub-1',
    planId: 'plan-1',
    tier: 'Standard',
    tokenCredit: 100,
    tokenBalance: 100,
    expAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    amount: 20,
    currency: 'USD',
    status: 'PAID',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  beforeEach(() => {
    billingRepository = {
      create: jest.fn(),
      createIfNotExists: jest.fn(),
      createRequest: jest.fn(),
      findDraftRequest: jest.fn(),
      updateDraftRequest: jest.fn(),
      findLatestBySubscriptionId: jest.fn(),
      findActiveSubscriptionIds: jest.fn(),
      markExpired: jest.fn(),
      findPendingFreeFallbacks: jest.fn().mockResolvedValue([]),
      findPendingRequestBySubscriptionId: jest.fn(),
      reject: jest.fn(),
      findById: jest.fn(),
      findByUserId: jest.fn(),
      list: jest.fn(),
      updateStatus: jest.fn(),
      // unpaid-request timeout (checkExpirations): none pending by default
      findPendingRequestsCreatedBefore: jest.fn().mockResolvedValue([]),
      cancelPendingRequest: jest.fn(),
    } as unknown as jest.Mocked<BillingRepository>;

    redisService = {
      get: jest.fn(),
      set: jest.fn(),
      del: jest.fn(),
    } as unknown as jest.Mocked<RedisService>;

    rabbitMQService = {
      publish: jest.fn(),
      subscribe: jest.fn(),
    } as unknown as jest.Mocked<RabbitMQService>;

    planService = {
      getPlan: jest.fn(),
      getFreePlan: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<PlanService>;

    paymentService = {
      findLatestForBilling: jest.fn(),
      updatePaymentStatus: jest.fn(),
    } as unknown as jest.Mocked<PaymentService>;

    oneSignalService = {
      notify: jest.fn().mockResolvedValue(undefined),
    } as unknown as jest.Mocked<OneSignalService>;

    service = new BillingService(
      billingRepository,
      redisService,
      rabbitMQService,
      planService,
      paymentService,
      oneSignalService,
    );
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('create', () => {
    it('creates a billing record and publishes billing.created', async () => {
      billingRepository.create.mockResolvedValue(baseBilling);

      const result = await service.create({
        userId: 'user-1',
        amount: 20,
        currency: 'USD',
      });

      expect(billingRepository.create).toHaveBeenCalledWith({
        userId: 'user-1',
        amount: 20,
        currency: 'USD',
      });
      expect(rabbitMQService.publish).toHaveBeenCalledWith(
        'billing.created',
        baseBilling,
      );
      expect(result).toBe(baseBilling);
    });
  });

  describe('recordFromApproval', () => {
    const event: SubscriptionApprovedEvent = {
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
      tokensGranted: 100,
      tokenBalance: 100,
    };

    it('creates a PAID billing row and publishes billing.status_changed', async () => {
      billingRepository.createIfNotExists.mockResolvedValue(baseBilling);

      await service.recordFromApproval(event);

      expect(billingRepository.createIfNotExists).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          subscriptionId: 'sub-1',
          planId: 'plan-1',
          sourceEventId: 'evt-1',
          billingPeriod: '2026-08',
          billingState: 'CREATE',
        }),
        'PAID',
      );
      expect(rabbitMQService.publish).toHaveBeenCalledWith(
        'billing.status_changed',
        baseBilling,
      );
    });

    it('skips publishing when the event is a duplicate', async () => {
      billingRepository.createIfNotExists.mockResolvedValue(undefined);

      await service.recordFromApproval(event);

      expect(rabbitMQService.publish).not.toHaveBeenCalled();
    });
  });

  describe('getCurrentSubscription', () => {
    it('returns the current plan snapshot for the renew-plan screen', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue({
        ...baseBilling,
        status: 'EXPIRED',
        tokenBalance: 120,
      });

      const summary = await service.getCurrentSubscription('user-1', 'sub-1');

      expect(summary).toEqual({
        subscriptionId: 'sub-1',
        planId: 'plan-1',
        planName: null,
        features: { items: {} },
        tier: 'Standard',
        price: 20,
        currency: 'USD',
        status: 'EXPIRED',
        state: 'EXPIRED',
        tokenBalance: 120,
        expAt: baseBilling.expAt,
      });
    });

    it('distinguishes manual cancellation from expiry and includes the plan name', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue({
        ...baseBilling,
        status: 'EXPIRED',
        cancelledAt: '2026-12-05T10:14:23.000Z',
      });
      planService.getPlan.mockResolvedValue({
        id: 'plan-1',
        name: 'Garage Standard',
        features: [{ feature: 'Boosted search ranking', displayOrder: 1 }],
        tier: 'Pro',
        price: 20,
        billingCycle: 'MONTHLY',
      });

      await expect(service.getCurrentSubscription('user-1', 'sub-1')).resolves.toMatchObject({
        status: 'EXPIRED',
        state: 'CANCELLED',
        planName: 'Garage Standard',
        features: { items: { '1': 'Boosted search ranking' } },
        tier: 'Standard',
      });
    });

    it('reports a zero balance when the snapshot has no tokenBalance', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue({
        ...baseBilling,
        tokenBalance: undefined,
      });

      const summary = await service.getCurrentSubscription('user-1', 'sub-1');

      expect(summary.tokenBalance).toBe(0);
    });

    it('throws NotFoundException when there is no snapshot', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(undefined);

      await expect(
        service.getCurrentSubscription('user-1', 'sub-1'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws ForbiddenException when the snapshot belongs to another user', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling,
      );

      await expect(
        service.getCurrentSubscription('someone-else', 'sub-1'),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('requestRenewal', () => {
    it('rejects renewal from a cancelled paid plan before creating a billing request', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue({
        ...baseBilling,
        cancelledAt: '2026-12-05T10:14:23.000Z',
      });

      await expect(service.requestRenewal('user-1', 'sub-1')).rejects.toThrow(
        'Cancelled subscriptions cannot be renewed. Use change-plan to switch plans.',
      );
      expect(billingRepository.createRequest).not.toHaveBeenCalled();
      expect(planService.getPlan).not.toHaveBeenCalled();
    });

    it('rejects renewal from the Free plan before creating a billing request', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue({
        ...baseBilling,
        tier: 'Free',
        status: 'FREE',
      });

      await expect(service.requestRenewal('user-1', 'sub-1')).rejects.toThrow(
        'Free subscriptions cannot be renewed. Use change-plan to switch plans.',
      );
      expect(billingRepository.createRequest).not.toHaveBeenCalled();
      expect(planService.getPlan).not.toHaveBeenCalled();
    });

    it('creates a RENEWAL request from the active snapshot', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling,
      );
      billingRepository.findPendingRequestBySubscriptionId.mockResolvedValue(
        undefined,
      );
      planService.getPlan.mockResolvedValue({
        id: 'plan-1',
        tier: 'Standard',
        price: 20,
        currency: 'USD',
        tokenCredit: 100,
        billingCycle: 'MONTHLY',
        qrImage: 'https://cdn.example/khqr.jpg',
        deepLink: 'https://bank.example/pay?key=khqr',
      });
      const requestBilling = {
        ...baseBilling,
        status: 'PENDING' as const,
        billingState: 'RENEWAL' as const,
      };
      billingRepository.createRequest.mockResolvedValue(requestBilling);

      const result = await service.requestRenewal('user-1', 'sub-1');

      expect(billingRepository.createRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-1',
          subscriptionId: 'sub-1',
          planId: 'plan-1',
          billingState: 'RENEWAL',
        }),
      );
      expect(rabbitMQService.publish).toHaveBeenCalledWith(
        'billing.renewal_requested',
        expect.objectContaining({
          eventType: 'subscription.renewal_requested',
        }),
      );
      expect(result.billing).toBe(requestBilling);
      // 100 carried over from the snapshot + 100 granted by the renewed plan.
      expect(result.breakdown).toEqual({
        carryOverTokens: 100,
        newPlanTokens: 100,
        projectedTotalTokens: 200,
      });
      expect(result.payment).toEqual({
        qrImage: 'https://cdn.example/khqr.jpg',
        deepLink: 'https://bank.example/pay?key=khqr',
      });
    });

    it('throws NotFoundException when there is no active snapshot', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(undefined);

      await expect(service.requestRenewal('user-1', 'sub-1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws ForbiddenException when the snapshot belongs to another user', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling,
      );

      await expect(
        service.requestRenewal('someone-else', 'sub-1'),
      ).rejects.toThrow(ForbiddenException);
    });

    it('throws BadRequestException when a request is already pending', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling,
      );
      billingRepository.findPendingRequestBySubscriptionId.mockResolvedValue({
        ...baseBilling,
        status: 'PENDING',
        billingState: 'RENEWAL',
      });

      await expect(service.requestRenewal('user-1', 'sub-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws BadRequestException when the snapshot is missing a planId', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue({
        ...baseBilling,
        planId: undefined,
      });
      billingRepository.findPendingRequestBySubscriptionId.mockResolvedValue(
        undefined,
      );

      await expect(service.requestRenewal('user-1', 'sub-1')).rejects.toThrow(
        new BadRequestException('Subscription snapshot is missing a plan id'),
      );
      expect(planService.getPlan).not.toHaveBeenCalled();
    });

    it('propagates NotFoundException from PlanService when the snapshot plan no longer exists', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling,
      );
      billingRepository.findPendingRequestBySubscriptionId.mockResolvedValue(
        undefined,
      );
      planService.getPlan.mockRejectedValue(
        new NotFoundException('Plan with id plan-1 not found'),
      );

      await expect(service.requestRenewal('user-1', 'sub-1')).rejects.toThrow(
        NotFoundException,
      );
      expect(billingRepository.createRequest).not.toHaveBeenCalled();
      expect(rabbitMQService.publish).not.toHaveBeenCalled();
    });
  });

  describe('Paid to Free restrictions', () => {
    beforeEach(() => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue({ ...baseBilling, tier: 'Pro' });
    });

    it.each(['Starter', 'Standard', 'Pro', 'Active', 'Unlimited', 'Basic', 'Premium'] as const)(
      'blocks active and expired %s subscriptions from requesting Free', async tier => {
        for (const status of ['PAID', 'EXPIRED'] as const) {
          billingRepository.findLatestBySubscriptionId.mockResolvedValue({ ...baseBilling, tier, status });
          planService.getPlan.mockResolvedValue({
            id: 'plan-free', tier: 'Free', price: 0, currency: 'USD', billingCycle: 'MONTHLY',
          });
          await expect(service.requestPlanChange('user-1', undefined, 'sub-1', 'free'))
            .rejects.toThrow('The Free plan is unavailable');
          expect(billingRepository.createRequest).not.toHaveBeenCalled();
          expect(billingRepository.updateDraftRequest).not.toHaveBeenCalled();
          expect(rabbitMQService.publish).not.toHaveBeenCalled();
        }
      },
    );

    it('blocks a pending downgrade before marking payment successful', async () => {
      billingRepository.findById.mockResolvedValue({
        ...baseBilling, status: 'PENDING', billingState: 'PLAN_CHANGE', tier: 'Free', amount: 0,
      });
      paymentService.findLatestForBilling.mockResolvedValue({
        id: 'payment', billingId: baseBilling.id, userId: 'user-1', amount: 0,
        currency: 'USD', status: 'PENDING', createdAt: baseBilling.createdAt,
      });
      await expect(service.approveRequest(baseBilling.id, 'admin-1'))
        .rejects.toThrow('The Free plan is unavailable');
      expect(paymentService.updatePaymentStatus).not.toHaveBeenCalled();
      expect(billingRepository.updateStatus).not.toHaveBeenCalled();
    });

    it('blocks activation of an old Free request through a direct PAID update', async () => {
      billingRepository.findById.mockResolvedValue({ ...baseBilling, tier: 'Free', status: 'PENDING' });
      billingRepository.findByUserId.mockResolvedValue([{ ...baseBilling, status: 'EXPIRED' }]);
      await expect(service.updateStatus(baseBilling.id, 'PAID'))
        .rejects.toThrow('The Free plan is unavailable');
      expect(billingRepository.updateStatus).not.toHaveBeenCalled();
    });
  });

  describe('requestPlanChange', () => {
    it.each([undefined, '2026-12-05T10:14:23.000Z'])(
      'creates a PLAN_CHANGE request for a different plan with cancellation timestamp %s',
      async (cancelledAt) => {
        billingRepository.findLatestBySubscriptionId.mockResolvedValue(
          { ...baseBilling, cancelledAt, expAt: '2027-12-06T13:48:05.000Z' },
        );
        billingRepository.findPendingRequestBySubscriptionId.mockResolvedValue(
          undefined,
        );
        planService.getPlan.mockResolvedValue({
          id: 'plan-2',
          tier: 'Pro',
          price: 40,
          currency: 'USD',
          tokenCredit: 200,
          billingCycle: 'MONTHLY',
        });
        const requestBilling = {
          ...baseBilling,
          planId: 'plan-2',
          status: 'PENDING' as const,
          billingState: 'PLAN_CHANGE' as const,
        };
        billingRepository.createRequest.mockResolvedValue(requestBilling);

        jest.useFakeTimers({ now: new Date('2026-12-13T13:48:05.000Z') });
        const result = await service.requestPlanChange(
          'user-1',
          undefined,
          'sub-1',
          'plan-2',
        ).finally(() => jest.useRealTimers());

        expect(billingRepository.createRequest).toHaveBeenCalledWith(
          expect.objectContaining({
            planId: 'plan-2',
            billingState: 'PLAN_CHANGE',
            expAt: '2027-01-13T13:48:05.000Z',
          }),
        );
        expect(rabbitMQService.publish).toHaveBeenCalledWith(
          'billing.plan_change_requested',
          expect.objectContaining({
            eventType: 'subscription.plan_change_requested',
          }),
        );
        expect(result.billing).toBe(requestBilling);
        expect(result.breakdown).toEqual({
          carryOverTokens: 100,
          newPlanTokens: 200,
          projectedTotalTokens: 300,
        });
      },
    );

    it('throws BadRequestException when the target plan matches the current plan', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling,
      );
      billingRepository.findPendingRequestBySubscriptionId.mockResolvedValue(
        undefined,
      );

      await expect(
        service.requestPlanChange('user-1', undefined, 'sub-1', 'plan-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when the snapshot has no expAt', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue({
        ...baseBilling,
        expAt: undefined,
      });
      billingRepository.findPendingRequestBySubscriptionId.mockResolvedValue(
        undefined,
      );

      await expect(
        service.requestPlanChange('user-1', undefined, 'sub-1', 'plan-2'),
      ).rejects.toThrow(BadRequestException);
    });

    it('propagates ForbiddenException from PlanService when the plan is role-restricted', async () => {
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling,
      );
      billingRepository.findPendingRequestBySubscriptionId.mockResolvedValue(
        undefined,
      );
      planService.getPlan.mockRejectedValue(
        new ForbiddenException('Plan is not available for this user role'),
      );

      await expect(
        service.requestPlanChange('user-1', 'MECHANIC', 'sub-1', 'plan-2'),
      ).rejects.toThrow(ForbiddenException);
      expect(billingRepository.createRequest).not.toHaveBeenCalled();
      expect(rabbitMQService.publish).not.toHaveBeenCalled();
    });
  });

  describe('approveRequest', () => {
    const pendingRenewal: Billing = {
      ...baseBilling,
      id: '507f1f77bcf86cd799439012',
      status: 'PENDING',
      billingState: 'RENEWAL',
      tokenCredit: 50,
    };

    const payment: PaymentTransaction = {
      id: 'payment-1',
      billingId: '507f1f77bcf86cd799439012',
      userId: 'user-1',
      amount: 20,
      currency: 'USD',
      status: 'PENDING',
      createdAt: new Date().toISOString(),
    };

    it('approves the request, sums token balance, and publishes the renewed event', async () => {
      billingRepository.findById.mockResolvedValue(pendingRenewal);
      paymentService.findLatestForBilling.mockResolvedValue(payment);
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling, // previous snapshot, tokenBalance 100
      );
      const approved: Billing = {
        ...pendingRenewal,
        status: 'PAID',
        tokenBalance: 150,
      };
      billingRepository.updateStatus.mockResolvedValue(approved);

      const result = await service.approveRequest(
        '507f1f77bcf86cd799439012',
        'admin-1',
      );

      expect(paymentService.updatePaymentStatus).toHaveBeenCalledWith(
        'payment-1',
        'SUCCESS',
        expect.any(Date),
      );
      expect(billingRepository.updateStatus).toHaveBeenCalledWith(
        '507f1f77bcf86cd799439012',
        'PAID',
        150,
      );
      expect(redisService.del).toHaveBeenCalledWith(
        'billing:507f1f77bcf86cd799439012',
      );
      expect(rabbitMQService.publish).toHaveBeenCalledWith(
        'billing.subscription_renewed',
        expect.objectContaining({ eventType: 'subscription.renewed' }),
      );
      expect(result).toBe(approved);
    });

    it('throws BadRequestException when no payment evidence exists', async () => {
      billingRepository.findById.mockResolvedValue(pendingRenewal);
      paymentService.findLatestForBilling.mockResolvedValue(undefined);

      await expect(
        service.approveRequest('507f1f77bcf86cd799439012', 'admin-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException when the billing row is not a pending request', async () => {
      billingRepository.findById.mockResolvedValue({
        ...baseBilling,
        status: 'PAID',
      });

      await expect(
        service.approveRequest('507f1f77bcf86cd799439011', 'admin-1'),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException when the billing row does not exist', async () => {
      billingRepository.findById.mockResolvedValue(undefined);

      await expect(
        service.approveRequest('507f1f77bcf86cd799439099', 'admin-1'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when the billing row disappears between the pending check and the status update', async () => {
      billingRepository.findById.mockResolvedValue(pendingRenewal);
      paymentService.findLatestForBilling.mockResolvedValue(payment);
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling,
      );
      billingRepository.updateStatus.mockResolvedValue(undefined);

      await expect(
        service.approveRequest('507f1f77bcf86cd799439012', 'admin-1'),
      ).rejects.toThrow(
        new NotFoundException(
          'Billing 507f1f77bcf86cd799439012 was removed while the approval was being saved',
        ),
      );
      // Payment was already marked SUCCESS before the missing-row check fires.
      expect(paymentService.updatePaymentStatus).toHaveBeenCalledWith(
        'payment-1',
        'SUCCESS',
        expect.any(Date),
      );
      expect(rabbitMQService.publish).not.toHaveBeenCalled();
    });
  });

  describe('rejectRequest', () => {
    const pendingRenewal: Billing = {
      ...baseBilling,
      id: '507f1f77bcf86cd799439012',
      status: 'PENDING',
      billingState: 'RENEWAL',
    };

    it('marks the payment FAILED and rejects the billing row', async () => {
      billingRepository.findById.mockResolvedValue(pendingRenewal);
      const payment: PaymentTransaction = {
        id: 'payment-1',
        billingId: '507f1f77bcf86cd799439012',
        userId: 'user-1',
        amount: 20,
        currency: 'USD',
        status: 'PENDING',
        createdAt: new Date().toISOString(),
      };
      paymentService.findLatestForBilling.mockResolvedValue(payment);
      const rejected: Billing = {
        ...pendingRenewal,
        status: 'FAILED',
        rejectionReason: 'AMOUNT_MISMATCH',
      };
      billingRepository.reject.mockResolvedValue(rejected);

      const result = await service.rejectRequest(
        '507f1f77bcf86cd799439012',
        'AMOUNT_MISMATCH',
      );

      expect(paymentService.updatePaymentStatus).toHaveBeenCalledWith(
        'payment-1',
        'FAILED',
      );
      expect(billingRepository.reject).toHaveBeenCalledWith(
        '507f1f77bcf86cd799439012',
        'AMOUNT_MISMATCH',
      );
      expect(redisService.del).toHaveBeenCalledWith(
        'billing:507f1f77bcf86cd799439012',
      );
      expect(result).toBe(rejected);
    });

    it('does not touch payment status when no payment evidence was submitted', async () => {
      billingRepository.findById.mockResolvedValue(pendingRenewal);
      paymentService.findLatestForBilling.mockResolvedValue(undefined);
      billingRepository.reject.mockResolvedValue({
        ...pendingRenewal,
        status: 'FAILED',
      });

      await service.rejectRequest(
        '507f1f77bcf86cd799439012',
        'INVALID_RECEIPT',
      );

      expect(paymentService.updatePaymentStatus).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the billing row does not exist', async () => {
      billingRepository.findById.mockResolvedValue(undefined);

      await expect(
        service.rejectRequest('507f1f77bcf86cd799439099', 'INVALID_RECEIPT'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when the billing row is not a pending request', async () => {
      billingRepository.findById.mockResolvedValue({
        ...baseBilling,
        status: 'PAID',
      });

      await expect(
        service.rejectRequest('507f1f77bcf86cd799439011', 'INVALID_RECEIPT'),
      ).rejects.toThrow(BadRequestException);
      expect(paymentService.findLatestForBilling).not.toHaveBeenCalled();
    });

    it('throws NotFoundException when the billing row disappears between the pending check and the reject write', async () => {
      billingRepository.findById.mockResolvedValue(pendingRenewal);
      paymentService.findLatestForBilling.mockResolvedValue(undefined);
      billingRepository.reject.mockResolvedValue(undefined);

      await expect(
        service.rejectRequest('507f1f77bcf86cd799439012', 'INVALID_RECEIPT'),
      ).rejects.toThrow(
        new NotFoundException(
          'Billing 507f1f77bcf86cd799439012 was removed while the rejection was being saved',
        ),
      );
    });
  });

  describe('findById', () => {
    it('returns the cached value without hitting the repository', async () => {
      redisService.get.mockResolvedValue(baseBilling);

      const result = await service.findById(
        'user-1',
        '507f1f77bcf86cd799439011',
      );

      expect(billingRepository.findById).not.toHaveBeenCalled();
      expect(result).toBe(baseBilling);
    });

    it('falls back to the repository and caches the result on a cache miss', async () => {
      redisService.get.mockResolvedValue(undefined);
      billingRepository.findById.mockResolvedValue(baseBilling);

      const result = await service.findById(
        'user-1',
        '507f1f77bcf86cd799439011',
      );

      expect(billingRepository.findById).toHaveBeenCalledWith(
        '507f1f77bcf86cd799439011',
      );
      expect(redisService.set).toHaveBeenCalledWith(
        'billing:507f1f77bcf86cd799439011',
        baseBilling,
        60,
      );
      expect(result).toBe(baseBilling);
    });

    it('throws NotFoundException when the billing row does not exist anywhere', async () => {
      redisService.get.mockResolvedValue(undefined);
      billingRepository.findById.mockResolvedValue(undefined);

      await expect(
        service.findById('user-1', '507f1f77bcf86cd799439099'),
      ).rejects.toThrow(NotFoundException);
    });

    it.each([
      ['cached', true],
      ['stored', false],
    ])(
      'refuses a %s billing that belongs to another user (403)',
      async (_label, cached) => {
        redisService.get.mockResolvedValue(cached ? baseBilling : undefined);
        billingRepository.findById.mockResolvedValue(baseBilling);

        await expect(
          service.findById('someone-else', '507f1f77bcf86cd799439011'),
        ).rejects.toThrow(ForbiddenException);
      },
    );
  });

  describe('updateStatus', () => {
    it('updates status, invalidates cache, and publishes billing.status_changed', async () => {
      const updated = { ...baseBilling, status: 'CANCELLED' as const };
      billingRepository.updateStatus.mockResolvedValue(updated);

      const result = await service.updateStatus(
        '507f1f77bcf86cd799439011',
        'CANCELLED',
      );

      expect(billingRepository.updateStatus).toHaveBeenCalledWith(
        '507f1f77bcf86cd799439011',
        'CANCELLED',
      );
      expect(redisService.del).toHaveBeenCalledWith(
        'billing:507f1f77bcf86cd799439011',
      );
      expect(rabbitMQService.publish).toHaveBeenCalledWith(
        'billing.status_changed',
        updated,
      );
      expect(result).toBe(updated);
    });

    it('throws NotFoundException when the billing row does not exist', async () => {
      billingRepository.updateStatus.mockResolvedValue(undefined);

      await expect(
        service.updateStatus('507f1f77bcf86cd799439099', 'CANCELLED'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('expiry check (checkExpirations)', () => {
    it('marks a lapsed PAID snapshot as EXPIRED and publishes billing.subscription_expired', async () => {
      const lapsed: Billing = {
        ...baseBilling,
        id: 'billing-lapsed',
        expAt: new Date(Date.now() - 1000).toISOString(),
      };
      billingRepository.findActiveSubscriptionIds.mockResolvedValue(['sub-1']);
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(lapsed);
      const expired: Billing = { ...lapsed, status: 'EXPIRED' };
      billingRepository.markExpired.mockResolvedValue(expired);

      await (
        service as unknown as { checkExpirations(): Promise<void> }
      ).checkExpirations();

      expect(billingRepository.markExpired).toHaveBeenCalledWith(
        'billing-lapsed',
      );
      expect(redisService.del).toHaveBeenCalledWith('billing:billing-lapsed');
      expect(rabbitMQService.publish).toHaveBeenCalledWith(
        'billing.subscription_expired',
        expect.objectContaining({
          eventType: 'subscription.expired',
          subscriptionId: 'sub-1',
        }),
      );
    });

    it('does nothing when the latest PAID snapshot has not lapsed yet', async () => {
      billingRepository.findActiveSubscriptionIds.mockResolvedValue(['sub-1']);
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling, // expAt in the future
      );

      await (
        service as unknown as { checkExpirations(): Promise<void> }
      ).checkExpirations();

      expect(billingRepository.markExpired).not.toHaveBeenCalled();
      expect(rabbitMQService.publish).not.toHaveBeenCalled();
    });

    it('does nothing when the lapsed billing row was already expired/removed by another process', async () => {
      const lapsed: Billing = {
        ...baseBilling,
        id: 'billing-lapsed',
        expAt: new Date(Date.now() - 1000).toISOString(),
      };
      billingRepository.findActiveSubscriptionIds.mockResolvedValue(['sub-1']);
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(lapsed);
      billingRepository.markExpired.mockResolvedValue(undefined);

      await (
        service as unknown as { checkExpirations(): Promise<void> }
      ).checkExpirations();

      expect(redisService.del).not.toHaveBeenCalled();
      expect(rabbitMQService.publish).not.toHaveBeenCalled();
    });

    it('does not publish subscription.expired when the expired row has no subscriptionId', async () => {
      const lapsed: Billing = {
        ...baseBilling,
        id: 'billing-lapsed',
        subscriptionId: undefined,
        expAt: new Date(Date.now() - 1000).toISOString(),
      };
      billingRepository.findActiveSubscriptionIds.mockResolvedValue(['sub-1']);
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(lapsed);
      billingRepository.markExpired.mockResolvedValue({
        ...lapsed,
        status: 'EXPIRED',
      });

      await (
        service as unknown as { checkExpirations(): Promise<void> }
      ).checkExpirations();

      expect(redisService.del).toHaveBeenCalledWith('billing:billing-lapsed');
      expect(rabbitMQService.publish).not.toHaveBeenCalled();
    });

    it('logs the failing subscriptionId and keeps checking the rest when one lookup throws', async () => {
      const errorSpy = jest
        .spyOn(Logger.prototype, 'error')
        .mockImplementation();
      billingRepository.findActiveSubscriptionIds.mockResolvedValue([
        'sub-broken',
        'sub-1',
      ]);
      billingRepository.findLatestBySubscriptionId.mockImplementation(
        (subscriptionId) => {
          if (subscriptionId === 'sub-broken') {
            return Promise.reject(new Error('connection reset'));
          }
          return Promise.resolve(baseBilling); // not lapsed
        },
      );

      await (
        service as unknown as { checkExpirations(): Promise<void> }
      ).checkExpirations();

      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Failed to check expiration for subscription sub-broken',
        ),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('connection reset'),
      );
      // sub-1 still got checked despite sub-broken throwing first.
      expect(billingRepository.findLatestBySubscriptionId).toHaveBeenCalledWith(
        'sub-1',
        ['PAID', 'FREE'],
      );
      errorSpy.mockRestore();
    });
  });

  describe('outbound publish guards for incomplete snapshots', () => {
    it('requestRenewal logs a warning and skips publish when the created request is missing required fields', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling,
      );
      billingRepository.findPendingRequestBySubscriptionId.mockResolvedValue(
        undefined,
      );
      planService.getPlan.mockResolvedValue({
        id: 'plan-1',
        tier: 'Standard',
        price: 20,
        currency: 'USD',
        tokenCredit: 100,
        billingCycle: 'MONTHLY',
      });
      const incompleteRequest = {
        ...baseBilling,
        status: 'PENDING' as const,
        billingState: 'RENEWAL' as const,
        expAt: undefined,
      };
      billingRepository.createRequest.mockResolvedValue(incompleteRequest);

      const result = await service.requestRenewal('user-1', 'sub-1');

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('incomplete snapshot'),
      );
      expect(rabbitMQService.publish).not.toHaveBeenCalled();
      expect(result.billing).toBe(incompleteRequest);
      warnSpy.mockRestore();
    });

    it('approveRequest logs a warning and skips publish when the updated billing is missing required fields', async () => {
      const warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      const pendingRenewal: Billing = {
        ...baseBilling,
        id: '507f1f77bcf86cd799439012',
        status: 'PENDING',
        billingState: 'RENEWAL',
        tokenCredit: 50,
      };
      const payment: PaymentTransaction = {
        id: 'payment-1',
        billingId: '507f1f77bcf86cd799439012',
        userId: 'user-1',
        amount: 20,
        currency: 'USD',
        status: 'PENDING',
        createdAt: new Date().toISOString(),
      };
      billingRepository.findById.mockResolvedValue(pendingRenewal);
      paymentService.findLatestForBilling.mockResolvedValue(payment);
      billingRepository.findLatestBySubscriptionId.mockResolvedValue(
        baseBilling,
      );
      const approvedButIncomplete: Billing = {
        ...pendingRenewal,
        status: 'PAID',
        planId: undefined,
      };
      billingRepository.updateStatus.mockResolvedValue(approvedButIncomplete);

      const result = await service.approveRequest(
        '507f1f77bcf86cd799439012',
        'admin-1',
      );

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('incomplete snapshot'),
      );
      expect(rabbitMQService.publish).not.toHaveBeenCalled();
      expect(result).toBe(approvedButIncomplete);
      warnSpy.mockRestore();
    });
  });
});

describe('Billing repository timestamps', () => {
  const id = new ObjectId();
  const instant = new Date('2026-12-10T15:40:32.054Z');
  const mongo = {
    create: (fields: object) => ({ ...fields, id }),
    save: jest.fn(async (row: object) => row),
    findOneBy: jest.fn(),
    findOneAndUpdate: jest.fn().mockResolvedValue({ tokenBalance: 4 }),
  };
  const repo = new BillingRepository(mongo as never);

  it('stores Cambodia strings and keeps precise ISO timestamps for events', async () => {
    const billing = await repo.create({
      userId: 'user', currency: 'USD', amount: 1,
      expAt: instant.toISOString(), dueAt: '2026-12-11 00:00:00',
    });
    const row = mongo.save.mock.calls[0][0];
    expect(row).toMatchObject({
      createdAt: expect.any(String), updatedAt: expect.any(String),
      expAt: '2026-12-10 22:40:32', expAtMs: instant.getTime(),
      dueAt: '2026-12-11 00:00:00',
    });
    expect(billing.expAt).toBe(instant.toISOString());
    expect(billing.dueAt).toBe('2026-12-10T17:00:00.000Z');
    expect(successResponse(billing, '', '').data.expAt).toBe('2026-12-10 22:40:32');
  });

  it.each([true, false])('keeps atomic expiration comparisons for legacy=%s', async legacy => {
    mongo.findOneBy.mockResolvedValue({ createdAt: legacy ? instant : '2026-12-10 22:40:32' });
    await repo.consumeTokens(id.toHexString(), instant, 1);
    const [filter, update] = mongo.findOneAndUpdate.mock.calls.at(-1);
    expect(filter).toMatchObject(legacy
      ? { expAt: { $gt: instant } }
      : { expAtMs: { $gt: instant.getTime() } });
    expect(update.$set).toEqual(legacy
      ? { updatedAt: instant }
      : { updatedAt: '2026-12-10 22:40:32', updatedAtMs: instant.getTime() });
  });
});
