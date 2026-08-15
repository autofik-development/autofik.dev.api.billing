import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { MedusaPlanService } from '../../src/service/medusaPlan';

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe('MedusaPlanService', () => {
  let service: MedusaPlanService;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    service = new MedusaPlanService();
    fetchMock = jest.fn();
    (global as unknown as { fetch: typeof fetch }).fetch =
      fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    jest.clearAllMocks();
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

    it('throws BadRequestException when Medusa returns 400', async () => {
      fetchMock.mockResolvedValue(
        jsonResponse(400, { message: 'bad request' }),
      );

      await expect(service.getPlan('plan-1')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('throws NotFoundException when Medusa returns 404', async () => {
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
  });
});
