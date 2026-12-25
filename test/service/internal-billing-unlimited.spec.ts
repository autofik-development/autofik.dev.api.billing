import { ConflictException, ForbiddenException } from '@nestjs/common';
import { InternalBillingService } from '../../src/service/internal-billing.service';
import type { Billing } from '../../src/entities/billing.entity';

const USER_ID = '11111111-1111-4111-8111-111111111111';
const FUTURE = new Date(Date.now() + 86_400_000).toISOString();
const PAST = new Date(Date.now() - 86_400_000).toISOString();

function makeBilling(overrides: Partial<Billing> = {}): Billing {
  return {
    id: '6756b1000000000000000001',
    userId: USER_ID,
    userRole: 'CUSTOMER',
    subscriptionId: '6756b0000000000000000001',
    planId: 'customer-pro-yearly',
    tier: 'Pro',
    tokenCredit: 0,
    tokenBalance: 0,
    expAt: FUTURE,
    amount: 49,
    currency: 'USD',
    status: 'PAID',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function createService(snapshot: Billing | undefined) {
  const billingRepository = {
    findLatestByUserId: jest.fn().mockResolvedValue(snapshot),
    consumeTokens: jest.fn(),
  };
  const tokenUsageRepository = {
    findByRequestId: jest.fn().mockResolvedValue(undefined),
    reserve: jest.fn().mockResolvedValue({ id: 'usage-1' }),
    complete: jest.fn().mockResolvedValue({
      id: 'usage-1',
      consumedAt: new Date().toISOString(),
    }),
    release: jest.fn(),
  };
  const tokenAttemptRepository = {
    record: jest.fn().mockResolvedValue(undefined),
  };
  const redisService = {
    del: jest.fn().mockResolvedValue(undefined),
  };
  const rabbitMQService = {
    publish: jest.fn(),
  };

  const service = new InternalBillingService(
    billingRepository as never,
    tokenUsageRepository as never,
    tokenAttemptRepository as never,
    redisService as never,
    rabbitMQService as never,
  );

  return { service, billingRepository, tokenUsageRepository, rabbitMQService };
}

describe('InternalBillingService - Unlimited / Yearly Pass', () => {
  it('verify returns canUse=true for isUnlimited plan even with 0 tokens', async () => {
    const { service } = createService(makeBilling({ isUnlimited: true, tokenBalance: 0 }));

    const result = await service.verify(USER_ID, 'CUSTOMER');

    expect(result.canUse).toBe(true);
    expect(result.expired).toBe(false);
  });

  it('verify returns canUse=true for Unlimited tier even with 0 tokens', async () => {
    const { service } = createService(
      makeBilling({ tier: 'Unlimited', userRole: 'MECHANIC', tokenBalance: 0 }),
    );

    const result = await service.verify(USER_ID, 'MECHANIC');

    expect(result.canUse).toBe(true);
  });

  it('verify returns canUse=false when an unlimited plan is expired', async () => {
    const { service } = createService(
      makeBilling({ isUnlimited: true, expAt: PAST, tokenBalance: 0 }),
    );

    const result = await service.verify(USER_ID, 'CUSTOMER');

    expect(result.expired).toBe(true);
    expect(result.canUse).toBe(false);
  });

  it('consumeToken succeeds without deducting tokens on an unlimited plan', async () => {
    const { service, billingRepository, tokenUsageRepository, rabbitMQService } =
      createService(makeBilling({ isUnlimited: true, tokenBalance: 0 }));

    const result = await service.consumeToken(USER_ID, 'job-unlimited-1', 'CUSTOMER', 20);

    expect(result).toMatchObject({
      userId: USER_ID,
      consumed: 0,
      tokenBalance: 0,
      alreadyProcessed: false,
    });
    expect(billingRepository.consumeTokens).not.toHaveBeenCalled();
    expect(tokenUsageRepository.complete).toHaveBeenCalledWith(
      'usage-1',
      0,
      0,
      expect.any(Date),
    );
    expect(rabbitMQService.publish).not.toHaveBeenCalled();
  });

  it('consumeToken rejects an expired unlimited plan', async () => {
    const { service } = createService(
      makeBilling({ isUnlimited: true, expAt: PAST, tokenBalance: 0 }),
    );

    await expect(
      service.consumeToken(USER_ID, 'job-expired-1', 'CUSTOMER', 20),
    ).rejects.toThrow(ForbiddenException);
  });

  it('normal token plans (e.g. Mechanic Pro 1500 tokens) still enforce tokenBalance >= 1', async () => {
    const { service } = createService(
      makeBilling({ tier: 'Pro', userRole: 'MECHANIC', tokenCredit: 1500, tokenBalance: 0 }),
    );

    const verifyResult = await service.verify(USER_ID, 'MECHANIC');
    expect(verifyResult.canUse).toBe(false);

    await expect(
      service.consumeToken(USER_ID, 'job-limited-1', 'MECHANIC', 1),
    ).rejects.toThrow(ConflictException);
  });
});
