import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { PlanService } from '../../src/service/plan.service';
import type { RedisService } from '../../src/utils/redis.service';

/** A fresh in-memory cache per service, so every test starts with an empty plan cache. */
function memoryRedis(): RedisService {
  const store = new Map<string, string>();
  return {
    get: async (key: string) => {
      const value = store.get(key);
      return value ? JSON.parse(value) : undefined;
    },
    set: async (key: string, value: unknown) => {
      store.set(key, JSON.stringify(value));
    },
    setIfAbsent: async (key: string, value: unknown) => {
      if (store.has(key)) return false;
      store.set(key, JSON.stringify(value));
      return true;
    },
    del: async (key: string) => {
      store.delete(key);
    },
  } as unknown as RedisService;
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe('PlanService', () => {
  let service: PlanService;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    process.env.PLAN_SERVICE_URL = 'http://super-admin.test/';
    process.env['X-Service-Key'] = 'service-key-for-billing';
    service = new PlanService(memoryRedis());
    fetchMock = jest.fn();
    (global as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.clearAllMocks();
    delete process.env.PLAN_SERVICE_URL;
    delete process.env['X-Service-Key'];
  });

  describe('plan service request', () => {
    it('calls the super admin plan API with X-Service-Key from env', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, { plans: [{ id: 'plan-1', price: 10 }] }),
      );

      await service.getPlan('plan-1');

      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe('http://super-admin.test/api/admin/internal/plans');
      expect(init.headers).toEqual({
        'X-Service-Key': 'service-key-for-billing',
      });
    });

    it('refuses with 503 and calls nothing when PLAN_SERVICE_URL is unset', async () => {
      delete process.env.PLAN_SERVICE_URL;
      const unconfigured = new PlanService(memoryRedis());

      await expect(unconfigured.getPlan('plan-1')).rejects.toThrow(
        new ServiceUnavailableException('Plan service is not configured'),
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe('getPlan', () => {
    it('throws BadRequestException for a blank planId', async () => {
      await expect(service.getPlan('   ')).rejects.toThrow(BadRequestException);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('resolves a plan by id, key, or slug and normalizes its fields', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          plans: [
            {
              id: 'plan-1',
              key: 'standard-monthly',
              slug: 'standard',
              price: 20,
              currency_code: 'usd',
              billing_cycle: 'monthly',
              tier: 'standard',
              role: 'garage',
              metadata: { token_credit: 100 },
            },
          ],
        }),
      );

      const plan = await service.getPlan('standard-monthly');

      expect(plan).toEqual({
        id: 'plan-1',
        tier: 'Standard',
        userRole: 'GARAGE',
        price: 20,
        currency: 'USD',
        tokenCredit: 100,
        billingCycle: 'MONTHLY',
      });
    });

    it('maps the flat camelCase shape the plan service returns', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          plans: [
            {
              id: '01KY2ARB13HH7C89GHPHD5M5DH',
              key: 'starter',
              slug: 'starter',
              name: 'Starter',
              tier: 'STARTER',
              userRole: 'GARAGE',
              description: 'Regular work',
              price: 25,
              currency: 'USD',
              tokenCredit: 600,
              billingCycle: 'MONTHLY',
              qrImage: 'https://cdn.example/khqr.jpg',
              deepLink: 'https://bank.example/pay?key=khqr',
              features: [
                { feature: 'Boosted search ranking', displayOrder: 2 },
                { feature: 'Everything in Starter', displayOrder: 1 },
              ],
            },
          ],
        }),
      );

      const plan = await service.getPlan('starter');

      expect(plan).toEqual({
        id: '01KY2ARB13HH7C89GHPHD5M5DH',
        name: 'Starter',
        description: 'Regular work',
        tier: 'Starter',
        userRole: 'GARAGE',
        price: 25,
        currency: 'USD',
        tokenCredit: 600,
        billingCycle: 'MONTHLY',
        qrImage: 'https://cdn.example/khqr.jpg',
        deepLink: 'https://bank.example/pay?key=khqr',
        features: [
          { feature: 'Everything in Starter', displayOrder: 1 },
          { feature: 'Boosted search ranking', displayOrder: 2 },
        ],
      });
    });

    it('unwraps the `data.plans` envelope the plan service returns', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          status: 'success',
          message: 'Plans retrieved successfully',
          code: 'PLAN_LIST_SUCCESS',
          data: {
            plans: [
              {
                id: '01KY2ARB13HH7C89GHPHD5M5DH',
                key: 'free',
                slug: 'free',
                name: 'Free',
                role: 'Garage',
                tier: 'Free',
                description: 'Starter access',
                price: 3099,
                currency_code: 'usd',
                billing_cycle: 'monthly',
                yearly_tokens: 0,
                features: { items: { '3': 'Second', '1': 'First' } },
                qr_image: 'https://cdn.example/khqr.jpg',
                deep_link: 'https://bank.example/pay?key=khqr',
                metadata: null,
              },
            ],
            count: 1,
          },
        }),
      );

      const plan = await service.getPlan('01KY2ARB13HH7C89GHPHD5M5DH');

      expect(plan).toEqual({
        id: '01KY2ARB13HH7C89GHPHD5M5DH',
        name: 'Free',
        description: 'Starter access',
        tier: 'Free',
        userRole: 'GARAGE',
        price: 3099,
        currency: 'USD',
        tokenCredit: 0,
        billingCycle: 'MONTHLY',
        qrImage: 'https://cdn.example/khqr.jpg',
        deepLink: 'https://bank.example/pay?key=khqr',
        features: [
          { feature: 'First', displayOrder: 1 },
          { feature: 'Second', displayOrder: 3 },
        ],
      });
    });

    it('keeps a zero tokenCredit instead of treating it as missing', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          plans: [{ id: 'plan-free', tokenCredit: 0, price: 0 }],
        }),
      );

      const plan = await service.getPlan('plan-free');

      expect(plan.tokenCredit).toBe(0);
    });

    it('throws NotFoundException when no plan matches', async () => {
      fetchMock.mockResolvedValue(jsonResponse(200, { plans: [] }));

      await expect(service.getPlan('missing-plan')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws ForbiddenException when the plan is restricted to a different user role', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          plans: [
            {
              id: 'plan-1',
              price: 20,
              role: 'garage',
              billing_cycle: 'monthly',
            },
          ],
        }),
      );

      await expect(service.getPlan('plan-1', 'MECHANIC')).rejects.toThrow(
        ForbiddenException,
      );
    });

    it('allows the plan when the requested role matches', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          plans: [
            {
              id: 'plan-1',
              price: 20,
              role: 'garage',
              billing_cycle: 'monthly',
            },
          ],
        }),
      );

      await expect(service.getPlan('plan-1', 'GARAGE')).resolves.toMatchObject({
        id: 'plan-1',
      });
    });

    it('throws BadRequestException when the plan service returns 400', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(400, { message: 'bad request' }),
      );

      await expect(service.getPlan('plan-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws NotFoundException when the plan service returns 404', async () => {
      fetchMock.mockResolvedValue(jsonResponse(404, {}));

      await expect(service.getPlan('plan-1')).rejects.toThrow(
        NotFoundException,
      );
    });

    it('throws ServiceUnavailableException on a network failure', async () => {
      fetchMock.mockRejectedValue(new Error('network down'));

      await expect(service.getPlan('plan-1')).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('throws ServiceUnavailableException on other non-ok statuses', async () => {
      fetchMock.mockResolvedValue(jsonResponse(500, { message: 'boom' }));

      await expect(service.getPlan('plan-1')).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('throws ServiceUnavailableException when fetch rejects with a non-Error value', async () => {
      fetchMock.mockRejectedValue('ECONNREFUSED');

      await expect(service.getPlan('plan-1')).rejects.toThrow(
        ServiceUnavailableException,
      );
    });

    it('falls back to the `error` field when the response body has no `message`', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(400, { error: 'planId is malformed' }),
      );

      await expect(service.getPlan('plan-1')).rejects.toThrow(
        new BadRequestException('planId is malformed'),
      );
    });

    it('uses a default message when a 500 response body is empty', async () => {
      fetchMock.mockResolvedValue({
        status: 500,
        ok: false,
        text: () => Promise.resolve(''),
      } as unknown as Response);

      await expect(service.getPlan('plan-1')).rejects.toThrow(
        new ServiceUnavailableException('Plan service returned 500'),
      );
    });

    it('falls back to the raw body text as the message when the response is not valid JSON', async () => {
      fetchMock.mockResolvedValue({
        status: 400,
        ok: false,
        text: () => Promise.resolve('upstream is on fire'),
      } as unknown as Response);

      await expect(service.getPlan('plan-1')).rejects.toThrow(
        new BadRequestException('upstream is on fire'),
      );
    });

    it('defaults an unrecognized billing cycle to YEARLY', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          plans: [{ id: 'plan-1', price: 10 }],
        }),
      );

      const plan = await service.getPlan('plan-1');

      expect(plan.billingCycle).toBe('YEARLY');
    });

    it('maps the BUSINESS tier to PRO', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(200, {
          plans: [{ id: 'plan-1', price: 10, tier: 'business' }],
        }),
      );

      const plan = await service.getPlan('plan-1');

      expect(plan.tier).toBe('Pro');
    });

    it.each([
      ['Free', 'Free'],
      ['Starter', 'Starter'],
      ['Standard', 'Standard'],
      ['Pro', 'Pro'],
      ['Active', 'Active'],
      ['Unlimited', 'Unlimited'],
      ['Basic', 'Basic'],
      ['Premium', 'Premium'],
    ])(
      'maps %s tier across Customer, Mechanic, and Garage plans to %s',
      async (inputTier, expectedTier) => {
        fetchMock.mockResolvedValue(
          jsonResponse(200, {
            plans: [{ id: 'plan-1', price: 10, tier: inputTier }],
          }),
        );

        const plan = await service.getPlan('plan-1');

        expect(plan.tier).toBe(expectedTier);
      },
    );
  });
});
